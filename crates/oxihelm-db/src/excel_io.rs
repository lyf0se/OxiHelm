//! Excel / OpenDocument 电子表格读取与 `.xlsx` 导出引擎（纯 Rust：`calamine` + `rust_xlsxwriter`）。

use std::path::{Path, PathBuf};

use calamine::{open_workbook_auto, Data, Reader};
use oxihelm_types::{
    DbDataFileFormat, DbDataPreviewColumn, DbDataPreviewResult, OxiError, OxiResult,
};
use rust_xlsxwriter::{Workbook, Worksheet};
use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};

/// 单次导入最多装载的数据行数（防止超大型表格撑爆内存）。
pub const MAX_EXCEL_IMPORT_ROWS: usize = 200_000;
/// 单次导出最多导出的数据行数。
pub const MAX_EXCEL_EXPORT_ROWS: usize = 1_048_000;
/// 超过 JS / Excel 双精度安全整数范围（2^53 - 1）的整数必须以文本单元格写入，避免精度损毁。
const MAX_SAFE_SPREADSHEET_INT: u64 = 9_007_199_254_740_991;

/// 依据电子表格扩展名判定真实文件格式（避免 `.xls` / `.ods` 被误标为 `Xlsx`）。
fn spreadsheet_format_for_path(path: &Path) -> DbDataFileFormat {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("xls") => DbDataFileFormat::Xls,
        Some("ods") => DbDataFileFormat::Ods,
        _ => DbDataFileFormat::Xlsx,
    }
}

pub fn is_excel_path(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "xlsx" | "xlsm" | "xls" | "xlsb" | "ods"
            )
        })
        .unwrap_or(false)
}

fn cell_to_json(cell: &Data) -> JsonValue {
    match cell {
        Data::Empty => JsonValue::Null,
        Data::Int(v) => JsonValue::Number((*v).into()),
        Data::Float(v) => {
            if v.is_finite() {
                JsonNumber::from_f64(*v).map_or(JsonValue::Null, JsonValue::Number)
            } else {
                JsonValue::Null
            }
        }
        Data::Bool(v) => JsonValue::Bool(*v),
        Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s) => {
            if s.trim().is_empty() {
                JsonValue::Null
            } else {
                JsonValue::String(s.clone())
            }
        }
        Data::DateTime(dt) => JsonValue::String(dt.to_string()),
        Data::Error(e) => JsonValue::String(format!("{e:?}")),
    }
}

fn dedup_headers(raw: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(raw.len());
    for (i, name) in raw.iter().enumerate() {
        let base = if name.trim().is_empty() {
            format!("col_{}", i + 1)
        } else {
            name.trim().to_string()
        };
        let mut candidate = base.clone();
        let mut suffix = 2;
        while out.contains(&candidate) {
            candidate = format!("{base}_{suffix}");
            suffix += 1;
        }
        out.push(candidate);
    }
    out
}

type SheetData = (Vec<String>, Vec<Vec<JsonValue>>, Option<u64>);

fn read_first_sheet(
    path: &Path,
    has_header: bool,
    row_limit: Option<usize>,
) -> OxiResult<SheetData> {
    let mut wb = open_workbook_auto(path).map_err(|e| {
        OxiError::Execution(format!("打开 Excel 文件失败（{}）: {e}", path.display()))
    })?;
    let sheet_names = wb.sheet_names();
    let first_sheet = sheet_names
        .first()
        .cloned()
        .ok_or_else(|| OxiError::Validation("Excel 文件中没有任何工作表".into()))?;
    let range = wb
        .worksheet_range(&first_sheet)
        .map_err(|e| OxiError::Execution(format!("读取 Excel 工作表 `{first_sheet}` 失败: {e}")))?;
    let mut all_rows = range.rows();
    let header_row = all_rows.next().unwrap_or(&[]);
    let headers = if has_header {
        dedup_headers(
            &header_row
                .iter()
                .map(|c| match c {
                    Data::Empty => String::new(),
                    Data::Int(v) => v.to_string(),
                    Data::Float(v) => v.to_string(),
                    Data::Bool(b) => b.to_string(),
                    Data::String(s) => s.clone(),
                    other => cell_to_json(other).as_str().unwrap_or("").to_string(),
                })
                .collect::<Vec<_>>(),
        )
    } else {
        (0..header_row.len().max(1))
            .map(|i| format!("col_{}", i + 1))
            .collect()
    };

    let mut rows = Vec::new();
    if !has_header && !header_row.is_empty() {
        rows.push(
            header_row
                .iter()
                .take(headers.len())
                .map(cell_to_json)
                .collect(),
        );
    }
    let mut total_data_rows = 0u64;
    for r in all_rows {
        if r.iter().all(|c| matches!(c, Data::Empty)) {
            continue;
        }
        total_data_rows += 1;
        let limit_ok = row_limit.map(|l| rows.len() < l).unwrap_or(true);
        if limit_ok {
            let mut row: Vec<JsonValue> = headers.iter().map(|_| JsonValue::Null).collect();
            for (i, cell) in r.iter().take(headers.len()).enumerate() {
                row[i] = cell_to_json(cell);
            }
            rows.push(row);
        }
    }
    Ok((headers, rows, Some(total_data_rows)))
}

fn infer_type(values: &[JsonValue]) -> &'static str {
    let mut seen_non_null = false;
    for v in values {
        match v {
            JsonValue::Null => continue,
            JsonValue::Number(n) => {
                seen_non_null = true;
                if !n.is_f64() {
                    continue;
                }
                return "float";
            }
            JsonValue::Bool(_) => {
                seen_non_null = true;
                continue;
            }
            JsonValue::String(_) => return "text",
            _ => return "json",
        }
    }
    if seen_non_null {
        "number"
    } else {
        "null"
    }
}

pub fn load_excel_records(
    path: &Path,
    has_header: bool,
) -> OxiResult<Vec<JsonMap<String, JsonValue>>> {
    let (headers, rows, _) = read_first_sheet(path, has_header, Some(MAX_EXCEL_IMPORT_ROWS))?;
    let records = rows
        .into_iter()
        .map(|row| {
            headers
                .iter()
                .cloned()
                .zip(row)
                .collect::<JsonMap<String, JsonValue>>()
        })
        .collect();
    Ok(records)
}

pub fn preview_excel(
    path: &Path,
    file_size_bytes: u64,
    max_rows: usize,
    has_header: bool,
) -> OxiResult<DbDataPreviewResult> {
    let (headers, rows, estimated) = read_first_sheet(path, has_header, Some(max_rows))?;
    let columns: Vec<DbDataPreviewColumn> = headers
        .iter()
        .enumerate()
        .map(|(idx, name)| {
            let sample_cells: Vec<JsonValue> = rows
                .iter()
                .filter_map(|r| r.get(idx).cloned())
                .filter(|v| !v.is_null())
                .collect();
            let sample_values = sample_cells
                .iter()
                .take(3)
                .map(|v| match v {
                    JsonValue::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .collect();
            DbDataPreviewColumn {
                name: name.clone(),
                inferred_type: infer_type(&sample_cells).to_string(),
                sample_values,
            }
        })
        .collect();
    Ok(DbDataPreviewResult {
        file_path: path.to_string_lossy().to_string(),
        format: spreadsheet_format_for_path(path),
        delimiter: String::new(),
        has_header,
        file_size_bytes,
        encoding: "binary-spreadsheet".to_string(),
        columns,
        rows,
        estimated_total_rows: estimated,
    })
}

/// 写入单个单元格（大整数转文本保真，供批量导出与流式导出共用）。
fn write_xlsx_cell(ws: &mut Worksheet, r: u32, c: u16, cell: &JsonValue) -> OxiResult<()> {
    let res = match cell {
        JsonValue::Null => Ok(()),
        JsonValue::Number(n) => {
            // 2^53 以上整数转字符串写入，严禁经 as_f64 丢精度
            if let Some(i) = n.as_i64() {
                if i.unsigned_abs() > MAX_SAFE_SPREADSHEET_INT {
                    ws.write_string(r, c, i.to_string()).map(|_| ())
                } else {
                    ws.write_number(r, c, i as f64).map(|_| ())
                }
            } else if let Some(u) = n.as_u64() {
                if u > MAX_SAFE_SPREADSHEET_INT {
                    ws.write_string(r, c, u.to_string()).map(|_| ())
                } else {
                    ws.write_number(r, c, u as f64).map(|_| ())
                }
            } else if let Some(f) = n.as_f64() {
                ws.write_number(r, c, f).map(|_| ())
            } else {
                ws.write_string(r, c, format!("{n}")).map(|_| ())
            }
        }
        JsonValue::Bool(b) => ws.write_boolean(r, c, *b).map(|_| ()),
        JsonValue::String(text) => ws.write_string(r, c, text.as_str()).map(|_| ()),
        other => ws.write_string(r, c, format!("{other}")).map(|_| ()),
    };
    res.map_err(|e| OxiError::Execution(format!("写入 Excel 单元格失败: {e}")))
}

/// 流式导出 sink：按批次写入常量内存模式 `.xlsx`，不在内存累积全量结果集。
pub struct XlsxExportSink {
    workbook: Workbook,
    sheet_name: String,
    started: bool,
    next_row: u32,
    col_count: usize,
}

impl XlsxExportSink {
    /// 创建流式导出 sink（工作表名自动按 Excel 限制净化）。
    pub fn new(sheet_name: &str) -> Self {
        let safe_sheet: String = sheet_name
            .chars()
            .filter(|c| !matches!(c, '[' | ']' | '*' | '?' | '/' | '\\' | ':'))
            .take(31)
            .collect();
        let trimmed = safe_sheet.trim();
        Self {
            workbook: Workbook::new(),
            sheet_name: if trimmed.is_empty() {
                "Data".to_string()
            } else {
                trimmed.to_string()
            },
            started: false,
            next_row: 0,
            col_count: 0,
        }
    }

    /// 落盘保存 `.xlsx` 文件（扩展名大小写不敏感）。
    pub fn save(mut self, path: &Path) -> OxiResult<()> {
        if !self.started {
            return Err(OxiError::Validation("没有可导出的列，请先执行查询".into()));
        }
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(|e| {
                OxiError::Execution(format!("创建导出目录失败（{}）: {e}", parent.display()))
            })?;
        }
        let mut target: PathBuf = path.to_path_buf();
        let has_xlsx_ext = target
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("xlsx"));
        if !has_xlsx_ext {
            target.set_extension("xlsx");
        }
        self.workbook.save(&target).map_err(|e| {
            OxiError::Execution(format!("保存 Excel 文件失败（{}）: {e}", target.display()))
        })?;
        Ok(())
    }
}

impl crate::query_export::ExportSink for XlsxExportSink {
    fn on_columns(&mut self, columns: &[String]) -> OxiResult<()> {
        if columns.is_empty() {
            return Err(OxiError::Validation("没有可导出的列，请先执行查询".into()));
        }
        if self.started {
            return Err(OxiError::Execution("导出列头重复回调".into()));
        }
        let sheet_name = self.sheet_name.clone();
        let ws = self
            .workbook
            .add_worksheet_with_constant_memory()
            .map_err(|e| OxiError::Execution(format!("创建 Excel 工作表失败: {e}")))?;
        ws.set_name(&sheet_name)
            .map_err(|e| OxiError::Execution(format!("设置 Excel 工作表名称失败: {e}")))?;
        for (col_idx, name) in columns.iter().enumerate() {
            ws.write_string(0, col_idx as u16, name.as_str())
                .map_err(|e| OxiError::Execution(format!("写入 Excel 表头失败: {e}")))?;
        }
        self.col_count = columns.len();
        self.next_row = 1;
        self.started = true;
        Ok(())
    }

    fn on_rows(&mut self, rows: &[Vec<JsonValue>]) -> OxiResult<()> {
        if !self.started {
            return Err(OxiError::Execution("尚未收到导出列头".into()));
        }
        let start_row = self.next_row;
        let col_count = self.col_count;
        let ws = self
            .workbook
            .worksheet_from_index(0)
            .map_err(|e| OxiError::Execution(format!("获取 Excel 工作表失败: {e}")))?;
        let mut r = start_row;
        for row in rows {
            for (c_idx, cell) in row.iter().enumerate().take(col_count) {
                write_xlsx_cell(ws, r, c_idx as u16, cell)?;
            }
            r += 1;
        }
        self.next_row = r;
        Ok(())
    }
}

/// 将查询结果写入本地 `.xlsx` 文件，返回写入行数。
pub fn write_query_result_xlsx(
    columns: &[String],
    rows: &[Vec<JsonValue>],
    path: &Path,
    sheet_name: &str,
) -> OxiResult<u64> {
    if columns.is_empty() {
        return Err(OxiError::Validation("没有可导出的列，请先执行查询".into()));
    }
    if rows.len() > MAX_EXCEL_EXPORT_ROWS {
        return Err(OxiError::Validation(format!(
            "单次导出最多 {} 行，请分批导出",
            MAX_EXCEL_EXPORT_ROWS
        )));
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| {
            OxiError::Execution(format!("创建导出目录失败（{}）: {e}", parent.display()))
        })?;
    }
    let mut wb = Workbook::new();
    let ws = wb.add_worksheet();
    let safe_sheet: String = sheet_name
        .chars()
        .filter(|c| !matches!(c, '[' | ']' | '*' | '?' | '/' | '\\' | ':'))
        .take(31)
        .collect();
    ws.set_name(if safe_sheet.trim().is_empty() {
        "Data"
    } else {
        safe_sheet.trim()
    })
    .map_err(|e| OxiError::Execution(format!("设置 Excel 工作表名称失败: {e}")))?;

    for (col_idx, name) in columns.iter().enumerate() {
        ws.write_string(0, col_idx as u16, name.as_str())
            .map_err(|e| OxiError::Execution(format!("写入 Excel 表头失败: {e}")))?;
    }
    for (r_idx, row) in rows.iter().enumerate() {
        let r = (r_idx + 1) as u32;
        for (c_idx, cell) in row.iter().enumerate().take(columns.len()) {
            write_xlsx_cell(ws, r, c_idx as u16, cell)?;
        }
    }
    let mut target: PathBuf = path.to_path_buf();
    let has_xlsx_ext = target
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("xlsx"));
    if !has_xlsx_ext {
        target.set_extension("xlsx");
    }
    wb.save(&target).map_err(|e| {
        OxiError::Execution(format!("保存 Excel 文件失败（{}）: {e}", target.display()))
    })?;
    Ok(rows.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_excel_roundtrip_export_then_preview_and_records() {
        let dir = std::env::temp_dir().join(format!("oxihelm_xlsx_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("roundtrip.xlsx");
        let cols = vec![
            "id".to_string(),
            "name".to_string(),
            "score".to_string(),
            "active".to_string(),
        ];
        let rows = vec![
            vec![
                serde_json::json!(1),
                serde_json::json!("Alice"),
                serde_json::json!(98.5),
                serde_json::json!(true),
            ],
            vec![
                serde_json::json!(2),
                serde_json::json!("Bob"),
                serde_json::json!(72),
                serde_json::json!(false),
            ],
        ];
        let written = write_query_result_xlsx(&cols, &rows, &file, "Orders").unwrap();
        assert_eq!(written, 2);
        assert!(file.is_file());

        let size = std::fs::metadata(&file).unwrap().len();
        let preview = preview_excel(&file, size, 10, true).unwrap();
        assert_eq!(preview.format, DbDataFileFormat::Xlsx);
        assert_eq!(preview.columns.len(), 4);
        assert_eq!(preview.columns[0].name, "id");
        assert_eq!(preview.rows.len(), 2);
        assert_eq!(preview.rows[0][1], serde_json::json!("Alice"));

        let records = load_excel_records(&file, true).unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[1].get("name"), Some(&serde_json::json!("Bob")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_big_integer_and_uppercase_extension_preserved() {
        let dir = std::env::temp_dir().join(format!("oxihelm_xlsx_bigint_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("bigint.XLSX");
        let cols = vec!["id".to_string(), "label".to_string()];
        let rows = vec![
            vec![
                serde_json::json!(9007199254740993_i64),
                serde_json::json!("big"),
            ],
            vec![serde_json::json!(42_i64), serde_json::json!("small")],
        ];
        write_query_result_xlsx(&cols, &rows, &file, "Big").unwrap();
        // 大写扩展名不应再追加一层 .xlsx
        assert!(file.is_file());
        assert!(!dir.join("bigint.XLSX.xlsx").exists());

        let size = std::fs::metadata(&file).unwrap().len();
        let preview = preview_excel(&file, size, 10, true).unwrap();
        assert_eq!(preview.format, DbDataFileFormat::Xlsx);
        assert_eq!(
            preview.rows[0][0],
            serde_json::json!("9007199254740993"),
            "大整数必须以文本单元格精确保真"
        );
        assert_eq!(preview.rows[1][0], serde_json::json!(42.0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_preview_format_distinguishes_xls_and_ods() {
        assert_eq!(
            spreadsheet_format_for_path(Path::new("legacy.xls")),
            DbDataFileFormat::Xls
        );
        assert_eq!(
            spreadsheet_format_for_path(Path::new("sheet.ODS")),
            DbDataFileFormat::Ods
        );
        assert_eq!(
            spreadsheet_format_for_path(Path::new("book.xlsx")),
            DbDataFileFormat::Xlsx
        );
    }
}
