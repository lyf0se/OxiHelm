//! Excel 导入/导出与多工作表单测（独立测试文件，避免 excel_io.rs 超过 600 行门禁）。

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
    let preview = preview_excel(&file, size, 10, true, None).unwrap();
    assert_eq!(preview.format, DbDataFileFormat::Xlsx);
    assert_eq!(preview.columns.len(), 4);
    assert_eq!(preview.columns[0].name, "id");
    assert_eq!(preview.rows.len(), 2);
    assert_eq!(preview.rows[0][1], serde_json::json!("Alice"));

    let records = load_excel_records(&file, true, None).unwrap();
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
    let preview = preview_excel(&file, size, 10, true, None).unwrap();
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
fn test_multi_sheet_listing_selection_and_validation() {
    let dir = std::env::temp_dir().join(format!("oxihelm_xlsx_sheets_{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("multi.xlsx");
    let mut wb = Workbook::new();
    {
        let ws = wb.add_worksheet();
        ws.set_name("Summary").unwrap();
        ws.write_string(0, 0, "k").unwrap();
        ws.write_string(0, 1, "v").unwrap();
        ws.write_string(1, 0, "a").unwrap();
        ws.write_number(1, 1, 1.0).unwrap();
    }
    {
        let ws = wb.add_worksheet();
        ws.set_name("Orders").unwrap();
        ws.write_string(0, 0, "id").unwrap();
        ws.write_string(0, 1, "name").unwrap();
        ws.write_number(1, 0, 100.0).unwrap();
        ws.write_string(1, 1, "Alice").unwrap();
        ws.write_number(2, 0, 101.0).unwrap();
        ws.write_string(2, 1, "Bob").unwrap();
    }
    wb.save(&file).unwrap();

    assert_eq!(list_excel_sheets(&file).unwrap(), vec!["Summary", "Orders"]);
    let size = std::fs::metadata(&file).unwrap().len();

    // 未指定工作表：默认首个工作表
    let first = preview_excel(&file, size, 10, true, None).unwrap();
    assert_eq!(first.selected_sheet.as_deref(), Some("Summary"));
    assert_eq!(first.sheets, vec!["Summary", "Orders"]);
    assert_eq!(first.columns[0].name, "k");
    assert_eq!(first.rows.len(), 1);

    // 显式选择第二个工作表
    let second = preview_excel(&file, size, 10, true, Some("Orders")).unwrap();
    assert_eq!(second.selected_sheet.as_deref(), Some("Orders"));
    assert_eq!(second.columns[0].name, "id");
    assert_eq!(second.rows.len(), 2);
    assert_eq!(second.rows[1][1], serde_json::json!("Bob"));

    let records = load_excel_records(&file, true, Some("Orders")).unwrap();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0].get("name"), Some(&serde_json::json!("Alice")));
    let summary = load_excel_records(&file, true, None).unwrap();
    assert_eq!(summary.len(), 1);
    assert_eq!(summary[0].get("k"), Some(&serde_json::json!("a")));

    // 非法表名 fail-closed 并列出可用工作表
    let err = preview_excel(&file, size, 10, true, Some("Missing")).unwrap_err();
    let msg = format!("{err}");
    assert!(
        msg.contains("不存在") && msg.contains("Orders"),
        "实际: {msg}"
    );
    assert!(load_excel_records(&file, true, Some("Missing")).is_err());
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
