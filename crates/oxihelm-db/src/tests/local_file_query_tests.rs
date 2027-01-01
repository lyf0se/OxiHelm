//! 本地数据文件即拖即查单元测试（CSV/JSON/Parquet/SQLite/XLSX 装载与只读 SQL 拦截）。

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
