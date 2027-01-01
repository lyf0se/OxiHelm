//! SQL 转储导出引擎：驱动层原始字节 / HEX 字面量、按方言分派分页、MySQL/PG 一致性只读快照。
//!
//! 与旧实现的关键差异：
//! - 不再从展示占位符 `<BINARY/BLOB N bytes>` 反序列化，而是直接从驱动行内取出 `Vec<u8>`
//!   并渲染为目标方言的十六进制字面量（`X'..'` / `'\\x..'::bytea` / `0x..` / `unhex('..')` / `HEXTORAW('..')`）；
//! - 分页 SQL 按数据库方言分派（MSSQL `OFFSET … FETCH` / Oracle `OFFSET … FETCH` / 其余 `LIMIT/OFFSET`）；
//! - MySQL / PostgreSQL 导出期间开启只读一致性快照事务，避免分页读到不一致数据。

use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use chrono::Utc;
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbDumpSqlInput, DbDumpSqlResult, DbSqlIoProgress, OxiError,
    OxiResult,
};

use crate::sql_dump_conn::DumpConn;

/// 转储分页查询每页行数。
const DUMP_PAGE_SIZE: usize = 500;
/// 合并单条多行 `INSERT` 的批次行数上限。
const INSERT_BATCH_ROWS: usize = 200;

/// 转储单元格：驱动层原始值（二进制保留原始字节，禁止依赖展示占位符）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DumpCell {
    Null,
    Bool(bool),
    Int(String),
    Float(String),
    Text(String),
    Bytes(Vec<u8>),
}

/// 依据数据库方言转义标识符。
pub fn quote_ident(kind: ConnectionKind, ident: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb | ConnectionKind::Clickhouse => {
            format!("`{}`", ident.replace('`', "``"))
        }
        ConnectionKind::Sqlserver => format!("[{}]", ident.replace(']', "]]")),
        _ => format!("\"{}\"", ident.replace('"', "\"\"")),
    }
}

/// 依据数据库方言构造带库/schema 限定的表名。
pub fn quote_table(kind: ConnectionKind, database: Option<&str>, table: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
                format!("{}.{}", quote_ident(kind, db), quote_ident(kind, table))
            } else {
                quote_ident(kind, table)
            }
        }
        ConnectionKind::Postgres | ConnectionKind::Sqlserver | ConnectionKind::Oracle => table
            .split('.')
            .map(|seg| quote_ident(kind, seg.trim()))
            .collect::<Vec<_>>()
            .join("."),
        _ => quote_ident(kind, table),
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 将原始二进制字节渲染为目标方言可回读的十六进制字面量。
pub fn format_bytes_literal(kind: ConnectionKind, bytes: &[u8]) -> String {
    let hex = hex_encode(bytes);
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb | ConnectionKind::Sqlite => {
            format!("X'{hex}'")
        }
        ConnectionKind::Postgres => format!("'\\x{hex}'::bytea"),
        ConnectionKind::Sqlserver => format!("0x{hex}"),
        ConnectionKind::Clickhouse => format!("unhex('{hex}')"),
        ConnectionKind::Oracle => format!("HEXTORAW('{hex}')"),
        _ => format!("X'{hex}'"),
    }
}

/// 将转储单元格渲染为 SQL 字面量（保留 NULL / 布尔 / 数值 / 文本 / 二进制原始语义）。
pub fn format_dump_value(kind: ConnectionKind, cell: &DumpCell) -> String {
    match cell {
        DumpCell::Null => "NULL".to_string(),
        DumpCell::Bool(b) => match kind {
            // SQL Server / Oracle 没有布尔字面量，统一写 1/0
            ConnectionKind::Sqlserver | ConnectionKind::Oracle => {
                if *b { "1" } else { "0" }.to_string()
            }
            _ => if *b { "TRUE" } else { "FALSE" }.to_string(),
        },
        DumpCell::Int(raw) | DumpCell::Float(raw) => raw.to_string(),
        DumpCell::Bytes(bytes) => format_bytes_literal(kind, bytes),
        DumpCell::Text(text) => format_text_literal(kind, text),
    }
}

fn format_text_literal(kind: ConnectionKind, text: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let escaped = text
                .replace('\\', "\\\\")
                .replace('\0', "\\0")
                .replace('\r', "\\r")
                .replace('\n', "\\n")
                .replace('\'', "''");
            format!("'{escaped}'")
        }
        ConnectionKind::Clickhouse => {
            let escaped = text.replace('\\', "\\\\").replace('\'', "''");
            format!("'{escaped}'")
        }
        ConnectionKind::Sqlserver => format!("N'{}'", text.replace('\'', "''")),
        _ => format!("'{}'", text.replace('\'', "''")),
    }
}

/// 判断列类型是否可用于 `ORDER BY`（排除 PostgreSQL JSON/XML、SQL Server text/ntext/image/xml、
/// Oracle LOB/LONG/XMLType 等不可排序类型，避免无主键表兜底全列排序时导出失败）。
pub fn is_sortable_dump_column(kind: ConnectionKind, data_type: &str) -> bool {
    let dt = data_type.trim().to_ascii_lowercase();
    match kind {
        ConnectionKind::Postgres => {
            let unsortable_json = dt.starts_with("json") && !dt.starts_with("jsonb");
            !(unsortable_json || dt.starts_with("xml"))
        }
        ConnectionKind::Sqlserver => {
            let base = dt.split('(').next().unwrap_or("").trim();
            !matches!(
                base,
                "text" | "ntext" | "image" | "xml" | "geometry" | "geography"
            )
        }
        ConnectionKind::Oracle => {
            let base = dt.split('(').next().unwrap_or("").trim();
            !matches!(
                base,
                "clob" | "nclob" | "blob" | "bfile" | "long" | "long raw" | "xmltype"
            )
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let base = dt.split('(').next().unwrap_or("").trim();
            !matches!(
                base,
                "geometry"
                    | "point"
                    | "linestring"
                    | "polygon"
                    | "multipoint"
                    | "multilinestring"
                    | "multipolygon"
                    | "geometrycollection"
                    | "json"
            )
        }
        _ => true,
    }
}

/// 为不可排序的列生成可排序表达式（仅作无任何天然可排序列时的兜底排序键）。
fn sortable_column_expression(
    kind: ConnectionKind,
    column: &oxihelm_types::DbColumnMeta,
) -> Option<String> {
    if is_sortable_dump_column(kind, &column.data_type) {
        return Some(quote_ident(kind, &column.name));
    }
    let quoted = quote_ident(kind, &column.name);
    let base = column
        .data_type
        .trim()
        .to_ascii_lowercase()
        .split('(')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    match kind {
        ConnectionKind::Postgres => Some(format!("CAST({quoted} AS text)")),
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            if base == "json" {
                Some(format!("CAST({quoted} AS CHAR)"))
            } else {
                Some(format!("ST_AsBinary({quoted})"))
            }
        }
        ConnectionKind::Sqlserver => match base.as_str() {
            "geometry" | "geography" => Some(format!("{quoted}.STAsBinary()")),
            "xml" => Some(format!("CAST({quoted} AS nvarchar(max))")),
            "text" | "ntext" | "image" => Some(format!("CAST({quoted} AS varbinary(max))")),
            _ => None,
        },
        // Oracle 无通用 LOB/XML 排序表达式，交由 ROWID 兜底（见 fallback_order_expression）
        _ => None,
    }
}

/// 全列均不可排序时的方言稳定兜底排序键（保证分页 SQL 始终合法、有序且不重复/漏行）。
fn fallback_order_expression(kind: ConnectionKind) -> &'static str {
    match kind {
        // PostgreSQL 物理行号 ctid 在快照内唯一且可排序
        ConnectionKind::Postgres => "ctid",
        // Oracle 物理行号 ROWID 唯一且可排序
        ConnectionKind::Oracle => "ROWID",
        // SQL Server OFFSET/FETCH 语法要求必须带 ORDER BY（正常不会走到此分支）
        ConnectionKind::Sqlserver => "(SELECT NULL)",
        ConnectionKind::Sqlite => "rowid",
        _ => "1",
    }
}

/// 构造稳定排序子句：优先天然可排序的主键列；其次天然可排序列；
/// 全为不可排序类型时使用方言可排序表达式或物理行号兜底，保证分页查询始终合法且有序。
pub fn build_order_by(kind: ConnectionKind, columns: &[oxihelm_types::DbColumnMeta]) -> String {
    let natural: Vec<&oxihelm_types::DbColumnMeta> = columns
        .iter()
        .filter(|c| is_sortable_dump_column(kind, &c.data_type))
        .collect();
    let pk_natural: Vec<&oxihelm_types::DbColumnMeta> = natural
        .iter()
        .copied()
        .filter(|c| c.is_primary_key)
        .collect();
    if !pk_natural.is_empty() {
        return pk_natural
            .iter()
            .map(|c| quote_ident(kind, &c.name))
            .collect::<Vec<_>>()
            .join(", ");
    }
    if !natural.is_empty() {
        return natural
            .iter()
            .map(|c| quote_ident(kind, &c.name))
            .collect::<Vec<_>>()
            .join(", ");
    }
    let expressions: Vec<String> = columns
        .iter()
        .filter_map(|c| sortable_column_expression(kind, c))
        .collect();
    if !expressions.is_empty() {
        return expressions.join(", ");
    }
    fallback_order_expression(kind).to_string()
}

/// 按方言分派分页查询 SQL（始终带稳定 `ORDER BY`；MSSQL / Oracle 使用 `OFFSET … FETCH`）。
pub fn build_page_select(
    kind: ConnectionKind,
    quoted_table: &str,
    order_by: &str,
    offset: usize,
    page_size: usize,
) -> String {
    let order = if order_by.trim().is_empty() {
        fallback_order_expression(kind)
    } else {
        order_by.trim()
    };
    let order_clause = format!(" ORDER BY {order}");
    match kind {
        ConnectionKind::Sqlserver => format!(
            "SELECT * FROM {quoted_table}{order_clause} OFFSET {offset} ROWS FETCH NEXT {page_size} ROWS ONLY"
        ),
        ConnectionKind::Oracle => format!(
            "SELECT * FROM {quoted_table}{order_clause} OFFSET {offset} ROWS FETCH NEXT {page_size} ROWS ONLY"
        ),
        _ => format!(
            "SELECT * FROM {quoted_table}{order_clause} LIMIT {page_size} OFFSET {offset}"
        ),
    }
}

/// 判断 SQL Server 表是否包含 IDENTITY 列（导出数据时必须包裹 `SET IDENTITY_INSERT ON/OFF`）。
pub fn table_uses_identity_insert(
    kind: ConnectionKind,
    columns: &[oxihelm_types::DbColumnMeta],
) -> bool {
    kind == ConnectionKind::Sqlserver
        && columns
            .iter()
            .any(|c| c.extra.as_deref() == Some("IDENTITY"))
}

/// 导出快照事务开启语句（单一能力矩阵）：除 ClickHouse 外均开启只读/一致性快照会话。
///
/// - MySQL / MariaDB：`START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`
/// - PostgreSQL：`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`
/// - SQLite：`BEGIN DEFERRED`（读事务快照，WAL 模式下提供一致读视图）
/// - SQL Server：`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; BEGIN TRANSACTION`
/// - Oracle：`SET TRANSACTION READ ONLY`
/// - ClickHouse：无事务能力，返回 `None`（导出文件头会显式标注「最终一致语义」）
pub fn snapshot_begin_sql(kind: ConnectionKind) -> Option<&'static str> {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            Some("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY")
        }
        ConnectionKind::Postgres => {
            Some("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        }
        ConnectionKind::Sqlite => Some("BEGIN DEFERRED"),
        ConnectionKind::Sqlserver => {
            Some("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; BEGIN TRANSACTION")
        }
        ConnectionKind::Oracle => Some("SET TRANSACTION READ ONLY"),
        _ => None,
    }
}

/// 导出快照结束语句（与 `snapshot_begin_sql` 能力矩阵一致；无快照引擎返回 `ROLLBACK`）。
pub fn snapshot_end_sql(kind: ConnectionKind) -> &'static str {
    match kind {
        ConnectionKind::Mysql
        | ConnectionKind::Mariadb
        | ConnectionKind::Postgres
        | ConnectionKind::Sqlite
        | ConnectionKind::Sqlserver
        | ConnectionKind::Oracle => "COMMIT",
        _ => "ROLLBACK",
    }
}

/// 当前引擎是否支持跨语句事务快照（`snapshot_begin_sql` 非 None 即支持，单一真相）。
pub fn snapshot_supported(kind: ConnectionKind) -> bool {
    snapshot_begin_sql(kind).is_some()
}

/// 原子流式转储单表或整库为 `.sql` 文件（先写 `.part`，成功后再原子重命名）。
pub async fn dump_sql_file<F>(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &DbDumpSqlInput,
    task_id: &str,
    cancel_flag: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<DbDumpSqlResult>
where
    F: FnMut(DbSqlIoProgress),
{
    let out_str = input.output_path.trim();
    if out_str.is_empty() {
        return Err(OxiError::Validation("导出目标文件路径不能为空".to_string()));
    }
    if !input.include_schema && !input.include_data {
        return Err(OxiError::Validation(
            "至少需要勾选「导出表结构」或「导出表数据」之一".to_string(),
        ));
    }

    let start = Instant::now();
    let db_opt = input
        .database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            conn_info
                .database
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    // 先开启受管转储会话（支持快照的引擎在此开启只读快照事务）；表清单、表结构与分页数据
    // 全部在同一快照会话内读取，schema-only 导出同样受快照保护
    let mut dump_conn = DumpConn::open(conn_info, secret, db_opt).await?;
    let target_tables: Vec<String> = if !input.tables.is_empty() {
        input.tables.clone()
    } else {
        match crate::data_io_ext::dump_meta::list_tables(&mut dump_conn, conn_info, secret, db_opt)
            .await
        {
            Ok(tables) => tables,
            Err(err) => {
                dump_conn.finish().await;
                return Err(err);
            }
        }
    };

    if target_tables.is_empty() {
        dump_conn.finish().await;
        return Err(OxiError::Validation(
            "当前数据库下没有可导出的数据表".to_string(),
        ));
    }

    let target_path = PathBuf::from(out_str);
    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| OxiError::Execution(format!("创建导出目录失败: {e}")))?;
        }
    }
    let part_path = PathBuf::from(format!("{}.part", target_path.display()));
    let file = File::create(&part_path)
        .map_err(|e| OxiError::Execution(format!("创建临时导出文件失败: {e}")))?;
    let mut writer = BufWriter::with_capacity(256 * 1024, file);

    let write_res: OxiResult<(usize, u64)> = async {
        writeln!(
            writer,
            "-- OxiHelm SQL Dump\n-- Connection: {} ({:?})\n-- Database: {}\n-- Generated at: {}",
            conn_info.name,
            conn_info.kind,
            db_opt.unwrap_or("main"),
            Utc::now().to_rfc3339()
        )
        .map_err(|e| OxiError::Execution(format!("写入导出文件头失败: {e}")))?;
        if let Some(snapshot_sql) = snapshot_begin_sql(conn_info.kind) {
            writeln!(writer, "-- Snapshot: {snapshot_sql}")
                .map_err(|e| OxiError::Execution(format!("写入快照注释失败: {e}")))?;
        } else {
            writeln!(
                writer,
                "-- Snapshot: unsupported-by-engine（该引擎不支持跨语句事务快照，导出为最终一致语义）"
            )
            .map_err(|e| OxiError::Execution(format!("写入快照注释失败: {e}")))?;
        }
        writeln!(writer).map_err(|e| OxiError::Execution(format!("写入换行失败: {e}")))?;

        let total_tables = target_tables.len() as u64;
        let mut total_rows = 0u64;

        for (idx, tbl) in target_tables.iter().enumerate() {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err(OxiError::Execution("用户已取消 SQL 导出任务".to_string()));
            }
            on_progress(DbSqlIoProgress {
                task_id: task_id.to_string(),
                phase: "dump".to_string(),
                current: idx as u64,
                total: total_tables,
                current_item: tbl.clone(),
                message: format!("正在导出表 {tbl}（{}/{}）...", idx + 1, total_tables),
            });

            let q_tbl = quote_table(conn_info.kind, db_opt, tbl);
            writeln!(
                writer,
                "-- ----------------------------\n-- Table: {tbl}\n-- ----------------------------"
            )
            .map_err(|e| OxiError::Execution(format!("写入注释失败: {e}")))?;

            if input.drop_if_exists {
                writeln!(writer, "DROP TABLE IF EXISTS {q_tbl};")
                    .map_err(|e| OxiError::Execution(format!("写入 DROP 语句失败: {e}")))?;
            }

            // 结构信息在同一快照会话内读取（同时用于 DDL、稳定排序键与 IDENTITY_INSERT 判定）
            let structure = crate::data_io_ext::dump_meta::fetch_table_structure(
                &mut dump_conn,
                conn_info,
                secret,
                db_opt,
                tbl,
            )
            .await?;
            if input.include_schema {
                if let Some(ddl) = structure
                    .ddl
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if ddl.ends_with(';') {
                        writeln!(writer, "{ddl}\n")
                    } else {
                        writeln!(writer, "{ddl};\n")
                    }
                    .map_err(|e| OxiError::Execution(format!("写入 DDL 失败: {e}")))?;
                }
            }
            let order_by = build_order_by(conn_info.kind, &structure.columns);
            let identity_insert = table_uses_identity_insert(conn_info.kind, &structure.columns);

            if input.include_data {
                if identity_insert {
                    writeln!(writer, "SET IDENTITY_INSERT {q_tbl} ON;").map_err(|e| {
                        OxiError::Execution(format!("写入 IDENTITY_INSERT 失败: {e}"))
                    })?;
                }
                let mut offset = 0usize;
                loop {
                    if cancel_flag.load(Ordering::SeqCst) {
                        return Err(OxiError::Execution("用户已取消 SQL 导出任务".to_string()));
                    }
                    let page_sql = build_page_select(
                        conn_info.kind,
                        &q_tbl,
                        &order_by,
                        offset,
                        DUMP_PAGE_SIZE,
                    );
                    let page = dump_conn.fetch_page(&page_sql).await?;
                    if page.rows.is_empty() || page.columns.is_empty() {
                        break;
                    }
                    let cols_sql = page
                        .columns
                        .iter()
                        .map(|c| quote_ident(conn_info.kind, c))
                        .collect::<Vec<_>>()
                        .join(", ");

                    for chunk in page.rows.chunks(INSERT_BATCH_ROWS) {
                        writeln!(writer, "INSERT INTO {q_tbl} ({cols_sql}) VALUES")
                            .map_err(|e| OxiError::Execution(format!("写入 INSERT 失败: {e}")))?;
                        for (r_i, row) in chunk.iter().enumerate() {
                            let vals = row
                                .iter()
                                .map(|v| format_dump_value(conn_info.kind, v))
                                .collect::<Vec<_>>()
                                .join(", ");
                            if r_i + 1 == chunk.len() {
                                writeln!(writer, "  ({vals});")
                            } else {
                                writeln!(writer, "  ({vals}),")
                            }
                            .map_err(|e| OxiError::Execution(format!("写入行数据失败: {e}")))?;
                        }
                        total_rows += chunk.len() as u64;
                    }

                    if page.rows.len() < DUMP_PAGE_SIZE {
                        break;
                    }
                    offset += page.rows.len();
                }
                if identity_insert {
                    writeln!(writer, "SET IDENTITY_INSERT {q_tbl} OFF;").map_err(|e| {
                        OxiError::Execution(format!("写入 IDENTITY_INSERT 失败: {e}"))
                    })?;
                }
                writeln!(writer).map_err(|e| OxiError::Execution(format!("写入换行失败: {e}")))?;
            }
        }

        writer
            .flush()
            .map_err(|e| OxiError::Execution(format!("刷新导出文件缓冲失败: {e}")))?;
        Ok((target_tables.len(), total_rows))
    }
    .await;
    dump_conn.finish().await;

    drop(writer);
    match write_res {
        Ok((tables_exported, rows_exported)) => {
            if target_path.exists() {
                let _ = fs::remove_file(&target_path);
            }
            fs::rename(&part_path, &target_path)
                .map_err(|e| OxiError::Execution(format!("原子落盘导出文件失败: {e}")))?;
            let bytes_written = fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
            let elapsed_ms = start.elapsed().as_millis() as u64;
            on_progress(DbSqlIoProgress {
                task_id: task_id.to_string(),
                phase: "dump".to_string(),
                current: tables_exported as u64,
                total: tables_exported as u64,
                current_item: String::new(),
                message: format!("导出完成：共 {tables_exported} 张表，{rows_exported} 行"),
            });
            Ok(DbDumpSqlResult {
                output_path: target_path.to_string_lossy().to_string(),
                tables_exported,
                rows_exported,
                bytes_written,
                elapsed_ms,
                message: format!(
                    "SQL 导出成功：共 {tables_exported} 张表、{rows_exported} 行（{elapsed_ms} ms）"
                ),
            })
        }
        Err(err) => {
            let _ = fs::remove_file(&part_path);
            Err(err)
        }
    }
}
