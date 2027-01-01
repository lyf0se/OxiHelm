//! CSV / JSON / NDJSON 向导式数据预览与分批事务导入引擎（M2.3）。
//!
//! 设计特点：
//! - 纯 Rust 零重依赖：内置符合 RFC 4180 的流式 CSV 解析器（支持引号内嵌换行、双引号转义、
//!   BOM 剥离、分隔符自动探测）以及 JSON 数组 / NDJSON 逐行对象解析器；
//! - 按目标表字段类型与方言安全构造 `INSERT` 语句，支持 `Abort` / `Skip` / `Replace` 冲突策略；
//! - 按批次（默认 200 行）经 `execute_sql_batch_tx` 事务写入；开启 `continue_on_error` 时批次失败后
//!   在单事务内逐行 `SAVEPOINT` 隔离坏行（不支持会话事务的引擎回退逐行事务）；全程支持进度与取消；
//! - 文本读取统一接入编码识别（UTF-8/UTF-16/GB18030），Excel 支持多工作表选择。

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbColumnMeta, DbDataFileFormat, DbDataImportConflictMode,
    DbImportDataInput, DbImportDataResult, DbSqlIoProgress, OxiError, OxiResult,
};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::data_io_ext::import_tx::{
    execute_rows_with_savepoints, supports_savepoint_batch, SavepointRowOutcome,
};
use crate::dialect::{quote_ident, quote_table};

#[path = "data_import_preview.rs"]
mod preview;
use crate::{execute_sql_batch_tx, fetch_table_structure};
pub use preview::preview_data_file;

const DEFAULT_BATCH_SIZE: usize = 200;
const MAX_BATCH_SIZE: usize = 500;
const MAX_RECORDED_ERRORS: usize = 50;

// ===========================================================================
// 公共入口：本地文件预览 & 分批事务导入
// ===========================================================================

/// 将本地 CSV / JSON / NDJSON 文件按列映射分批事务导入目标数据表。
pub async fn import_data_file<F>(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &DbImportDataInput,
    task_id: &str,
    cancel_flag: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<DbImportDataResult>
where
    F: FnMut(DbSqlIoProgress),
{
    let path_str = input.file_path.trim();
    if path_str.is_empty() {
        return Err(OxiError::Validation(
            "待导入的数据文件路径不能为空".to_string(),
        ));
    }
    let path = Path::new(path_str);
    if !path.is_file() {
        return Err(OxiError::Validation(format!(
            "数据文件不存在：{}",
            path.display()
        )));
    }
    let table_name = input.table.trim();
    if table_name.is_empty() {
        return Err(OxiError::Validation("目标表名不能为空".to_string()));
    }

    // 过滤有效列映射（跳过目标列为空的项）
    let active_mappings: Vec<_> = input
        .mappings
        .iter()
        .filter(|m| !m.source_column.trim().is_empty() && !m.target_column.trim().is_empty())
        .cloned()
        .collect();
    if active_mappings.is_empty() {
        return Err(OxiError::Validation(
            "请至少映射一列源字段到目标表字段".to_string(),
        ));
    }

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

    let structure = fetch_table_structure(conn_info, secret, db_opt, table_name).await?;
    let target_meta_map: HashMap<String, DbColumnMeta> = structure
        .columns
        .iter()
        .map(|c| (c.name.clone(), c.clone()))
        .collect();
    let pk_columns: Vec<String> = structure
        .columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| c.name.clone())
        .collect();

    if conn_info.kind == ConnectionKind::Postgres
        && input.conflict_mode == DbDataImportConflictMode::Replace
        && pk_columns.is_empty()
    {
        return Err(OxiError::Validation(
            "PostgreSQL「冲突覆盖」策略要求目标表具备主键列，当前表未检测到主键，请改用「忽略冲突」或「遇错中止」".to_string(),
        ));
    }

    let file_size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let (_enc, sample_head) = read_head_bytes(path, 64 * 1024)?;
    let format = input
        .format
        .unwrap_or_else(|| detect_format(path, &sample_head));
    let delimiter_char = resolve_delimiter(input.delimiter.as_deref(), &sample_head);
    let has_header = input.has_header.unwrap_or(true);
    let batch_size = input
        .batch_size
        .unwrap_or(DEFAULT_BATCH_SIZE)
        .clamp(1, MAX_BATCH_SIZE);

    let start = Instant::now();
    let mut reader = DataRecordReader::open(
        path,
        format,
        delimiter_char,
        has_header,
        input.sheet.as_deref(),
    )?;

    let target_cols: Vec<String> = active_mappings
        .iter()
        .map(|m| m.target_column.trim().to_string())
        .collect();
    let target_metas: Vec<Option<&DbColumnMeta>> = target_cols
        .iter()
        .map(|col| target_meta_map.get(col))
        .collect();

    let mut batch_rows: Vec<(u64, Vec<JsonValue>)> = Vec::with_capacity(batch_size);
    let mut imported_rows = 0u64;
    let mut skipped_rows = 0u64;
    let mut failed_rows = 0u64;
    let mut batches_executed = 0usize;
    let mut errors: Vec<String> = Vec::new();
    let mut processed_rows = 0u64;
    let mut last_report = Instant::now();

    on_progress(DbSqlIoProgress {
        task_id: task_id.to_string(),
        phase: "data_import".to_string(),
        current: 0,
        total: file_size_bytes.max(1),
        current_item: table_name.to_string(),
        message: format!("开始向表 {table_name} 导入数据..."),
    });

    while let Some(rec) = reader.next_record()? {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(OxiError::Execution(format!(
                "已取消数据导入（已成功导入 {imported_rows} 行）"
            )));
        }

        processed_rows += 1;
        let row_values: Vec<JsonValue> = active_mappings
            .iter()
            .map(|m| {
                let raw = rec
                    .get(m.source_column.trim())
                    .cloned()
                    .unwrap_or(JsonValue::Null);
                if m.empty_as_null {
                    if let JsonValue::String(ref s) = raw {
                        if s.is_empty() {
                            return JsonValue::Null;
                        }
                    }
                }
                raw
            })
            .collect();
        batch_rows.push((processed_rows, row_values));

        if batch_rows.len() >= batch_size {
            flush_batch(
                conn_info,
                secret,
                db_opt,
                table_name,
                &target_cols,
                &target_metas,
                &pk_columns,
                input.conflict_mode,
                input.continue_on_error,
                &cancel_flag,
                &batch_rows,
                &mut imported_rows,
                &mut skipped_rows,
                &mut failed_rows,
                &mut batches_executed,
                &mut errors,
            )
            .await?;
            batch_rows.clear();

            if last_report.elapsed().as_millis() >= 120 {
                let cur_bytes = reader.bytes_read().min(file_size_bytes);
                on_progress(DbSqlIoProgress {
                    task_id: task_id.to_string(),
                    phase: "data_import".to_string(),
                    current: cur_bytes,
                    total: file_size_bytes.max(1),
                    current_item: table_name.to_string(),
                    message: format!(
                        "已处理 {processed_rows} 行（导入 {imported_rows}，跳过 {skipped_rows}，失败 {failed_rows}）..."
                    ),
                });
                last_report = Instant::now();
            }
        }
    }

    if !batch_rows.is_empty() {
        flush_batch(
            conn_info,
            secret,
            db_opt,
            table_name,
            &target_cols,
            &target_metas,
            &pk_columns,
            input.conflict_mode,
            input.continue_on_error,
            &cancel_flag,
            &batch_rows,
            &mut imported_rows,
            &mut skipped_rows,
            &mut failed_rows,
            &mut batches_executed,
            &mut errors,
        )
        .await?;
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message = if failed_rows > 0 {
        format!(
            "导入完成：成功 {imported_rows} 行，跳过 {skipped_rows} 行，失败 {failed_rows} 行（{elapsed_ms} ms）"
        )
    } else if skipped_rows > 0 {
        format!("导入完成：成功 {imported_rows} 行，忽略冲突 {skipped_rows} 行（{elapsed_ms} ms）")
    } else {
        format!("导入成功：共写入 {imported_rows} 行到 {table_name}（{elapsed_ms} ms）")
    };

    on_progress(DbSqlIoProgress {
        task_id: task_id.to_string(),
        phase: "data_import".to_string(),
        current: file_size_bytes.max(1),
        total: file_size_bytes.max(1),
        current_item: table_name.to_string(),
        message: message.clone(),
    });

    Ok(DbImportDataResult {
        imported_rows,
        skipped_rows,
        failed_rows,
        batches_executed,
        elapsed_ms,
        errors,
        message,
    })
}

// ===========================================================================
// 批次 SQL 构造与事务写入
// ===========================================================================

#[allow(clippy::too_many_arguments)]
async fn flush_batch(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    db_opt: Option<&str>,
    table_name: &str,
    target_cols: &[String],
    target_metas: &[Option<&DbColumnMeta>],
    pk_columns: &[String],
    conflict_mode: DbDataImportConflictMode,
    continue_on_error: bool,
    cancel_flag: &Arc<AtomicBool>,
    batch_rows: &[(u64, Vec<JsonValue>)],
    imported_rows: &mut u64,
    skipped_rows: &mut u64,
    failed_rows: &mut u64,
    batches_executed: &mut usize,
    errors: &mut Vec<String>,
) -> OxiResult<()> {
    let stmt = build_batch_insert_sql(
        conn_info.kind,
        db_opt,
        table_name,
        target_cols,
        target_metas,
        pk_columns,
        conflict_mode,
        batch_rows,
    );

    match execute_sql_batch_tx(conn_info, secret, db_opt, &[stmt]).await {
        Ok(res) => {
            *batches_executed += 1;
            let row_cnt = batch_rows.len() as u64;
            let affected = res.total_affected_rows;
            if conflict_mode == DbDataImportConflictMode::Skip {
                let inserted = affected.min(row_cnt);
                *imported_rows += inserted;
                *skipped_rows += row_cnt.saturating_sub(inserted);
            } else {
                // MySQL REPLACE INTO 删除+插入可能报 2 倍 affected_rows，按批次行数统计更符合用户直觉
                *imported_rows += row_cnt;
            }
            Ok(())
        }
        Err(batch_err) => {
            if !continue_on_error {
                let first_line = batch_rows.first().map(|(ln, _)| *ln).unwrap_or(1);
                let last_line = batch_rows.last().map(|(ln, _)| *ln).unwrap_or(first_line);
                return Err(OxiError::Execution(format!(
                    "第 {first_line}–{last_line} 行写入失败：{batch_err}"
                )));
            }

            // 开启遇错继续：支持会话事务的引擎走批内 SAVEPOINT（单事务 + 每行保存点），
            // 其余引擎回退逐行事务写入；两者都只隔离坏行并保留有效行。
            if supports_savepoint_batch(conn_info.kind) {
                let row_sqls: Vec<(u64, String)> = batch_rows
                    .iter()
                    .map(|item| {
                        (
                            item.0,
                            build_batch_insert_sql(
                                conn_info.kind,
                                db_opt,
                                table_name,
                                target_cols,
                                target_metas,
                                pk_columns,
                                conflict_mode,
                                std::slice::from_ref(item),
                            ),
                        )
                    })
                    .collect();
                let outcomes =
                    execute_rows_with_savepoints(conn_info, secret, db_opt, &row_sqls, cancel_flag)
                        .await?;
                for ((line_no, _), outcome) in row_sqls.iter().zip(outcomes) {
                    match outcome {
                        SavepointRowOutcome::Ok(affected) => {
                            *batches_executed += 1;
                            if conflict_mode == DbDataImportConflictMode::Skip && affected == 0 {
                                *skipped_rows += 1;
                            } else {
                                *imported_rows += 1;
                            }
                        }
                        SavepointRowOutcome::Failed(row_err) => {
                            *failed_rows += 1;
                            if errors.len() < MAX_RECORDED_ERRORS {
                                errors.push(format!("第 {line_no} 行：{row_err}"));
                            }
                        }
                    }
                }
                return Ok(());
            }
            // 其余引擎回退：逐行独立事务写入，精准定位坏行同时保留有效行
            for item in batch_rows {
                if cancel_flag.load(Ordering::SeqCst) {
                    return Err(OxiError::Execution(format!(
                        "已取消数据导入（已成功导入 {} 行）",
                        *imported_rows
                    )));
                }
                let single_sql = build_batch_insert_sql(
                    conn_info.kind,
                    db_opt,
                    table_name,
                    target_cols,
                    target_metas,
                    pk_columns,
                    conflict_mode,
                    std::slice::from_ref(item),
                );
                match execute_sql_batch_tx(conn_info, secret, db_opt, &[single_sql]).await {
                    Ok(res) => {
                        *batches_executed += 1;
                        if conflict_mode == DbDataImportConflictMode::Skip
                            && res.total_affected_rows == 0
                        {
                            *skipped_rows += 1;
                        } else {
                            *imported_rows += 1;
                        }
                    }
                    Err(row_err) => {
                        *failed_rows += 1;
                        if errors.len() < MAX_RECORDED_ERRORS {
                            errors.push(format!("第 {} 行：{row_err}", item.0));
                        }
                    }
                }
            }
            Ok(())
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn build_batch_insert_sql(
    kind: ConnectionKind,
    db_opt: Option<&str>,
    table_name: &str,
    target_cols: &[String],
    target_metas: &[Option<&DbColumnMeta>],
    pk_columns: &[String],
    conflict_mode: DbDataImportConflictMode,
    rows: &[(u64, Vec<JsonValue>)],
) -> String {
    let q_table = quote_table(kind, db_opt, table_name);
    let cols_sql = target_cols
        .iter()
        .map(|c| quote_ident(kind, c))
        .collect::<Vec<_>>()
        .join(", ");

    let verb = match (kind, conflict_mode) {
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, DbDataImportConflictMode::Skip) => {
            "INSERT IGNORE INTO"
        }
        (ConnectionKind::Mysql | ConnectionKind::Mariadb, DbDataImportConflictMode::Replace) => {
            "REPLACE INTO"
        }
        (ConnectionKind::Sqlite, DbDataImportConflictMode::Skip) => "INSERT OR IGNORE INTO",
        (ConnectionKind::Sqlite, DbDataImportConflictMode::Replace) => "INSERT OR REPLACE INTO",
        _ => "INSERT INTO",
    };

    let values_sql = rows
        .iter()
        .map(|(_, vals)| {
            let formatted = vals
                .iter()
                .enumerate()
                .map(|(idx, v)| {
                    let meta = target_metas.get(idx).copied().flatten();
                    format_cell_literal(kind, v, meta)
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!("({formatted})")
        })
        .collect::<Vec<_>>()
        .join(", ");

    let suffix = if kind == ConnectionKind::Postgres {
        match conflict_mode {
            DbDataImportConflictMode::Abort => String::new(),
            DbDataImportConflictMode::Skip => " ON CONFLICT DO NOTHING".to_string(),
            DbDataImportConflictMode::Replace => {
                let pk_sql = pk_columns
                    .iter()
                    .map(|c| quote_ident(kind, c))
                    .collect::<Vec<_>>()
                    .join(", ");
                let update_cols: Vec<String> = target_cols
                    .iter()
                    .filter(|c| !pk_columns.iter().any(|pk| pk == *c))
                    .map(|c| {
                        let q = quote_ident(kind, c);
                        format!("{q} = EXCLUDED.{q}")
                    })
                    .collect();
                if update_cols.is_empty() {
                    format!(" ON CONFLICT ({pk_sql}) DO NOTHING")
                } else {
                    format!(
                        " ON CONFLICT ({pk_sql}) DO UPDATE SET {}",
                        update_cols.join(", ")
                    )
                }
            }
        }
    } else {
        String::new()
    };

    format!("{verb} {q_table} ({cols_sql}) VALUES {values_sql}{suffix};")
}

/// 按目标字段类型与数据库方言将 JSON 单元格值格式化为安全 SQL 字面量。
///
/// 复用 `data_io_ext::value_literal` 共享实现（与 `transfer_runner` 同一套方言转义/布尔/数值规则）；
/// 向导导入把单元格视为用户真实数据，不启用驱动占位文本拒绝策略。
fn format_cell_literal(
    kind: ConnectionKind,
    val: &JsonValue,
    col_meta: Option<&DbColumnMeta>,
) -> String {
    crate::data_io_ext::value_literal::format_value_literal_allow_placeholder(kind, val, col_meta)
}

// ===========================================================================
// 预览实现与类型推断
// ===========================================================================

pub(crate) fn read_head_bytes(path: &Path, limit: usize) -> OxiResult<(String, Vec<u8>)> {
    let mut file =
        File::open(path).map_err(|e| OxiError::Execution(format!("打开数据文件失败: {e}")))?;
    let mut buf = vec![0u8; limit];
    let n = file
        .read(&mut buf)
        .map_err(|e| OxiError::Execution(format!("读取数据文件失败: {e}")))?;
    buf.truncate(n);
    let truncated = n == limit;
    let enc = crate::data_io_ext::encoding::detect_encoding(&buf, truncated);
    Ok((enc.label().to_string(), buf))
}

pub(crate) fn detect_format(path: &Path, sample_head: &[u8]) -> DbDataFileFormat {
    if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
        match ext.to_ascii_lowercase().as_str() {
            "xlsx" | "xlsm" | "xlsb" => return DbDataFileFormat::Xlsx,
            "xls" => return DbDataFileFormat::Xls,
            "ods" => return DbDataFileFormat::Ods,
            "csv" | "tsv" => return DbDataFileFormat::Csv,
            "jsonl" | "ndjson" => return DbDataFileFormat::Ndjson,
            "json" => {
                // 某些 .json 文件实际为 NDJSON，按首非空白字符兜底判断（按探测编码解码样本）
                let text = crate::data_io_ext::encoding::decode_head_sample(sample_head);
                let trimmed = text.trim_start_matches('\u{feff}').trim_start();
                if trimmed.starts_with('{') {
                    return DbDataFileFormat::Ndjson;
                }
                return DbDataFileFormat::Json;
            }
            _ => {}
        }
    }
    let text = crate::data_io_ext::encoding::decode_head_sample(sample_head);
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if trimmed.starts_with('[') {
        DbDataFileFormat::Json
    } else if trimmed.starts_with('{') {
        DbDataFileFormat::Ndjson
    } else {
        DbDataFileFormat::Csv
    }
}
pub(crate) fn resolve_delimiter(explicit: Option<&str>, sample_head: &[u8]) -> char {
    if let Some(raw) = explicit {
        if raw == "\\t" || raw == "\t" {
            return '\t';
        }
        if let Some(ch) = raw.chars().next() {
            return ch;
        }
    }
    let text = crate::data_io_ext::encoding::decode_head_sample(sample_head);
    let first_line = text
        .trim_start_matches('\u{feff}')
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("");
    let candidates = [',', '\t', ';', '|'];
    let mut best = ',';
    let mut best_count = 0usize;
    for cand in candidates {
        let count = count_unquoted_occurrences(first_line, cand);
        if count > best_count {
            best_count = count;
            best = cand;
        }
    }
    best
}
pub(crate) fn count_unquoted_occurrences(line: &str, target: char) -> usize {
    let mut in_quotes = false;
    let mut count = 0usize;
    for ch in line.chars() {
        if ch == '"' {
            in_quotes = !in_quotes;
        } else if !in_quotes && ch == target {
            count += 1;
        }
    }
    count
}
pub(crate) fn deduplicate_headers(raw: &[String]) -> Vec<String> {
    let mut used: HashMap<String, usize> = HashMap::new();
    let mut out = Vec::with_capacity(raw.len());
    for (idx, h) in raw.iter().enumerate() {
        let base = {
            let t = h.trim();
            if t.is_empty() {
                format!("col_{}", idx + 1)
            } else {
                t.to_string()
            }
        };
        let count = used.entry(base.clone()).or_insert(0);
        *count += 1;
        if *count == 1 {
            out.push(base);
        } else {
            out.push(format!("{base}_{}", *count));
        }
    }
    out
}
// ===========================================================================
// 统一流式记录读取器（CSV / JSON 数组 / NDJSON）
// ===========================================================================
enum DataRecordReader {
    Csv {
        reader: CsvStreamReader,
        headers: Vec<String>,
        pending_first: Option<Vec<String>>,
    },
    JsonArray {
        items: std::vec::IntoIter<JsonMap<String, JsonValue>>,
        total_items: usize,
        read_items: usize,
        file_size: u64,
    },
    Ndjson {
        reader: crate::data_io_ext::encoding::EncodedLines,
        line_no: usize,
    },
}
impl DataRecordReader {
    fn open(
        path: &Path,
        format: DbDataFileFormat,
        delimiter: char,
        has_header: bool,
        sheet: Option<&str>,
    ) -> OxiResult<Self> {
        match format {
            DbDataFileFormat::Xlsx | DbDataFileFormat::Xls | DbDataFileFormat::Ods => {
                let items = crate::excel_io::load_excel_records(path, has_header, sheet)?;
                let total_items = items.len();
                let file_size = fs::metadata(path).map(|m| m.len()).unwrap_or(1);
                Ok(Self::JsonArray {
                    items: items.into_iter(),
                    total_items,
                    read_items: 0,
                    file_size,
                })
            }
            DbDataFileFormat::Csv => {
                let mut reader = CsvStreamReader::open(path, delimiter)?;
                let Some(first) = reader.next_row()? else {
                    return Ok(Self::Csv {
                        reader,
                        headers: Vec::new(),
                        pending_first: None,
                    });
                };
                if has_header {
                    let headers = deduplicate_headers(&first);
                    Ok(Self::Csv {
                        reader,
                        headers,
                        pending_first: None,
                    })
                } else {
                    let headers = (1..=first.len()).map(|i| format!("col_{i}")).collect();
                    Ok(Self::Csv {
                        reader,
                        headers,
                        pending_first: Some(first),
                    })
                }
            }
            DbDataFileFormat::Json => {
                let file_size = fs::metadata(path).map(|m| m.len()).unwrap_or(1);
                let items = load_json_array_objects(path)?;
                let total_items = items.len();
                Ok(Self::JsonArray {
                    items: items.into_iter(),
                    total_items,
                    read_items: 0,
                    file_size,
                })
            }
            DbDataFileFormat::Ndjson => {
                let (reader, _encoding) =
                    crate::data_io_ext::encoding::EncodedLines::open_path(path)?;
                Ok(Self::Ndjson { reader, line_no: 0 })
            }
        }
    }
    fn bytes_read(&self) -> u64 {
        match self {
            Self::Csv { reader, .. } => reader.bytes_read(),
            Self::JsonArray {
                total_items,
                read_items,
                file_size,
                ..
            } => {
                if *total_items == 0 {
                    *file_size
                } else {
                    ((*read_items as f64 / *total_items as f64) * (*file_size as f64)).round()
                        as u64
                }
            }
            Self::Ndjson { reader, .. } => reader.bytes_read(),
        }
    }
    fn next_record(&mut self) -> OxiResult<Option<JsonMap<String, JsonValue>>> {
        match self {
            Self::Csv {
                reader,
                headers,
                pending_first,
            } => {
                let row = if let Some(first) = pending_first.take() {
                    Some(first)
                } else {
                    reader.next_row()?
                };
                let Some(fields) = row else {
                    return Ok(None);
                };
                if fields.len() > headers.len() {
                    for i in (headers.len() + 1)..=fields.len() {
                        headers.push(format!("col_{i}"));
                    }
                }
                let mut map = JsonMap::with_capacity(headers.len());
                for (idx, h) in headers.iter().enumerate() {
                    let val = fields
                        .get(idx)
                        .map(|s| JsonValue::String(s.clone()))
                        .unwrap_or(JsonValue::Null);
                    map.insert(h.clone(), val);
                }
                Ok(Some(map))
            }
            Self::JsonArray {
                items, read_items, ..
            } => {
                let next = items.next();
                if next.is_some() {
                    *read_items += 1;
                }
                Ok(next)
            }
            Self::Ndjson { reader, line_no } => loop {
                let Some(line) = reader.next_line()? else {
                    return Ok(None);
                };
                *line_no += 1;
                let trimmed = line.trim_start_matches('\u{feff}').trim();
                if trimmed.is_empty() {
                    continue;
                }
                let val: JsonValue = serde_json::from_str(trimmed).map_err(|e| {
                    OxiError::Validation(format!("NDJSON 第 {} 行解析失败: {e}", *line_no))
                })?;
                let obj = val.as_object().cloned().ok_or_else(|| {
                    OxiError::Validation(format!("NDJSON 第 {} 行不是 JSON 对象", *line_no))
                })?;
                return Ok(Some(obj));
            },
        }
    }
}
pub(crate) fn load_json_array_objects(path: &Path) -> OxiResult<Vec<JsonMap<String, JsonValue>>> {
    let bytes =
        fs::read(path).map_err(|e| OxiError::Execution(format!("读取 JSON 文件失败: {e}")))?;
    let (raw, _encoding) = crate::data_io_ext::encoding::decode_text_bytes(&bytes);
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let val: JsonValue = serde_json::from_str(trimmed)
        .map_err(|e| OxiError::Validation(format!("JSON 解析失败: {e}")))?;
    let arr = match val {
        JsonValue::Array(a) => a,
        JsonValue::Object(o) => vec![JsonValue::Object(o)],
        _ => {
            return Err(OxiError::Validation(
                "JSON 文件顶层必须是对象数组（[{...}]）或单个对象".to_string(),
            ));
        }
    };
    let mut out = Vec::with_capacity(arr.len());
    for (idx, item) in arr.into_iter().enumerate() {
        match item {
            JsonValue::Object(o) => out.push(o),
            _ => {
                return Err(OxiError::Validation(format!(
                    "JSON 数组第 {} 项不是对象（不支持导入标量数组）",
                    idx + 1
                )));
            }
        }
    }
    Ok(out)
}
// ===========================================================================
// RFC 4180 流式 CSV 解析器（支持引号内换行与 "" 转义）
// ===========================================================================

struct CsvStreamReader {
    reader: crate::data_io_ext::encoding::EncodedLines,
    delimiter: char,
    eof: bool,
}

impl CsvStreamReader {
    fn open(path: &Path, delimiter: char) -> OxiResult<Self> {
        let (reader, _encoding) = crate::data_io_ext::encoding::EncodedLines::open_path(path)?;
        Ok(Self {
            reader,
            delimiter,
            eof: false,
        })
    }

    fn bytes_read(&self) -> u64 {
        self.reader.bytes_read()
    }

    /// 流式读取下一条完整 CSV 记录（自动拼接引号内嵌换行，跳过完全空行）。
    fn next_row(&mut self) -> OxiResult<Option<Vec<String>>> {
        if self.eof {
            return Ok(None);
        }

        let mut fields: Vec<String> = Vec::new();
        let mut cur_field = String::new();
        let mut in_quotes = false;
        let mut saw_any_char = false;

        loop {
            let Some(line) = self.reader.next_line()? else {
                self.eof = true;
                if saw_any_char {
                    fields.push(cur_field);
                    return Ok(Some(fields));
                }
                return Ok(None);
            };
            let line = line.as_str();

            // 去掉行尾换行符（若在引号内部则稍后补回 `\n`）
            let had_lf = line.ends_with('\n');
            let content = line
                .strip_suffix('\n')
                .unwrap_or(line)
                .strip_suffix('\r')
                .unwrap_or_else(|| line.strip_suffix('\n').unwrap_or(line));

            // 跳过完全空白的顶层空行
            if !in_quotes && !saw_any_char && content.is_empty() {
                continue;
            }

            let mut chars = content.chars().peekable();
            while let Some(ch) = chars.next() {
                saw_any_char = true;
                if in_quotes {
                    if ch == '"' {
                        if chars.peek() == Some(&'"') {
                            chars.next();
                            cur_field.push('"');
                        } else {
                            in_quotes = false;
                        }
                    } else {
                        cur_field.push(ch);
                    }
                } else if ch == '"' && cur_field.is_empty() {
                    in_quotes = true;
                } else if ch == self.delimiter {
                    fields.push(std::mem::take(&mut cur_field));
                } else {
                    cur_field.push(ch);
                }
            }

            if in_quotes {
                if had_lf {
                    cur_field.push('\n');
                }
                continue;
            }

            if saw_any_char {
                fields.push(cur_field);
                return Ok(Some(fields));
            }
        }
    }
}

// ===========================================================================
// 单元测试与真实 SQLite 导入端到端验证
// ===========================================================================

#[cfg(test)]
#[path = "tests/data_import_tests.rs"]
mod tests;
