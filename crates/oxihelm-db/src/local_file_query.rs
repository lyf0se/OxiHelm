//! 本地数据文件即拖即查引擎（CSV / TSV / JSON / NDJSON / Parquet / SQLite，M3.3）。
//!
//! 设计特点：
//! - 轻量化零 C++ 重型引擎依赖：采用纯 Rust `parquet` 读取器 + 内存 `rusqlite` 临时表；
//! - 磁盘 `.sqlite` / `.db` 文件以 `SQLITE_OPEN_READ_ONLY` 只读打开，绝不破坏原文件；
//! - CSV / TSV / JSON / NDJSON / Parquet 流式载入内存临时表并自动创建 `data` 通用视图别名，
//!   支持完整 SQLite SQL（`WHERE` / `GROUP BY` / `HAVING` / 窗口函数 / `CTE` / `json_extract`）聚合分析。

use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use oxihelm_types::{
    DbQueryResult, LocalDataFileColumn, LocalDataFileFormat, LocalDataQueryInput,
    LocalDataSessionInfo, OxiError, OxiResult,
};
use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::record::Field as ParquetField;
use rusqlite::types::{Value as SqliteValue, ValueRef};
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde_json::Value as JsonValue;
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

/// 打开本地数据文件（CSV / TSV / JSON / NDJSON / Parquet / SQLite）并创建临时查询会话。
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

/// 限制本地临时查询引擎仅执行只读分析语句，避免意外修改只读 SQLite 文件或破坏临时表。
fn ensure_readonly_local_sql(sql: &str) -> OxiResult<()> {
    let mut s = sql.trim();
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest
                .find('\n')
                .map(|i| rest[i + 1..].trim_start())
                .unwrap_or("");
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest
                .find("*/")
                .map(|i| rest[i + 2..].trim_start())
                .unwrap_or("");
        } else {
            break;
        }
    }
    let first = s
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("")
        .to_uppercase();
    if matches!(
        first.as_str(),
        "SELECT" | "WITH" | "EXPLAIN" | "PRAGMA" | "VALUES"
    ) {
        return Ok(());
    }
    Err(OxiError::Validation(format!(
        "本地文件即查模式仅支持只读 SQL 查询与聚合分析（SELECT / WITH / EXPLAIN / PRAGMA），不支持 `{first}`"
    )))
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

fn sqlite_ref_to_json(v: ValueRef<'_>) -> JsonValue {
    match v {
        ValueRef::Null => JsonValue::Null,
        ValueRef::Integer(i) => JsonValue::from(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        ValueRef::Text(bytes) => JsonValue::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => JsonValue::String(format!("<BLOB {} bytes>", bytes.len())),
    }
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
        "tsv" => Ok(LocalDataFileFormat::Tsv),
        "ndjson" | "jsonl" => Ok(LocalDataFileFormat::Ndjson),
        "json" => {
            let trimmed = String::from_utf8_lossy(sample);
            let first = trimmed.trim_start_matches('\u{feff}').trim_start();
            if first.starts_with('[') {
                Ok(LocalDataFileFormat::Json)
            } else {
                Ok(LocalDataFileFormat::Ndjson)
            }
        }
        "csv" | "txt" => Ok(LocalDataFileFormat::Csv),
        other => Err(OxiError::Validation(format!(
            "暂不支持的文件扩展名 `.{other}`，支持 .csv / .tsv / .json / .jsonl / .ndjson / .parquet / .sqlite / .db"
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

fn deduplicate_column_names(raw: Vec<String>) -> Vec<String> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut out = Vec::with_capacity(raw.len());
    for (idx, name) in raw.into_iter().enumerate() {
        let base = {
            let t = name.trim();
            if t.is_empty() {
                format!("col_{}", idx + 1)
            } else {
                t.to_string()
            }
        };
        let key = base.to_lowercase();
        let count = seen.entry(key).or_insert(0);
        *count += 1;
        if *count == 1 {
            out.push(base);
        } else {
            out.push(format!("{base}_{}", *count));
        }
    }
    out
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
                vals.push(parquet_field_to_sqlite(field));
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

fn parquet_field_to_sqlite(field: &ParquetField) -> SqliteValue {
    match field {
        ParquetField::Null => SqliteValue::Null,
        ParquetField::Bool(b) => SqliteValue::Integer(if *b { 1 } else { 0 }),
        ParquetField::Byte(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::Short(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::Int(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::Long(v) => SqliteValue::Integer(*v),
        ParquetField::UByte(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::UShort(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::UInt(v) => SqliteValue::Integer(i64::from(*v)),
        ParquetField::ULong(v) => {
            if let Ok(i) = i64::try_from(*v) {
                SqliteValue::Integer(i)
            } else {
                SqliteValue::Text(v.to_string())
            }
        }
        ParquetField::Float(v) => SqliteValue::Real(f64::from(*v)),
        ParquetField::Double(v) => SqliteValue::Real(*v),
        ParquetField::Str(s) => SqliteValue::Text(s.clone()),
        ParquetField::Bytes(b) => match std::str::from_utf8(b.data()) {
            Ok(s) => SqliteValue::Text(s.to_string()),
            Err(_) => SqliteValue::Blob(b.data().to_vec()),
        },
        ParquetField::Decimal(d) => SqliteValue::Text(format!("{d:?}")),
        ParquetField::Date(days) => {
            let base = chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()
                + chrono::Duration::days(i64::from(*days));
            SqliteValue::Text(base.format("%Y-%m-%d").to_string())
        }
        ParquetField::TimestampMillis(ms) => {
            if let Some(dt) = chrono::DateTime::from_timestamp_millis(*ms) {
                SqliteValue::Text(dt.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
            } else {
                SqliteValue::Integer(*ms)
            }
        }
        ParquetField::TimestampMicros(us) => {
            if let Some(dt) = chrono::DateTime::from_timestamp_micros(*us) {
                SqliteValue::Text(dt.format("%Y-%m-%d %H:%M:%S%.6f").to_string())
            } else {
                SqliteValue::Integer(*us)
            }
        }
        other => SqliteValue::Text(other.to_string()),
    }
}

fn load_delimited_into_memory(
    path: &Path,
    file_name: &str,
    forced_delim: Option<char>,
) -> OxiResult<LoadedTableTuple> {
    let raw_text = fs::read_to_string(path)
        .map_err(|e| OxiError::Execution(format!("读取 CSV/TSV 文件失败（需 UTF-8 编码）: {e}")))?;
    let content = raw_text.trim_start_matches('\u{feff}');
    let delim = forced_delim.unwrap_or_else(|| detect_csv_delimiter(content));

    let mut records = parse_rfc4180_csv(content, delim, MAX_IN_MEMORY_ROWS + 2);
    if records.is_empty() {
        return Err(OxiError::Validation("CSV/TSV 文件内容为空".to_string()));
    }

    let header_row = records.remove(0);
    let col_names = deduplicate_column_names(header_row);
    let truncated = records.len() > MAX_IN_MEMORY_ROWS;
    if truncated {
        records.truncate(MAX_IN_MEMORY_ROWS);
    }

    // 采样前 200 行推断列类型
    let columns: Vec<LocalDataFileColumn> = col_names
        .iter()
        .enumerate()
        .map(|(col_idx, name)| {
            let sql_type = infer_text_column_sql_type(&records, col_idx);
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

    let insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;
    {
        let mut stmt = tx
            .prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?;
        for row in &records {
            let mut vals = Vec::with_capacity(columns.len());
            for (i, col) in columns.iter().enumerate() {
                let raw = row.get(i).map(String::as_str).unwrap_or("");
                vals.push(parse_text_cell_for_type(raw, &col.sql_type));
            }
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 CSV 临时行失败: {e}")))?;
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
        records.len() as u64,
        truncated,
    ))
}

fn load_json_into_memory(
    path: &Path,
    file_name: &str,
    ndjson: bool,
) -> OxiResult<LoadedTableTuple> {
    let mut objects: Vec<serde_json::Map<String, JsonValue>> = Vec::new();
    let mut truncated = false;

    if ndjson {
        let file = File::open(path)
            .map_err(|e| OxiError::Execution(format!("打开 NDJSON 文件失败: {e}")))?;
        let reader = BufReader::new(file);
        for (line_idx, line_res) in reader.lines().enumerate() {
            let line = line_res
                .map_err(|e| OxiError::Execution(format!("读取第 {} 行失败: {e}", line_idx + 1)))?;
            let clean = line.trim_start_matches('\u{feff}').trim();
            if clean.is_empty() {
                continue;
            }
            if objects.len() >= MAX_IN_MEMORY_ROWS {
                truncated = true;
                break;
            }
            let val: JsonValue = serde_json::from_str(clean).map_err(|e| {
                OxiError::Validation(format!("NDJSON 第 {} 行解析失败: {e}", line_idx + 1))
            })?;
            objects.push(json_val_to_row_map(val));
        }
    } else {
        let raw = fs::read_to_string(path)
            .map_err(|e| OxiError::Execution(format!("读取 JSON 文件失败: {e}")))?;
        let parsed: JsonValue = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| OxiError::Validation(format!("JSON 解析失败: {e}")))?;
        match parsed {
            JsonValue::Array(arr) => {
                if arr.len() > MAX_IN_MEMORY_ROWS {
                    truncated = true;
                }
                for item in arr.into_iter().take(MAX_IN_MEMORY_ROWS) {
                    objects.push(json_val_to_row_map(item));
                }
            }
            other => {
                objects.push(json_val_to_row_map(other));
            }
        }
    }

    if objects.is_empty() {
        return Err(OxiError::Validation(
            "JSON 文件中未包含任何数据记录".to_string(),
        ));
    }

    // 收集所有出现过的字段名（保持稳定字典序，id/_id 置顶）
    let mut keys_set = BTreeSet::new();
    for obj in objects.iter().take(500) {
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

    let columns: Vec<LocalDataFileColumn> = raw_keys
        .iter()
        .zip(col_names.iter())
        .map(|(orig_key, col_name)| {
            let sql_type = infer_json_column_sql_type(&objects, orig_key);
            LocalDataFileColumn {
                name: col_name.clone(),
                sql_type: sql_type.to_string(),
            }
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
        for obj in &objects {
            let mut vals = Vec::with_capacity(raw_keys.len());
            for key in &raw_keys {
                vals.push(json_cell_to_sqlite(obj.get(key)));
            }
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 JSON 临时行失败: {e}")))?;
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
        objects.len() as u64,
        truncated,
    ))
}

fn json_val_to_row_map(val: JsonValue) -> serde_json::Map<String, JsonValue> {
    match val {
        JsonValue::Object(map) => map,
        other => {
            let mut map = serde_json::Map::new();
            map.insert("value".to_string(), other);
            map
        }
    }
}

fn json_cell_to_sqlite(val: Option<&JsonValue>) -> SqliteValue {
    match val {
        None | Some(JsonValue::Null) => SqliteValue::Null,
        Some(JsonValue::Bool(b)) => SqliteValue::Integer(if *b { 1 } else { 0 }),
        Some(JsonValue::Number(n)) => {
            if let Some(i) = n.as_i64() {
                SqliteValue::Integer(i)
            } else if let Some(f) = n.as_f64() {
                SqliteValue::Real(f)
            } else {
                SqliteValue::Text(n.to_string())
            }
        }
        Some(JsonValue::String(s)) => SqliteValue::Text(s.clone()),
        Some(other) => SqliteValue::Text(other.to_string()),
    }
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

fn detect_csv_delimiter(content: &str) -> char {
    let first_line = content.lines().next().unwrap_or("");
    let candidates = [',', '\t', ';', '|'];
    candidates
        .into_iter()
        .max_by_key(|&d| first_line.matches(d).count())
        .filter(|&d| first_line.contains(d))
        .unwrap_or(',')
}

fn parse_rfc4180_csv(content: &str, delim: char, max_records: usize) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut cur_row = Vec::new();
    let mut cur_field = String::new();
    let mut in_quotes = false;
    let mut chars = content.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cur_field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                cur_field.push(c);
            }
            continue;
        }

        if c == '"' && cur_field.is_empty() {
            in_quotes = true;
        } else if c == delim {
            cur_row.push(std::mem::take(&mut cur_field));
        } else if c == '\r' || c == '\n' {
            if c == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            cur_row.push(std::mem::take(&mut cur_field));
            if !(cur_row.len() == 1 && cur_row[0].is_empty()) {
                rows.push(std::mem::take(&mut cur_row));
                if rows.len() >= max_records {
                    return rows;
                }
            } else {
                cur_row.clear();
            }
        } else {
            cur_field.push(c);
        }
    }

    if !cur_field.is_empty() || !cur_row.is_empty() {
        cur_row.push(cur_field);
        if !(cur_row.len() == 1 && cur_row[0].is_empty()) {
            rows.push(cur_row);
        }
    }
    rows
}

fn infer_text_column_sql_type(rows: &[Vec<String>], col_idx: usize) -> &'static str {
    let mut seen_non_empty = false;
    let mut all_int = true;
    let mut all_real = true;

    for row in rows.iter().take(200) {
        let cell = row.get(col_idx).map(String::as_str).unwrap_or("").trim();
        if cell.is_empty() {
            continue;
        }
        seen_non_empty = true;
        if cell.parse::<i64>().is_err() {
            all_int = false;
        }
        if cell.parse::<f64>().is_err() {
            all_real = false;
            break;
        }
    }

    if !seen_non_empty {
        "TEXT"
    } else if all_int {
        "INTEGER"
    } else if all_real {
        "REAL"
    } else {
        "TEXT"
    }
}

fn infer_json_column_sql_type(
    objects: &[serde_json::Map<String, JsonValue>],
    key: &str,
) -> &'static str {
    let mut seen = false;
    let mut all_int = true;
    let all_real = true;

    for obj in objects.iter().take(200) {
        match obj.get(key) {
            None | Some(JsonValue::Null) => {}
            Some(JsonValue::Bool(_)) => {
                seen = true;
            }
            Some(JsonValue::Number(n)) => {
                seen = true;
                if n.as_i64().is_none() {
                    all_int = false;
                }
            }
            _ => {
                return "TEXT";
            }
        }
    }

    if !seen {
        "TEXT"
    } else if all_int {
        "INTEGER"
    } else if all_real {
        "REAL"
    } else {
        "TEXT"
    }
}

fn parse_text_cell_for_type(raw: &str, sql_type: &str) -> SqliteValue {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return SqliteValue::Null;
    }
    match sql_type {
        "INTEGER" => trimmed
            .parse::<i64>()
            .map(SqliteValue::Integer)
            .unwrap_or_else(|_| SqliteValue::Text(raw.to_string())),
        "REAL" => trimmed
            .parse::<f64>()
            .map(SqliteValue::Real)
            .unwrap_or_else(|_| SqliteValue::Text(raw.to_string())),
        _ => SqliteValue::Text(raw.to_string()),
    }
}

// ===========================================================================
// 五、单元测试（含真实 CSV / JSON / Parquet / SQLite 端到端测试）
// ===========================================================================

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
}
