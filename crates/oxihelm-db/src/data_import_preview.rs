//! 本地 CSV / JSON / NDJSON 数据预览（`data_import.rs` 的子模块，共享流式 CSV 读取器）。

use std::fs;
use std::path::Path;

use oxihelm_types::{
    DbDataFileFormat, DbDataPreviewInput, DbDataPreviewResult, OxiError, OxiResult,
};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::data_io_ext::preview::{build_preview_columns, objects_to_table};

use super::{
    deduplicate_headers, detect_format, load_json_array_objects, read_head_bytes,
    resolve_delimiter, CsvStreamReader,
};

const DEFAULT_PREVIEW_ROWS: usize = 20;
const MAX_PREVIEW_ROWS: usize = 100;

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
fn delimiter_to_str(d: char) -> String {
    if d == '\t' {
        "\\t".to_string()
    } else {
        d.to_string()
    }
}
