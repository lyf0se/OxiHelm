//! 本地数据文件即拖即查引擎（CSV / TSV / JSON / NDJSON / XLSX / XLS / ODS / Parquet / SQLite，M3.3）。
//!
//! 设计特点：
//! - 轻量化零 C++ 重型引擎依赖：采用纯 Rust `parquet` 读取器 + 内存 `rusqlite` 临时表；
//! - 磁盘 `.sqlite` / `.db` 文件以 `SQLITE_OPEN_READ_ONLY` 只读打开，绝不破坏原文件；
//! - CSV / TSV / JSON / NDJSON / Parquet 流式载入内存临时表并自动创建 `data` 通用视图别名，
//!   支持完整 SQLite SQL（`WHERE` / `GROUP BY` / `HAVING` / 窗口函数 / `CTE` / `json_extract`）聚合分析。

use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use oxihelm_types::{
    DbQueryResult, LocalDataFileColumn, LocalDataFileFormat, LocalDataQueryInput,
    LocalDataSessionInfo, OxiError, OxiResult,
};
use parquet::file::reader::{FileReader, SerializedFileReader};
use rusqlite::types::Value as SqliteValue;
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::data_io_ext::encoding::decode_head_sample;
use crate::data_io_ext::local_files::{
    deduplicate_column_names, detect_csv_delimiter, infer_json_column_sql_type,
    infer_json_values_column_sql_type, infer_text_column_sql_type, json_cell_to_sqlite,
    parse_text_cell_for_type, sqlite_ref_to_json, JsonObjectStream, StreamCsvReader,
    JSON_SAMPLE_ROWS,
};

/// 内存临时表最大装载行数（兼顾分析能力与桌面内存安全）。
const MAX_IN_MEMORY_ROWS: usize = 200_000;
/// 单次 SQL 查询预览最大返回行数。
const MAX_QUERY_PREVIEW_ROWS: usize = 2000;
/// 默认首屏预览行数。
const DEFAULT_PREVIEW_LIMIT: usize = 100;
/// 全局最多同时保留的本地文件会话数（超出按最久未访问淘汰）。
const MAX_ACTIVE_SESSIONS: usize = 12;

pub(crate) struct LocalSessionEntry {
    conn: Connection,
    last_used: Instant,
}

pub(crate) static SESSION_STORE: OnceLock<Mutex<HashMap<String, LocalSessionEntry>>> =
    OnceLock::new();

fn session_store() -> &'static Mutex<HashMap<String, LocalSessionEntry>> {
    SESSION_STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

// ===========================================================================
// 一、公共入口：打开本地文件、执行 SQL、关闭释放
// ===========================================================================

/// 打开本地数据文件（CSV / TSV / JSON / NDJSON / XLSX / XLS / ODS / Parquet / SQLite）并创建临时查询会话。
pub async fn open_local_data_file(file_path: String) -> OxiResult<LocalDataSessionInfo> {
    tokio::task::spawn_blocking(move || open_local_data_file_sync(&file_path))
        .await
        .map_err(|e| OxiError::Execution(format!("本地数据文件装载任务异常: {e}")))?
}

/// 对已打开的本地数据文件会话执行只读 SQL 聚合分析查询。
pub async fn query_local_data_file(input: LocalDataQueryInput) -> OxiResult<DbQueryResult> {
    tokio::task::spawn_blocking(move || query_local_data_file_sync(&input))
        .await
        .map_err(|e| OxiError::Execution(format!("本地数据文件查询任务异常: {e}")))?
}

/// 关闭并释放指定本地数据文件内存会话。
pub fn close_local_data_file(session_id: &str) -> bool {
    if let Ok(mut guard) = session_store().lock() {
        return guard.remove(session_id.trim()).is_some();
    }
    false
}

// ===========================================================================
// 二、核心同步装载与查询逻辑
// ===========================================================================

fn open_local_data_file_sync(raw_path: &str) -> OxiResult<LocalDataSessionInfo> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("本地数据文件路径不能为空".to_string()));
    }
    let path = Path::new(trimmed);
    if !path.is_file() {
        return Err(OxiError::Validation(format!(
            "文件不存在或不是常规文件：{}",
            path.display()
        )));
    }

    let start = Instant::now();
    let file_size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("data")
        .to_string();

    let format = detect_local_file_format(path)?;
    let (conn, table_name, available_tables, columns, row_count, truncated) = match format {
        LocalDataFileFormat::Sqlite => open_readonly_sqlite(path)?,
        LocalDataFileFormat::Parquet => load_parquet_into_memory(path, &file_name)?,
        LocalDataFileFormat::Csv => load_delimited_into_memory(path, &file_name, None)?,
        LocalDataFileFormat::Tsv => load_delimited_into_memory(path, &file_name, Some('\t'))?,
        LocalDataFileFormat::Json => load_json_into_memory(path, &file_name, false)?,
        LocalDataFileFormat::Ndjson => load_json_into_memory(path, &file_name, true)?,
        LocalDataFileFormat::Xlsx => load_xlsx_into_memory(path, &file_name)?,
    };

    let default_sql = if table_name.is_empty() {
        "SELECT name, type FROM sqlite_master WHERE type IN ('table','view');".to_string()
    } else {
        format!(
            "SELECT * FROM {} LIMIT {DEFAULT_PREVIEW_LIMIT};",
            quote_sqlite_ident(&table_name)
        )
    };

    let preview = execute_readonly_sqlite_query(&conn, &default_sql)?;
    let session_id = format!("local-{}", uuid::Uuid::new_v4().simple());

    {
        let mut guard = session_store()
            .lock()
            .map_err(|_| OxiError::Execution("本地文件会话池锁异常".to_string()))?;
        // 超出上限时淘汰最久未使用的会话
        while guard.len() >= MAX_ACTIVE_SESSIONS {
            if let Some(oldest_key) = guard
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&oldest_key);
            } else {
                break;
            }
        }
        guard.insert(
            session_id.clone(),
            LocalSessionEntry {
                conn,
                last_used: Instant::now(),
            },
        );
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message = if truncated {
        format!(
            "已装载前 {row_count} 行（超出 {MAX_IN_MEMORY_ROWS} 行内存预览上限），耗时 {elapsed_ms} ms"
        )
    } else {
        format!("已装载 {row_count} 行，表名 `{table_name}`，耗时 {elapsed_ms} ms")
    };

    Ok(LocalDataSessionInfo {
        session_id,
        file_path: trimmed.to_string(),
        file_name,
        format,
        file_size_bytes,
        table_name,
        available_tables,
        columns,
        row_count,
        truncated,
        default_sql,
        preview,
        elapsed_ms,
        message,
    })
}

fn query_local_data_file_sync(input: &LocalDataQueryInput) -> OxiResult<DbQueryResult> {
    let sql = input.sql.trim();
    if sql.is_empty() {
        return Err(OxiError::Validation("SQL 查询语句不能为空".to_string()));
    }
    ensure_readonly_local_sql(sql)?;

    let mut guard = session_store()
        .lock()
        .map_err(|_| OxiError::Execution("本地文件会话池锁异常".to_string()))?;
    let entry = guard.get_mut(input.session_id.trim()).ok_or_else(|| {
        OxiError::Validation("本地数据文件会话已关闭或过期，请重新拖入文件打开".to_string())
    })?;
    entry.last_used = Instant::now();
    execute_readonly_sqlite_query(&entry.conn, sql)
}

/// 限制本地临时查询引擎仅执行只读分析语句与只读元数据 PRAGMA（fail-closed，实现见 data_io_ext::local_guard）。
fn ensure_readonly_local_sql(sql: &str) -> OxiResult<()> {
    crate::data_io_ext::local_guard::ensure_readonly_local_sql(sql)
}

fn execute_readonly_sqlite_query(conn: &Connection, sql: &str) -> OxiResult<DbQueryResult> {
    let start = Instant::now();
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| OxiError::Execution(format!("SQL 解析失败: {e}")))?;

    let columns: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
    let col_count = columns.len();
    let mut rows_iter = stmt
        .query([])
        .map_err(|e| OxiError::Execution(format!("SQL 执行失败: {e}")))?;

    let mut rows = Vec::new();
    let mut truncated = false;

    while let Some(row) = rows_iter
        .next()
        .map_err(|e| OxiError::Execution(format!("读取结果行失败: {e}")))?
    {
        if rows.len() >= MAX_QUERY_PREVIEW_ROWS {
            truncated = true;
            break;
        }
        let mut vals = Vec::with_capacity(col_count);
        for i in 0..col_count {
            let v = row
                .get_ref(i)
                .map_err(|e| OxiError::Execution(format!("读取列 {i} 失败: {e}")))?;
            vals.push(sqlite_ref_to_json(v));
        }
        rows.push(vals);
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message = if truncated {
        format!("返回超过 {MAX_QUERY_PREVIEW_ROWS} 行，已截断预览前 {MAX_QUERY_PREVIEW_ROWS} 行")
    } else {
        format!("查询成功，返回 {} 行", rows.len())
    };
    Ok(DbQueryResult {
        columns,
        rows,
        affected_rows: 0,
        elapsed_ms,
        truncated,
        message,
    })
}

// ===========================================================================
// 三、格式探测与文件名清洗
// ===========================================================================

/// 根据扩展名与文件头魔数精准探测本地数据文件格式。
pub fn detect_local_file_format(path: &Path) -> OxiResult<LocalDataFileFormat> {
    let mut head = [0u8; 32];
    let n = File::open(path)
        .and_then(|mut f| f.read(&mut head))
        .map_err(|e| OxiError::Execution(format!("读取文件头失败: {e}")))?;
    let sample = &head[..n];

    if sample.starts_with(b"PAR1") {
        return Ok(LocalDataFileFormat::Parquet);
    }
    if sample.starts_with(b"SQLite format 3\0") {
        return Ok(LocalDataFileFormat::Sqlite);
    }

    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "parquet" | "pq" => Ok(LocalDataFileFormat::Parquet),
        "sqlite" | "sqlite3" | "db" | "db3" => Ok(LocalDataFileFormat::Sqlite),
        "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => Ok(LocalDataFileFormat::Xlsx),
        "tsv" | "tab" => Ok(LocalDataFileFormat::Tsv),
        "ndjson" | "jsonl" => Ok(LocalDataFileFormat::Ndjson),
        "json" => {
            let trimmed = decode_head_sample(sample);
            let first = trimmed.trim_start_matches('\u{feff}').trim_start();
            if first.starts_with('[') {
                Ok(LocalDataFileFormat::Json)
            } else {
                Ok(LocalDataFileFormat::Ndjson)
            }
        }
        "csv" | "txt" => Ok(LocalDataFileFormat::Csv),
        other => Err(OxiError::Validation(format!(
            "暂不支持的文件扩展名 `.{other}`，支持 .csv / .tsv / .json / .jsonl / .ndjson / .xlsx / .xls / .ods / .parquet / .sqlite / .db"
        ))),
    }
}

fn sanitize_table_name(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("data");
    let mut cleaned: String = stem
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    while cleaned.contains("__") {
        cleaned = cleaned.replace("__", "_");
    }
    cleaned = cleaned.trim_matches('_').to_string();
    if cleaned.is_empty() || cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        cleaned = format!("t_{cleaned}");
    }
    if cleaned == "t_" {
        "data".to_string()
    } else {
        cleaned
    }
}

fn quote_sqlite_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

// ===========================================================================
// 四、各格式装载器：SQLite / Parquet / CSV & TSV / JSON & NDJSON
// ===========================================================================

type LoadedTableTuple = (
    Connection,
    String,
    Vec<String>,
    Vec<LocalDataFileColumn>,
    u64,
    bool,
);

fn open_readonly_sqlite(path: &Path) -> OxiResult<LoadedTableTuple> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| OxiError::Execution(format!("只读打开本地 SQLite 文件失败: {e}")))?;

    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
             ORDER BY type ASC, name ASC",
        )
        .map_err(|e| OxiError::Execution(format!("读取 SQLite 表清单失败: {e}")))?;

    let tables: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| OxiError::Execution(format!("遍历 SQLite 表清单失败: {e}")))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);

    let first_table = tables.first().cloned().unwrap_or_default();
    let mut columns = Vec::new();
    let mut row_count = 0u64;

    if !first_table.is_empty() {
        let pragma_sql = format!("PRAGMA table_info({});", quote_sqlite_ident(&first_table));
        if let Ok(mut p_stmt) = conn.prepare(&pragma_sql) {
            if let Ok(iter) = p_stmt.query_map([], |r| {
                Ok(LocalDataFileColumn {
                    name: r.get::<_, String>(1)?,
                    sql_type: r.get::<_, String>(2).unwrap_or_else(|_| "TEXT".to_string()),
                })
            }) {
                columns = iter.filter_map(Result::ok).collect();
            }
        }
        let cnt_sql = format!("SELECT COUNT(*) FROM {};", quote_sqlite_ident(&first_table));
        row_count = conn
            .query_row(&cnt_sql, [], |r| r.get::<_, i64>(0))
            .unwrap_or(0)
            .max(0) as u64;
    }

    Ok((conn, first_table, tables, columns, row_count, false))
}

fn load_parquet_into_memory(path: &Path, file_name: &str) -> OxiResult<LoadedTableTuple> {
    let file =
        File::open(path).map_err(|e| OxiError::Execution(format!("打开 Parquet 文件失败: {e}")))?;
    let reader = SerializedFileReader::new(file)
        .map_err(|e| OxiError::Execution(format!("解析 Parquet 元数据失败: {e}")))?;

    let schema = reader.metadata().file_metadata().schema_descr();
    let root_fields = schema.root_schema().get_fields();
    let raw_col_names: Vec<String> = root_fields.iter().map(|f| f.name().to_string()).collect();
    let col_names = deduplicate_column_names(raw_col_names);

    let columns: Vec<LocalDataFileColumn> = root_fields
        .iter()
        .zip(col_names.iter())
        .map(|(f, name)| {
            let sql_type = if f.is_primitive() {
                match f.get_physical_type() {
                    parquet::basic::Type::BOOLEAN
                    | parquet::basic::Type::INT32
                    | parquet::basic::Type::INT64 => "INTEGER",
                    parquet::basic::Type::FLOAT | parquet::basic::Type::DOUBLE => "REAL",
                    _ => "TEXT",
                }
            } else {
                "TEXT"
            };
            LocalDataFileColumn {
                name: name.clone(),
                sql_type: sql_type.to_string(),
            }
        })
        .collect();

    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;

    let row_iter = reader
        .get_row_iter(None)
        .map_err(|e| OxiError::Execution(format!("读取 Parquet 行流失败: {e}")))?;

    let insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;

    let mut row_count = 0u64;
    let mut truncated = false;
    {
        let mut stmt = tx
            .prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?;

        for row_res in row_iter {
            if row_count as usize >= MAX_IN_MEMORY_ROWS {
                truncated = true;
                break;
            }
            let row =
                row_res.map_err(|e| OxiError::Execution(format!("解码 Parquet 行失败: {e}")))?;
            let mut vals = Vec::with_capacity(columns.len());
            for (_, field) in row.get_column_iter().take(columns.len()) {
                vals.push(crate::data_io_ext::parquet_fmt::parquet_field_to_sqlite(
                    field,
                ));
            }
            while vals.len() < columns.len() {
                vals.push(SqliteValue::Null);
            }
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 Parquet 临时行失败: {e}")))?;
            row_count += 1;
        }
    }
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;

    let available = create_data_alias_view(&conn, &table_name);
    Ok((conn, table_name, available, columns, row_count, truncated))
}

fn load_delimited_into_memory(
    path: &Path,
    file_name: &str,
    forced_delim: Option<char>,
) -> OxiResult<LoadedTableTuple> {
    // 仅读取文件头 64KB 样本（按探测编码解码）识别分隔符，随后全程流式逐记录读取
    let delim = match forced_delim {
        Some(d) => d,
        None => {
            let mut head = vec![0u8; 64 * 1024];
            let mut file = File::open(path)
                .map_err(|e| OxiError::Execution(format!("打开 CSV/TSV 文件失败: {e}")))?;
            let n = file
                .read(&mut head)
                .map_err(|e| OxiError::Execution(format!("读取 CSV/TSV 文件失败: {e}")))?;
            head.truncate(n);
            detect_csv_delimiter(&decode_head_sample(&head))
        }
    };

    let mut reader = StreamCsvReader::open(path, delim)?;
    let Some(header_row) = reader.next_row()? else {
        return Err(OxiError::Validation("CSV/TSV 文件内容为空".to_string()));
    };
    let col_names = deduplicate_column_names(header_row);

    // 采样前 200 行推断列类型；采样结束后建表并继续流式写入剩余记录
    let mut sample_rows: Vec<Vec<String>> = Vec::new();
    while sample_rows.len() < 200 {
        match reader.next_row()? {
            Some(row) => sample_rows.push(row),
            None => break,
        }
    }
    let columns: Vec<LocalDataFileColumn> = col_names
        .iter()
        .enumerate()
        .map(|(col_idx, name)| LocalDataFileColumn {
            name: name.clone(),
            sql_type: infer_text_column_sql_type(&sample_rows, col_idx).to_string(),
        })
        .collect();

    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;

    let insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;
    let mut row_count = 0u64;
    let mut truncated = false;
    {
        let mut stmt = tx
            .prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?;
        let mut write_row = |row: &[String]| -> OxiResult<()> {
            let mut vals = Vec::with_capacity(columns.len());
            for (i, col) in columns.iter().enumerate() {
                let raw = row.get(i).map(String::as_str).unwrap_or("");
                vals.push(parse_text_cell_for_type(raw, &col.sql_type));
            }
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 CSV 临时行失败: {e}")))?;
            Ok(())
        };
        for row in &sample_rows {
            write_row(row)?;
            row_count += 1;
        }
        while let Some(row) = reader.next_row()? {
            if row_count as usize >= MAX_IN_MEMORY_ROWS {
                truncated = true;
                break;
            }
            write_row(&row)?;
            row_count += 1;
        }
    }
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;

    let available = create_data_alias_view(&conn, &table_name);
    Ok((conn, table_name, available, columns, row_count, truncated))
}

/// 把单个 JSON 对象写入内存表；若出现采样窗口未覆盖的新字段则动态加列（TEXT），确保数据不丢。
fn insert_json_row<'conn>(
    tx: &'conn rusqlite::Transaction<'_>,
    stmt: &mut Option<rusqlite::Statement<'conn>>,
    insert_sql: &mut String,
    raw_keys: &mut Vec<String>,
    columns: &mut Vec<LocalDataFileColumn>,
    table_name: &str,
    obj: &JsonMap<String, JsonValue>,
) -> OxiResult<()> {
    let mut schema_changed = false;
    for key in obj.keys() {
        if raw_keys.iter().any(|k| k == key) {
            continue;
        }
        let mut merged_keys = raw_keys.clone();
        merged_keys.push(key.clone());
        let col_name = deduplicate_column_names(merged_keys)
            .last()
            .cloned()
            .unwrap_or_else(|| key.clone());
        let ddl = format!(
            "ALTER TABLE {} ADD COLUMN {} TEXT;",
            quote_sqlite_ident(table_name),
            quote_sqlite_ident(&col_name)
        );
        tx.execute(&ddl, []).map_err(|e| {
            OxiError::Execution(format!("为 JSON 新字段 `{key}` 动态加列失败: {e}"))
        })?;
        raw_keys.push(key.clone());
        columns.push(LocalDataFileColumn {
            name: col_name,
            sql_type: "TEXT".to_string(),
        });
        schema_changed = true;
    }
    if schema_changed {
        *stmt = None;
        *insert_sql = build_insert_placeholder_sql(table_name, columns);
        *stmt = Some(
            tx.prepare(insert_sql)
                .map_err(|e| OxiError::Execution(format!("重建 JSON 写入语句失败: {e}")))?,
        );
    }
    let mut vals = Vec::with_capacity(raw_keys.len());
    for key in raw_keys.iter() {
        vals.push(json_cell_to_sqlite(obj.get(key)));
    }
    let prepared = stmt
        .as_mut()
        .ok_or_else(|| OxiError::Execution("JSON 写入语句未准备".to_string()))?;
    prepared
        .execute(params_from_iter(vals.iter()))
        .map_err(|e| OxiError::Execution(format!("写入 JSON 临时行失败: {e}")))?;
    Ok(())
}

fn load_json_into_memory(
    path: &Path,
    file_name: &str,
    ndjson: bool,
) -> OxiResult<LoadedTableTuple> {
    // 流式读取对象：先读 JSON_SAMPLE_ROWS 条采样收集字段与推断类型，超出窗口的新字段动态加列
    let mut stream = JsonObjectStream::open(path, !ndjson)?;
    let mut sample: Vec<JsonMap<String, JsonValue>> = Vec::new();
    while sample.len() < JSON_SAMPLE_ROWS {
        match stream.next_object()? {
            Some(obj) => sample.push(obj),
            None => break,
        }
    }
    if sample.is_empty() {
        return Err(OxiError::Validation(
            "JSON 文件中未包含任何数据记录".to_string(),
        ));
    }

    // 收集采样窗口内出现过的字段名（保持稳定字典序，id/_id 置顶）
    let mut keys_set = BTreeSet::new();
    for obj in &sample {
        for k in obj.keys() {
            keys_set.insert(k.clone());
        }
    }
    let mut raw_keys: Vec<String> = keys_set.into_iter().collect();
    for priority in ["_id", "id"] {
        if let Some(pos) = raw_keys.iter().position(|k| k == priority) {
            let key = raw_keys.remove(pos);
            raw_keys.insert(0, key);
        }
    }
    let col_names = deduplicate_column_names(raw_keys.clone());
    let mut columns: Vec<LocalDataFileColumn> = raw_keys
        .iter()
        .zip(col_names.iter())
        .map(|(orig_key, col_name)| LocalDataFileColumn {
            name: col_name.clone(),
            sql_type: infer_json_column_sql_type(&sample, orig_key).to_string(),
        })
        .collect();

    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;

    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;
    let mut insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let mut stmt: Option<rusqlite::Statement<'_>> = Some(
        tx.prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?,
    );
    let mut row_count = 0u64;
    let mut truncated = false;
    for obj in &sample {
        insert_json_row(
            &tx,
            &mut stmt,
            &mut insert_sql,
            &mut raw_keys,
            &mut columns,
            &table_name,
            obj,
        )?;
        row_count += 1;
    }
    while let Some(obj) = stream.next_object()? {
        if row_count as usize >= MAX_IN_MEMORY_ROWS {
            truncated = true;
            break;
        }
        insert_json_row(
            &tx,
            &mut stmt,
            &mut insert_sql,
            &mut raw_keys,
            &mut columns,
            &table_name,
            &obj,
        )?;
        row_count += 1;
    }
    drop(stmt);
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;

    let available = create_data_alias_view(&conn, &table_name);
    Ok((conn, table_name, available, columns, row_count, truncated))
}

/// 装载本地 xlsx/xls/ods 文件（读取首个工作表，首行作为表头）。
fn load_xlsx_into_memory(path: &Path, file_name: &str) -> OxiResult<LoadedTableTuple> {
    let (headers, mut rows, _estimated) =
        crate::excel_io::read_sheet_rows(path, None, true, Some(MAX_IN_MEMORY_ROWS + 1))?;
    let truncated = rows.len() > MAX_IN_MEMORY_ROWS;
    if truncated {
        rows.truncate(MAX_IN_MEMORY_ROWS);
    }
    let col_names = deduplicate_column_names(headers);
    if col_names.is_empty() {
        return Err(OxiError::Validation(
            "Excel 工作表未包含任何可装载的列".to_string(),
        ));
    }
    let columns: Vec<LocalDataFileColumn> = col_names
        .iter()
        .enumerate()
        .map(|(idx, name)| LocalDataFileColumn {
            name: name.clone(),
            sql_type: infer_json_values_column_sql_type(&rows, idx).to_string(),
        })
        .collect();
    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;
    let insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;
    {
        let mut stmt = tx
            .prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?;
        for row in &rows {
            let vals: Vec<SqliteValue> = (0..columns.len())
                .map(|i| json_cell_to_sqlite(row.get(i)))
                .collect();
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 Excel 临时行失败: {e}")))?;
        }
    }
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;
    let available = create_data_alias_view(&conn, &table_name);
    Ok((
        conn,
        table_name,
        available,
        columns,
        rows.len() as u64,
        truncated,
    ))
}

fn create_memory_table(
    conn: &Connection,
    table_name: &str,
    columns: &[LocalDataFileColumn],
) -> OxiResult<()> {
    if columns.is_empty() {
        return Err(OxiError::Validation("未检测到任何可装载的列".to_string()));
    }
    let defs: Vec<String> = columns
        .iter()
        .map(|c| format!("{} {}", quote_sqlite_ident(&c.name), c.sql_type))
        .collect();
    let ddl = format!(
        "CREATE TABLE {} ({});",
        quote_sqlite_ident(table_name),
        defs.join(", ")
    );
    conn.execute(&ddl, [])
        .map_err(|e| OxiError::Execution(format!("创建内存临时表失败: {e}")))?;
    Ok(())
}

fn create_data_alias_view(conn: &Connection, table_name: &str) -> Vec<String> {
    let mut list = vec![table_name.to_string()];
    if !table_name.eq_ignore_ascii_case("data") {
        let view_sql = format!(
            "CREATE VIEW \"data\" AS SELECT * FROM {};",
            quote_sqlite_ident(table_name)
        );
        if conn.execute(&view_sql, []).is_ok() {
            list.push("data".to_string());
        }
    }
    list
}

fn build_insert_placeholder_sql(table_name: &str, columns: &[LocalDataFileColumn]) -> String {
    let cols: Vec<String> = columns
        .iter()
        .map(|c| quote_sqlite_ident(&c.name))
        .collect();
    let placeholders = vec!["?"; columns.len()].join(", ");
    format!(
        "INSERT INTO {} ({}) VALUES ({})",
        quote_sqlite_ident(table_name),
        cols.join(", "),
        placeholders
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use parquet::column::writer::ColumnWriter;
    use parquet::data_type::ByteArray;
    use parquet::file::properties::WriterProperties;
    use parquet::file::writer::SerializedFileWriter;
    use parquet::schema::parser::parse_message_type;
    use std::sync::Arc;

    fn temp_file(ext: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "oxihelm_local_q_{}_{}.{ext}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ))
    }

    #[tokio::test]
    async fn test_csv_and_json_local_sql_analytics() {
        let csv_path = temp_file("csv");
        fs::write(
            &csv_path,
            "\u{feff}region,amount,qty\nCN,100.5,2\nUS,50.0,1\nCN,200.5,3\n",
        )
        .unwrap();

        let info = open_local_data_file(csv_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(info.format, LocalDataFileFormat::Csv);
        assert_eq!(info.row_count, 3);
        assert!(info.available_tables.contains(&"data".to_string()));
        assert_eq!(info.columns[1].sql_type, "REAL");
        assert_eq!(info.columns[2].sql_type, "INTEGER");

        // 通过 `data` 别名执行聚合 SQL
        let agg = query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "SELECT region, SUM(amount) AS total, SUM(qty) AS cnt FROM data GROUP BY region ORDER BY total DESC".to_string(),
        })
        .await
        .unwrap();
        assert_eq!(agg.rows.len(), 2);
        assert_eq!(agg.rows[0][0], serde_json::json!("CN"));
        assert_eq!(agg.rows[0][1], serde_json::json!(301.0));
        assert_eq!(agg.rows[0][2], serde_json::json!(5));

        // 拦截写语句
        assert!(query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "DROP TABLE data".to_string(),
        })
        .await
        .is_err());

        assert!(close_local_data_file(&info.session_id));
        let _ = fs::remove_file(&csv_path);

        // NDJSON 测试
        let nd_path = temp_file("ndjson");
        fs::write(
            &nd_path,
            "{\"id\":1,\"tag\":\"a\",\"score\":10}\n{\"id\":2,\"tag\":\"b\",\"score\":25}\n",
        )
        .unwrap();
        let nd_info = open_local_data_file(nd_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(nd_info.format, LocalDataFileFormat::Ndjson);
        assert_eq!(nd_info.row_count, 2);
        assert!(close_local_data_file(&nd_info.session_id));
        let _ = fs::remove_file(&nd_path);
    }

    #[tokio::test]
    async fn test_real_parquet_file_load_and_sql_aggregation() {
        let pq_path = temp_file("parquet");

        // 使用纯 Rust parquet crate 生成真实 Snappy 压缩的 Parquet 文件
        let schema = Arc::new(
            parse_message_type(
                "message sales {
                    REQUIRED INT64 id;
                    REQUIRED BINARY city (UTF8);
                    REQUIRED DOUBLE revenue;
                }",
            )
            .unwrap(),
        );
        let props = Arc::new(WriterProperties::builder().build());
        let file = File::create(&pq_path).unwrap();
        let mut writer = SerializedFileWriter::new(file, schema, props).unwrap();
        let mut rg_writer = writer.next_row_group().unwrap();

        if let Some(mut col) = rg_writer.next_column().unwrap() {
            if let ColumnWriter::Int64ColumnWriter(typed) = col.untyped() {
                typed.write_batch(&[1, 2, 3], None, None).unwrap();
            }
            col.close().unwrap();
        }
        if let Some(mut col) = rg_writer.next_column().unwrap() {
            if let ColumnWriter::ByteArrayColumnWriter(typed) = col.untyped() {
                let vals = [
                    ByteArray::from("Shanghai"),
                    ByteArray::from("Beijing"),
                    ByteArray::from("Shanghai"),
                ];
                typed.write_batch(&vals, None, None).unwrap();
            }
            col.close().unwrap();
        }
        if let Some(mut col) = rg_writer.next_column().unwrap() {
            if let ColumnWriter::DoubleColumnWriter(typed) = col.untyped() {
                typed
                    .write_batch(&[120.5, 80.0, 279.5], None, None)
                    .unwrap();
            }
            col.close().unwrap();
        }
        rg_writer.close().unwrap();
        writer.close().unwrap();

        // 通过 M3.3 引擎打开并执行 SQL 聚合
        let info = open_local_data_file(pq_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(info.format, LocalDataFileFormat::Parquet);
        assert_eq!(info.row_count, 3);
        assert_eq!(info.columns.len(), 3);

        let agg = query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "SELECT city, SUM(revenue) AS rev FROM data GROUP BY city ORDER BY rev DESC"
                .to_string(),
        })
        .await
        .unwrap();
        assert_eq!(agg.rows[0][0], serde_json::json!("Shanghai"));
        assert_eq!(agg.rows[0][1], serde_json::json!(400.0));

        assert!(close_local_data_file(&info.session_id));
        let _ = fs::remove_file(&pq_path);
    }

    #[tokio::test]
    async fn test_readonly_sqlite_file_open() {
        let db_path = temp_file("sqlite");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE logs (id INTEGER PRIMARY KEY, msg TEXT);
                 INSERT INTO logs VALUES (1, 'hello'), (2, 'world');",
            )
            .unwrap();
        }

        let info = open_local_data_file(db_path.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(info.format, LocalDataFileFormat::Sqlite);
        assert_eq!(info.table_name, "logs");
        assert_eq!(info.row_count, 2);
        assert_eq!(info.preview.rows.len(), 2);

        assert!(close_local_data_file(&info.session_id));
        let _ = fs::remove_file(&db_path);
    }

    #[tokio::test]
    async fn test_gbk_csv_and_utf16_json_local_loading() {
        // GBK CSV：id,name\n1,中文值\n（非法 UTF-8 回退 GB18030 流式解码）
        let csv_path = temp_file("gbk.csv");
        let mut gbk = b"id,name\n1,".to_vec();
        gbk.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4, 0xD6, 0xB5, b'\n']);
        fs::write(&csv_path, &gbk).unwrap();
        let info = open_local_data_file(csv_path.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(info.format, LocalDataFileFormat::Csv);
        assert_eq!(info.row_count, 1);
        let rows = query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "SELECT name FROM data".to_string(),
        })
        .await
        .unwrap();
        assert_eq!(rows.rows[0][0], serde_json::json!("中文值"));
        assert!(close_local_data_file(&info.session_id));
        let _ = fs::remove_file(&csv_path);

        // UTF-16LE BOM JSON 数组
        let json_path = temp_file("utf16.json");
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "[{\"id\":1,\"tag\":\"甲\"}]".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(&json_path, &bytes).unwrap();
        let jinfo = open_local_data_file(json_path.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(jinfo.format, LocalDataFileFormat::Json);
        assert_eq!(jinfo.row_count, 1);
        let jrows = query_local_data_file(LocalDataQueryInput {
            session_id: jinfo.session_id.clone(),
            sql: "SELECT tag FROM data".to_string(),
        })
        .await
        .unwrap();
        assert_eq!(jrows.rows[0][0], serde_json::json!("甲"));
        assert!(close_local_data_file(&jinfo.session_id));
        let _ = fs::remove_file(&json_path);
    }

    #[tokio::test]
    async fn test_json_streaming_sampling_and_dynamic_columns() {
        let json_path = temp_file("many.json");
        let mut content = String::from("[");
        for i in 1..=2005u32 {
            if i > 1 {
                content.push(',');
            }
            if i == 2005 {
                content.push_str(&format!("{{\"id\":{i},\"late\":\"tail-{i}\"}}"));
            } else {
                content.push_str(&format!("{{\"id\":{i},\"name\":\"n{i}\"}}"));
            }
        }
        content.push(']');
        fs::write(&json_path, content).unwrap();
        let info = open_local_data_file(json_path.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(info.format, LocalDataFileFormat::Json);
        assert_eq!(info.row_count, 2005);
        let cols: Vec<&str> = info.columns.iter().map(|c| c.name.as_str()).collect();
        assert!(
            cols.contains(&"name") && cols.contains(&"late"),
            "columns: {cols:?}"
        );
        let rows = query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "SELECT id, name, late FROM data WHERE late IS NOT NULL".to_string(),
        })
        .await
        .unwrap();
        assert_eq!(
            rows.rows,
            vec![vec![
                serde_json::json!(2005),
                serde_json::Value::Null,
                serde_json::json!("tail-2005"),
            ]]
        );
        let count = query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "SELECT COUNT(*) FROM data".to_string(),
        })
        .await
        .unwrap();
        assert_eq!(count.rows[0][0], serde_json::json!(2005));
        assert!(close_local_data_file(&info.session_id));
        let _ = fs::remove_file(&json_path);
    }

    #[tokio::test]
    async fn test_xlsx_local_file_query() {
        let xlsx_path = temp_file("xlsx");
        let cols = vec!["id".to_string(), "city".to_string(), "amount".to_string()];
        let rows = vec![
            vec![
                serde_json::json!(1),
                serde_json::json!("上海"),
                serde_json::json!(10.5),
            ],
            vec![
                serde_json::json!(2),
                serde_json::json!("北京"),
                serde_json::json!(20.0),
            ],
            vec![
                serde_json::json!(3),
                serde_json::json!("上海"),
                serde_json::json!(5.5),
            ],
        ];
        crate::excel_io::write_query_result_xlsx(&cols, &rows, &xlsx_path, "Orders").unwrap();
        let info = open_local_data_file(xlsx_path.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert_eq!(info.format, LocalDataFileFormat::Xlsx);
        assert_eq!(info.row_count, 3);
        let agg = query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "SELECT city, SUM(amount) AS total FROM data GROUP BY city ORDER BY total DESC"
                .to_string(),
        })
        .await
        .unwrap();
        assert_eq!(agg.rows[0][0], serde_json::json!("北京"));
        assert_eq!(agg.rows[0][1], serde_json::json!(20.0));
        assert_eq!(agg.rows[1][0], serde_json::json!("上海"));
        assert_eq!(agg.rows[1][1], serde_json::json!(16.0));
        assert!(close_local_data_file(&info.session_id));
        let _ = fs::remove_file(&xlsx_path);
    }

    #[tokio::test]
    async fn test_local_query_pragma_guard_blocks_writes() {
        let csv_path = temp_file("pragma.csv");
        fs::write(&csv_path, "id,val\n1,a\n").unwrap();
        let info = open_local_data_file(csv_path.to_string_lossy().into_owned())
            .await
            .unwrap();
        for sql in [
            "PRAGMA writable_schema=ON",
            "PRAGMA main.journal_mode=WAL",
            "PRAGMA temp_store=MEMORY",
            "PRAGMA \"writable_schema\"(1)",
            "  /* c */ -- x\nPRAGMA writable_schema = 1",
        ] {
            let err = query_local_data_file(LocalDataQueryInput {
                session_id: info.session_id.clone(),
                sql: sql.to_string(),
            })
            .await
            .unwrap_err();
            assert!(format!("{err}").contains("PRAGMA"), "sql={sql} err={err}");
        }
        let allowed = query_local_data_file(LocalDataQueryInput {
            session_id: info.session_id.clone(),
            sql: "PRAGMA table_info('data')".to_string(),
        })
        .await
        .unwrap();
        assert!(!allowed.rows.is_empty());
        assert!(close_local_data_file(&info.session_id));
        let _ = fs::remove_file(&csv_path);
    }
}
