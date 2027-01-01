//! 本地数据文件即拖即查引擎（CSV / TSV / JSON / NDJSON / XLSX / XLS / ODS / Parquet / SQLite，M3.3）。
//!
//! 设计特点：
//! - 轻量化零 C++ 重型引擎依赖：采用纯 Rust `parquet` 读取器 + 内存 `rusqlite` 临时表；
//! - 磁盘 `.sqlite` / `.db` 文件以 `SQLITE_OPEN_READ_ONLY` 只读打开，绝不破坏原文件；
//! - CSV / TSV / JSON / NDJSON / Parquet 流式载入内存临时表并自动创建 `data` 通用视图别名，
//!   支持完整 SQLite SQL（`WHERE` / `GROUP BY` / `HAVING` / 窗口函数 / `CTE` / `json_extract`）聚合分析。

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use oxihelm_types::{
    ConnectionKind, DbQueryResult, LocalDataFileFormat, LocalDataQueryInput, LocalDataSessionInfo,
    OxiError, OxiResult,
};
use rusqlite::Connection;

use crate::data_io_ext::encoding::decode_head_sample;
use crate::data_io_ext::local_files::sqlite_ref_to_json;

/// 内存临时表最大装载行数（兼顾分析能力与桌面内存安全）。
pub(crate) const MAX_IN_MEMORY_ROWS: usize = 200_000;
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

#[path = "local_file_query_loaders.rs"]
mod loaders;
use loaders::{
    load_delimited_into_memory, load_json_into_memory, load_parquet_into_memory,
    load_xlsx_into_memory, open_readonly_sqlite,
};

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
            crate::dialect::quote_ident(ConnectionKind::Sqlite, &table_name)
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

pub(crate) fn sanitize_table_name(file_name: &str) -> String {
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

#[cfg(test)]
#[path = "tests/local_file_query_tests.rs"]
mod tests;
