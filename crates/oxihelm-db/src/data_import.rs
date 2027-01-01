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
    DbDataPreviewInput, DbDataPreviewResult, DbImportDataInput, DbImportDataResult,
    DbSqlIoProgress, OxiError, OxiResult,
};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::data_io_ext::import_tx::{
    execute_rows_with_savepoints, supports_savepoint_batch, SavepointRowOutcome,
};
use crate::data_io_ext::preview::{build_preview_columns, looks_like_number, objects_to_table};
use crate::{execute_sql_batch_tx, fetch_table_structure};

const DEFAULT_PREVIEW_ROWS: usize = 20;
const MAX_PREVIEW_ROWS: usize = 100;
const DEFAULT_BATCH_SIZE: usize = 200;
const MAX_BATCH_SIZE: usize = 500;
const MAX_RECORDED_ERRORS: usize = 50;

// ===========================================================================
// 公共入口：本地文件预览 & 分批事务导入
// ===========================================================================

/// 预览本地 CSV / JSON / NDJSON 文件结构、前 N 行样本与推断列类型。
pub fn preview_data_file(input: &DbDataPreviewInput) -> OxiResult<DbDataPreviewResult> {
    let path_str = input.file_path.trim();
    if path_str.is_empty() {
        return Err(OxiError::Validation(
            "待预览的数据文件路径不能为空".to_string(),
        ));
    }
    let path = Path::new(path_str);
    if !path.is_file() {
        return Err(OxiError::Validation(format!(
            "数据文件不存在或不是常规文件：{}",
            path.display()
        )));
    }
    let file_size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let max_rows = input
        .max_rows
        .unwrap_or(DEFAULT_PREVIEW_ROWS)
        .clamp(1, MAX_PREVIEW_ROWS);
    let (encoding, sample_head) = read_head_bytes(path, 64 * 1024)?;
    let format = input
        .format
        .unwrap_or_else(|| detect_format(path, &sample_head));
    match format {
        DbDataFileFormat::Csv => {
            let delimiter_char = resolve_delimiter(input.delimiter.as_deref(), &sample_head);
            let has_header = input.has_header.unwrap_or(true);
            preview_csv_file(
                path,
                file_size_bytes,
                encoding,
                delimiter_char,
                has_header,
                max_rows,
            )
        }
        DbDataFileFormat::Json => {
            preview_json_array_file(path, file_size_bytes, encoding, max_rows)
        }
        DbDataFileFormat::Ndjson => preview_ndjson_file(path, file_size_bytes, encoding, max_rows),
        DbDataFileFormat::Xlsx | DbDataFileFormat::Xls | DbDataFileFormat::Ods => {
            crate::excel_io::preview_excel(
                path,
                file_size_bytes,
                max_rows,
                input.has_header.unwrap_or(true),
                input.sheet.as_deref(),
            )
        }
    }
}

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
fn format_cell_literal(
    kind: ConnectionKind,
    val: &JsonValue,
    col_meta: Option<&DbColumnMeta>,
) -> String {
    let type_lower = col_meta
        .map(|m| m.data_type.to_ascii_lowercase())
        .unwrap_or_default();
    let target_is_numeric = is_numeric_sql_type(&type_lower);
    let target_is_bool = is_bool_sql_type(&type_lower);

    match val {
        JsonValue::Null => "NULL".to_string(),
        JsonValue::Bool(b) => {
            if kind == ConnectionKind::Sqlite {
                if *b { "1" } else { "0" }.to_string()
            } else if *b {
                "TRUE".to_string()
            } else {
                "FALSE".to_string()
            }
        }
        JsonValue::Number(n) => n.to_string(),
        JsonValue::String(s) => {
            let trimmed = s.trim();
            if target_is_numeric && looks_like_number(trimmed) {
                return trimmed.to_string();
            }
            if target_is_bool {
                if trimmed.eq_ignore_ascii_case("true") || trimmed == "1" {
                    return if kind == ConnectionKind::Sqlite {
                        "1".to_string()
                    } else {
                        "TRUE".to_string()
                    };
                }
                if trimmed.eq_ignore_ascii_case("false") || trimmed == "0" {
                    return if kind == ConnectionKind::Sqlite {
                        "0".to_string()
                    } else {
                        "FALSE".to_string()
                    };
                }
            }
            quote_string_literal(kind, s)
        }
        other => quote_string_literal(kind, &other.to_string()),
    }
}

fn quote_string_literal(kind: ConnectionKind, s: &str) -> String {
    if matches!(kind, ConnectionKind::Mysql | ConnectionKind::Mariadb) {
        let escaped = s
            .replace('\\', "\\\\")
            .replace('\0', "\\0")
            .replace('\r', "\\r")
            .replace('\n', "\\n")
            .replace('\'', "''");
        format!("'{escaped}'")
    } else {
        format!("'{}'", s.replace('\'', "''"))
    }
}

fn quote_ident(kind: ConnectionKind, ident: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            format!("`{}`", ident.replace('`', "``"))
        }
        _ => format!("\"{}\"", ident.replace('"', "\"\"")),
    }
}

fn quote_table(kind: ConnectionKind, database: Option<&str>, table: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
                format!("{}.{}", quote_ident(kind, db), quote_ident(kind, table))
            } else {
                quote_ident(kind, table)
            }
        }
        ConnectionKind::Postgres => table
            .split('.')
            .map(|seg| quote_ident(kind, seg))
            .collect::<Vec<_>>()
            .join("."),
        _ => quote_ident(kind, table),
    }
}

fn is_numeric_sql_type(lower: &str) -> bool {
    lower.contains("int")
        || lower.contains("decimal")
        || lower.contains("numeric")
        || lower.contains("float")
        || lower.contains("double")
        || lower.contains("real")
        || lower.contains("serial")
}

fn is_bool_sql_type(lower: &str) -> bool {
    lower == "bool" || lower == "boolean"
}

// ===========================================================================
// 预览实现与类型推断
// ===========================================================================

fn read_head_bytes(path: &Path, limit: usize) -> OxiResult<(String, Vec<u8>)> {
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

fn detect_format(path: &Path, sample_head: &[u8]) -> DbDataFileFormat {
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
fn resolve_delimiter(explicit: Option<&str>, sample_head: &[u8]) -> char {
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
fn count_unquoted_occurrences(line: &str, target: char) -> usize {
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
fn preview_csv_file(
    path: &Path,
    file_size_bytes: u64,
    encoding: String,
    delimiter: char,
    has_header: bool,
    max_rows: usize,
) -> OxiResult<DbDataPreviewResult> {
    let mut csv = CsvStreamReader::open(path, delimiter)?;
    let first_row = match csv.next_row()? {
        Some(r) => r,
        None => {
            return Ok(DbDataPreviewResult {
                file_path: path.to_string_lossy().to_string(),
                format: DbDataFileFormat::Csv,
                delimiter: delimiter_to_str(delimiter),
                has_header,
                file_size_bytes,
                encoding,
                columns: vec![],
                rows: vec![],
                estimated_total_rows: Some(0),
                sheets: vec![],
                selected_sheet: None,
            });
        }
    };
    let mut headers: Vec<String> = if has_header {
        deduplicate_headers(&first_row)
    } else {
        (1..=first_row.len()).map(|i| format!("col_{i}")).collect()
    };
    let mut rows: Vec<Vec<JsonValue>> = Vec::with_capacity(max_rows);
    if !has_header {
        rows.push(first_row.into_iter().map(JsonValue::String).collect());
    }
    while rows.len() < max_rows {
        let Some(r) = csv.next_row()? else {
            break;
        };
        if r.len() > headers.len() {
            for i in (headers.len() + 1)..=r.len() {
                headers.push(format!("col_{i}"));
            }
        }
        let mut vals: Vec<JsonValue> = r.into_iter().map(JsonValue::String).collect();
        vals.resize(headers.len(), JsonValue::Null);
        rows.push(vals);
    }
    let estimated_total_rows = estimate_csv_total_rows(&mut csv, rows.len(), file_size_bytes)?;
    let columns = build_preview_columns(&headers, &rows);
    Ok(DbDataPreviewResult {
        file_path: path.to_string_lossy().to_string(),
        format: DbDataFileFormat::Csv,
        delimiter: delimiter_to_str(delimiter),
        has_header,
        file_size_bytes,
        encoding,
        columns,
        rows,
        estimated_total_rows,
        sheets: vec![],
        selected_sheet: None,
    })
}
fn estimate_csv_total_rows(
    csv: &mut CsvStreamReader,
    already_read: usize,
    file_size_bytes: u64,
) -> OxiResult<Option<u64>> {
    // 2 MB 以内直接精确计数，更大文件按已读平均行字节数估算
    if file_size_bytes <= 2 * 1024 * 1024 {
        let mut total = already_read as u64;
        while csv.next_row()?.is_some() {
            total += 1;
        }
        return Ok(Some(total));
    }
    let bytes = csv.bytes_read();
    if bytes > 0 && already_read > 0 {
        let est = ((file_size_bytes as f64 / bytes as f64) * already_read as f64).round() as u64;
        return Ok(Some(est.max(already_read as u64)));
    }
    Ok(None)
}
fn preview_json_array_file(
    path: &Path,
    file_size_bytes: u64,
    encoding: String,
    max_rows: usize,
) -> OxiResult<DbDataPreviewResult> {
    let items = load_json_array_objects(path)?;
    let total = items.len() as u64;
    let slice = &items[..items.len().min(max_rows)];
    let (headers, rows) = objects_to_table(slice);
    let columns = build_preview_columns(&headers, &rows);
    Ok(DbDataPreviewResult {
        file_path: path.to_string_lossy().to_string(),
        format: DbDataFileFormat::Json,
        delimiter: ",".to_string(),
        has_header: true,
        file_size_bytes,
        encoding,
        columns,
        rows,
        estimated_total_rows: Some(total),
        sheets: vec![],
        selected_sheet: None,
    })
}
fn preview_ndjson_file(
    path: &Path,
    file_size_bytes: u64,
    encoding: String,
    max_rows: usize,
) -> OxiResult<DbDataPreviewResult> {
    let (mut reader, _enc) = crate::data_io_ext::encoding::EncodedLines::open_path(path)?;
    let mut objs: Vec<JsonMap<String, JsonValue>> = Vec::with_capacity(max_rows);
    let mut line_no = 0usize;
    while objs.len() < max_rows {
        let Some(line) = reader.next_line()? else {
            break;
        };
        line_no += 1;
        let trimmed = line.trim_start_matches('\u{feff}').trim();
        if trimmed.is_empty() {
            continue;
        }
        let val: JsonValue = serde_json::from_str(trimmed)
            .map_err(|e| OxiError::Validation(format!("NDJSON 第 {line_no} 行解析失败: {e}")))?;
        let obj = val
            .as_object()
            .cloned()
            .ok_or_else(|| OxiError::Validation(format!("NDJSON 第 {line_no} 行不是 JSON 对象")))?;
        objs.push(obj);
    }
    let bytes_read = reader.bytes_read();
    let estimated_total_rows = if file_size_bytes <= 2 * 1024 * 1024 {
        let mut total = objs.len() as u64;
        while let Some(line) = reader.next_line()? {
            if !line.trim().is_empty() {
                total += 1;
            }
        }
        Some(total)
    } else if bytes_read > 0 && !objs.is_empty() {
        Some(((file_size_bytes as f64 / bytes_read as f64) * objs.len() as f64).round() as u64)
    } else {
        None
    };
    let (headers, rows) = objects_to_table(&objs);
    let columns = build_preview_columns(&headers, &rows);
    Ok(DbDataPreviewResult {
        file_path: path.to_string_lossy().to_string(),
        format: DbDataFileFormat::Ndjson,
        delimiter: ",".to_string(),
        has_header: true,
        file_size_bytes,
        encoding,
        columns,
        rows,
        estimated_total_rows,
        sheets: vec![],
        selected_sheet: None,
    })
}
fn deduplicate_headers(raw: &[String]) -> Vec<String> {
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
fn delimiter_to_str(d: char) -> String {
    if d == '\t' {
        "\\t".to_string()
    } else {
        d.to_string()
    }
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
fn load_json_array_objects(path: &Path) -> OxiResult<Vec<JsonMap<String, JsonValue>>> {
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
mod tests {
    use super::*;
    use oxihelm_types::{DbColumnMapping, EnvironmentTag};
    use std::io::Write;

    fn temp_file(name: &str, content: &[u8]) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!(
            "oxihelm_data_import_{}_{}_{name}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut f = File::create(&p).unwrap();
        f.write_all(content).unwrap();
        p
    }

    fn sqlite_conn(db_path: &Path) -> ConnectionSummary {
        ConnectionSummary {
            id: "sqlite-test".to_string(),
            name: "测试 SQLite".to_string(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_path.to_string_lossy().to_string(),
            port: 0,
            username: None,
            database: Some("main".to_string()),
            color: None,
            notes: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        }
    }

    #[test]
    fn test_preview_csv_with_bom_quotes_and_multiline() {
        let csv_bytes = b"\xEF\xBB\xBFid,name,score,bio\r\n1,\"Alice, \"\"A\"\"\",98.5,\"line1\nline2\"\r\n2,Bob,100,\r\n";
        let path = temp_file("sample.csv", csv_bytes);

        let res = preview_data_file(&DbDataPreviewInput {
            file_path: path.to_string_lossy().to_string(),
            format: None,
            delimiter: None,
            has_header: Some(true),
            max_rows: Some(10),
            sheet: None,
        })
        .unwrap();

        assert_eq!(res.format, DbDataFileFormat::Csv);
        assert_eq!(res.encoding, "UTF-8 (BOM)");
        assert_eq!(res.delimiter, ",");
        assert_eq!(res.estimated_total_rows, Some(2));
        assert_eq!(res.columns.len(), 4);
        assert_eq!(res.columns[0].name, "id");
        assert_eq!(res.columns[0].inferred_type, "integer");
        assert_eq!(res.columns[2].inferred_type, "float");
        assert_eq!(
            res.rows[0][1],
            JsonValue::String("Alice, \"A\"".to_string())
        );
        assert_eq!(
            res.rows[0][3],
            JsonValue::String("line1\nline2".to_string())
        );

        let _ = fs::remove_file(path);
    }

    #[test]
    fn test_preview_json_and_ndjson() {
        let json_path = temp_file(
            "users.json",
            br#"[{"id":1,"name":"mars","active":true},{"id":2,"name":"oxi","active":false}]"#,
        );
        let jres = preview_data_file(&DbDataPreviewInput {
            file_path: json_path.to_string_lossy().to_string(),
            format: None,
            delimiter: None,
            has_header: None,
            max_rows: None,
            sheet: None,
        })
        .unwrap();
        assert_eq!(jres.format, DbDataFileFormat::Json);
        let j_id = jres.columns.iter().find(|c| c.name == "id").unwrap();
        let j_active = jres.columns.iter().find(|c| c.name == "active").unwrap();
        assert_eq!(j_id.inferred_type, "integer");
        assert_eq!(j_active.inferred_type, "boolean");
        assert_eq!(jres.estimated_total_rows, Some(2));

        let nd_path = temp_file(
            "events.ndjson",
            b"{\"id\":10,\"meta\":{\"k\":1}}\n{\"id\":11,\"meta\":{\"k\":2}}\n",
        );
        let nres = preview_data_file(&DbDataPreviewInput {
            file_path: nd_path.to_string_lossy().to_string(),
            format: None,
            delimiter: None,
            has_header: None,
            max_rows: None,
            sheet: None,
        })
        .unwrap();
        assert_eq!(nres.format, DbDataFileFormat::Ndjson);
        let n_meta = nres.columns.iter().find(|c| c.name == "meta").unwrap();
        assert_eq!(n_meta.inferred_type, "json");
        assert_eq!(nres.estimated_total_rows, Some(2));

        let _ = fs::remove_file(json_path);
        let _ = fs::remove_file(nd_path);
    }

    #[tokio::test]
    async fn test_sqlite_real_csv_import_conflict_and_continue_on_error() {
        let db_path = temp_file("import_e2e.db", b"");
        let conn = sqlite_conn(&db_path);

        crate::execute_sql(
            &conn,
            None,
            Some("main"),
            "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL, bio TEXT);",
        )
        .await
        .unwrap();

        let csv_path = temp_file(
            "users.csv",
            b"uid,uname,score,bio\n1,Alice,95.5,\n2,Bob,88,hello\n3,Carol,99.2,rust\n",
        );

        let mut progress_events = 0usize;
        let res = import_data_file(
            &conn,
            None,
            &DbImportDataInput {
                connection_id: conn.id.clone(),
                database: Some("main".to_string()),
                table: "users".to_string(),
                file_path: csv_path.to_string_lossy().to_string(),
                format: None,
                delimiter: None,
                has_header: Some(true),
                sheet: None,
                mappings: vec![
                    DbColumnMapping {
                        source_column: "uid".to_string(),
                        target_column: "id".to_string(),
                        empty_as_null: true,
                    },
                    DbColumnMapping {
                        source_column: "uname".to_string(),
                        target_column: "name".to_string(),
                        empty_as_null: true,
                    },
                    DbColumnMapping {
                        source_column: "score".to_string(),
                        target_column: "score".to_string(),
                        empty_as_null: true,
                    },
                    DbColumnMapping {
                        source_column: "bio".to_string(),
                        target_column: "bio".to_string(),
                        empty_as_null: true,
                    },
                ],
                batch_size: Some(2),
                conflict_mode: DbDataImportConflictMode::Abort,
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "task-1",
            Arc::new(AtomicBool::new(false)),
            |_| progress_events += 1,
        )
        .await
        .unwrap();

        assert_eq!(res.imported_rows, 3);
        assert_eq!(res.failed_rows, 0);
        assert!(progress_events >= 2);

        // 验证空字符串转 NULL 生效
        let q = crate::execute_sql(
            &conn,
            None,
            Some("main"),
            "SELECT id, name, score, bio FROM users ORDER BY id;",
        )
        .await
        .unwrap();
        assert_eq!(q.rows.len(), 3);
        assert_eq!(q.rows[0][3], JsonValue::Null);

        // 测试 Skip 冲突策略（1 冲突跳过，4 新增）
        let csv_skip = temp_file("users_skip.csv", b"uid,uname\n1,Dup\n4,Dave\n");
        let skip_res = import_data_file(
            &conn,
            None,
            &DbImportDataInput {
                connection_id: conn.id.clone(),
                database: Some("main".to_string()),
                table: "users".to_string(),
                file_path: csv_skip.to_string_lossy().to_string(),
                format: None,
                delimiter: None,
                has_header: Some(true),
                sheet: None,
                mappings: vec![
                    DbColumnMapping {
                        source_column: "uid".to_string(),
                        target_column: "id".to_string(),
                        empty_as_null: true,
                    },
                    DbColumnMapping {
                        source_column: "uname".to_string(),
                        target_column: "name".to_string(),
                        empty_as_null: true,
                    },
                ],
                batch_size: Some(10),
                conflict_mode: DbDataImportConflictMode::Skip,
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: None,
            },
            "task-2",
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(skip_res.imported_rows, 1);
        assert_eq!(skip_res.skipped_rows, 1);

        // 测试 continue_on_error：第 1 行违反 NOT NULL，第 2 行正常入库
        let csv_err = temp_file("users_err.csv", b"uid,uname\n5,\n6,Frank\n");
        let err_res = import_data_file(
            &conn,
            None,
            &DbImportDataInput {
                connection_id: conn.id.clone(),
                database: Some("main".to_string()),
                table: "users".to_string(),
                file_path: csv_err.to_string_lossy().to_string(),
                format: None,
                delimiter: None,
                has_header: Some(true),
                sheet: None,
                mappings: vec![
                    DbColumnMapping {
                        source_column: "uid".to_string(),
                        target_column: "id".to_string(),
                        empty_as_null: true,
                    },
                    DbColumnMapping {
                        source_column: "uname".to_string(),
                        target_column: "name".to_string(),
                        empty_as_null: true,
                    },
                ],
                batch_size: Some(10),
                conflict_mode: DbDataImportConflictMode::Abort,
                continue_on_error: true,
                confirmed: true,
                confirm_phrase: None,
            },
            "task-3",
            Arc::new(AtomicBool::new(false)),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(err_res.imported_rows, 1);
        assert_eq!(err_res.failed_rows, 1);
        assert_eq!(err_res.errors.len(), 1);
        assert!(err_res.errors[0].contains("第 1 行"));

        let _ = fs::remove_file(csv_path);
        let _ = fs::remove_file(csv_skip);
        let _ = fs::remove_file(csv_err);
        let _ = fs::remove_file(db_path);
    }

    #[test]
    fn test_preview_gbk_csv_and_utf16_ndjson_with_encoding() {
        // GBK CSV（分号分隔）：首行解码后才能正确探测分隔符
        let mut gbk = b"id;".to_vec();
        gbk.extend_from_slice(&[0xD0, 0xD5, 0xC3, 0xFB]); // 姓名
        gbk.extend_from_slice(b"\n1;");
        gbk.extend_from_slice(&[0xD5, 0xC5, 0xC8, 0xFD]); // 张三
        gbk.extend_from_slice(b"\n2;");
        gbk.extend_from_slice(&[0xC0, 0xEE, 0xCB, 0xC4]); // 李四
        gbk.push(b'\n');
        let csv_path = temp_file("gbk.csv", &gbk);
        let res = preview_data_file(&DbDataPreviewInput {
            file_path: csv_path.to_string_lossy().into_owned(),
            format: None,
            delimiter: None,
            has_header: Some(true),
            max_rows: Some(10),
            sheet: None,
        })
        .unwrap();
        assert_eq!(res.format, DbDataFileFormat::Csv);
        assert_eq!(res.encoding, "GB18030");
        assert_eq!(res.delimiter, ";");
        assert_eq!(res.columns.len(), 2);
        assert_eq!(res.columns[1].name, "姓名");
        assert_eq!(res.columns[0].inferred_type, "integer");
        assert_eq!(res.rows[0][1], JsonValue::String("张三".to_string()));
        assert_eq!(res.rows[1][1], JsonValue::String("李四".to_string()));
        let _ = fs::remove_file(&csv_path);

        // UTF-16BE BOM NDJSON
        let nd_text = "{\"id\":1,\"tag\":\"甲\"}\n{\"id\":2,\"tag\":\"乙\"}\n";
        let mut nd_bytes = vec![0xFE, 0xFF];
        for unit in nd_text.encode_utf16() {
            nd_bytes.extend_from_slice(&unit.to_be_bytes());
        }
        let nd_path = temp_file("utf16.ndjson", &nd_bytes);
        let nres = preview_data_file(&DbDataPreviewInput {
            file_path: nd_path.to_string_lossy().into_owned(),
            format: None,
            delimiter: None,
            has_header: None,
            max_rows: None,
            sheet: None,
        })
        .unwrap();
        assert_eq!(nres.format, DbDataFileFormat::Ndjson);
        assert_eq!(nres.encoding, "UTF-16BE");
        assert_eq!(nres.rows.len(), 2);
        assert_eq!(nres.rows[1][1], JsonValue::String("乙".to_string()));
        let _ = fs::remove_file(&nd_path);
    }

    #[test]
    fn test_preview_excel_exposes_sheets_and_rejects_unknown_sheet() {
        let dir = std::env::temp_dir().join(format!(
            "oxihelm_data_import_xlsx_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let xlsx_path = dir.join("sheet.xlsx");
        let cols = vec!["id".to_string(), "name".to_string()];
        let rows = vec![
            vec![JsonValue::from(1), JsonValue::String("Alice".to_string())],
            vec![JsonValue::from(2), JsonValue::String("Bob".to_string())],
        ];
        crate::excel_io::write_query_result_xlsx(&cols, &rows, &xlsx_path, "Orders").unwrap();
        let path_str = xlsx_path.to_string_lossy().into_owned();

        let res = preview_data_file(&DbDataPreviewInput {
            file_path: path_str.clone(),
            format: None,
            delimiter: None,
            has_header: Some(true),
            max_rows: Some(10),
            sheet: Some("Orders".to_string()),
        })
        .unwrap();
        assert_eq!(res.format, DbDataFileFormat::Xlsx);
        assert_eq!(res.sheets, vec!["Orders".to_string()]);
        assert_eq!(res.selected_sheet.as_deref(), Some("Orders"));
        assert_eq!(res.rows.len(), 2);
        assert_eq!(res.rows[1][1], JsonValue::String("Bob".to_string()));

        let missing = preview_data_file(&DbDataPreviewInput {
            file_path: path_str,
            format: None,
            delimiter: None,
            has_header: Some(true),
            max_rows: Some(10),
            sheet: Some("Missing".to_string()),
        })
        .unwrap_err();
        assert!(format!("{missing}").contains("不存在"), "实际: {missing}");
        let _ = fs::remove_dir_all(&dir);
    }
}
