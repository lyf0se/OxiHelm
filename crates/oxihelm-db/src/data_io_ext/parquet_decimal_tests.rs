//! Parquet DECIMAL 精度回归（第 11 条）：验证内存在 SQLite 装载时 DECIMAL 列使用 TEXT 亲和力，
//! 精确十进制字符串不会被数值亲和力转换成浮点。

use std::fs::File;
use std::sync::Arc;

use oxihelm_types::LocalDataQueryInput;
use parquet::column::writer::ColumnWriter;
use parquet::file::properties::WriterProperties;
use parquet::file::writer::SerializedFileWriter;
use parquet::schema::parser::parse_message_type;

use crate::data_io_ext::parquet_fmt::parquet_column_sqlite_type;
use crate::local_file_query::{close_local_data_file, open_local_data_file, query_local_data_file};

fn temp_path(tag: &str) -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "oxihelm_parquet_decimal_{tag}_{}_{}.parquet",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ))
}

fn write_decimal_parquet(path: &std::path::Path) {
    let schema = Arc::new(
        parse_message_type(
            "message decimals {
                REQUIRED INT64 amount (DECIMAL(18,2));
                REQUIRED INT64 zero (DECIMAL(18,2));
                REQUIRED INT32 small (DECIMAL(9,2));
            }",
        )
        .unwrap(),
    );
    let props = Arc::new(WriterProperties::builder().build());
    let file = File::create(path).unwrap();
    let mut writer = SerializedFileWriter::new(file, schema, props).unwrap();
    let mut rg = writer.next_row_group().unwrap();
    if let Some(mut col) = rg.next_column().unwrap() {
        if let ColumnWriter::Int64ColumnWriter(typed) = col.untyped() {
            typed
                .write_batch(&[9007199254740993i64, -9007199254740993i64], None, None)
                .unwrap();
        }
        col.close().unwrap();
    }
    if let Some(mut col) = rg.next_column().unwrap() {
        if let ColumnWriter::Int64ColumnWriter(typed) = col.untyped() {
            typed.write_batch(&[0i64, 0i64], None, None).unwrap();
        }
        col.close().unwrap();
    }
    if let Some(mut col) = rg.next_column().unwrap() {
        if let ColumnWriter::Int32ColumnWriter(typed) = col.untyped() {
            typed.write_batch(&[12345i32, -5i32], None, None).unwrap();
        }
        col.close().unwrap();
    }
    rg.close().unwrap();
    writer.close().unwrap();
}

#[test]
fn parquet_column_sql_type_uses_text_affinity_only_for_decimal() {
    let schema = parse_message_type(
        "message m {
            REQUIRED INT64 dec_from_long (DECIMAL(18,2));
            REQUIRED INT32 dec_from_int (DECIMAL(9,2));
            REQUIRED BINARY dec_from_bytes (DECIMAL(30,4));
            REQUIRED INT64 plain_long;
            REQUIRED INT32 plain_int;
            REQUIRED DOUBLE plain_double;
            REQUIRED BOOLEAN flag;
            REQUIRED BINARY label (UTF8);
        }",
    )
    .unwrap();
    let fields = schema.get_fields();
    assert_eq!(parquet_column_sqlite_type(&fields[0]), "TEXT");
    assert_eq!(parquet_column_sqlite_type(&fields[1]), "TEXT");
    assert_eq!(parquet_column_sqlite_type(&fields[2]), "TEXT");
    // 非 DECIMAL 列保持原有亲和力映射（INTEGER/REAL/TEXT）
    assert_eq!(parquet_column_sqlite_type(&fields[3]), "INTEGER");
    assert_eq!(parquet_column_sqlite_type(&fields[4]), "INTEGER");
    assert_eq!(parquet_column_sqlite_type(&fields[5]), "REAL");
    assert_eq!(parquet_column_sqlite_type(&fields[6]), "INTEGER");
    assert_eq!(parquet_column_sqlite_type(&fields[7]), "TEXT");
}

#[tokio::test]
async fn decimal_columns_keep_exact_text_without_float_conversion() {
    let path = temp_path("e2e");
    write_decimal_parquet(&path);
    let info = open_local_data_file(path.to_string_lossy().into_owned())
        .await
        .unwrap();
    assert_eq!(info.row_count, 2);
    let amount_col = info.columns.iter().find(|c| c.name == "amount").unwrap();
    assert_eq!(amount_col.sql_type, "TEXT");
    let small_col = info.columns.iter().find(|c| c.name == "small").unwrap();
    assert_eq!(small_col.sql_type, "TEXT");

    let res = query_local_data_file(LocalDataQueryInput {
        session_id: info.session_id.clone(),
        sql: "SELECT amount, typeof(amount) AS amount_type, zero, small, typeof(small) AS small_type FROM data ORDER BY amount DESC".into(),
    })
    .await
    .unwrap();
    assert_eq!(res.rows.len(), 2);
    assert_eq!(res.rows[0][0], serde_json::json!("90071992547409.93"));
    assert_eq!(res.rows[0][1], serde_json::json!("text"));
    assert_eq!(res.rows[0][2], serde_json::json!("0.00"));
    assert_eq!(res.rows[0][3], serde_json::json!("123.45"));
    assert_eq!(res.rows[0][4], serde_json::json!("text"));
    assert_eq!(res.rows[1][0], serde_json::json!("-90071992547409.93"));
    assert_eq!(res.rows[1][1], serde_json::json!("text"));
    assert_eq!(res.rows[1][3], serde_json::json!("-0.05"));

    // 精确字符串能继续参与文本/数值函数而不变成浮点近似值
    let filtered = query_local_data_file(LocalDataQueryInput {
        session_id: info.session_id.clone(),
        sql: "SELECT amount FROM data WHERE amount = '90071992547409.93'".into(),
    })
    .await
    .unwrap();
    assert_eq!(
        filtered.rows,
        vec![vec![serde_json::json!("90071992547409.93")]]
    );

    assert!(close_local_data_file(&info.session_id));
    let _ = std::fs::remove_file(&path);
}
