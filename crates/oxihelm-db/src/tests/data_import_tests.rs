//! 数据预览与分批事务导入引擎单元测试（含 SQLite 真实导入端到端）。

use super::*;
use oxihelm_types::DbDataPreviewInput;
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
