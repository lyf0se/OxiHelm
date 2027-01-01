//! 本地文件流式读取器单测（位于独立测试文件，避免撑大源码模块行数）。

use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_path(name: &str) -> PathBuf {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "oxihelm_local_files_{}_{}_{name}",
        std::process::id(),
        seq
    ))
}

#[test]
fn stream_csv_handles_quotes_multiline_gbk_and_byte_progress() {
    // GBK：张三(D5 C5 C8 FD) / 李四(C0 EE CB C4)
    let mut bytes = b"id,name,note\r\n1,".to_vec();
    bytes.extend_from_slice(&[0xD5, 0xC5, 0xC8, 0xFD]);
    bytes.extend_from_slice(b",\"a,b\"\r\n2,");
    bytes.extend_from_slice(&[0xC0, 0xEE, 0xCB, 0xC4]);
    bytes.extend_from_slice(b",\"line1\nline2\"\r\n\r\n");
    let path = temp_path("gbk.csv");
    fs::write(&path, &bytes).unwrap();
    let mut reader = StreamCsvReader::open(&path, ',').unwrap();
    assert_eq!(
        reader.next_row().unwrap(),
        Some(vec!["id".into(), "name".into(), "note".into()])
    );
    assert_eq!(
        reader.next_row().unwrap(),
        Some(vec!["1".into(), "张三".into(), "a,b".into()])
    );
    assert_eq!(
        reader.next_row().unwrap(),
        Some(vec!["2".into(), "李四".into(), "line1\nline2".into()])
    );
    assert_eq!(reader.next_row().unwrap(), None);
    let _ = fs::remove_file(&path);
}

#[test]
fn stream_csv_utf16le_bom_file() {
    let text = "id,name\n1,中文\n";
    let mut bytes = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let path = temp_path("utf16.csv");
    fs::write(&path, &bytes).unwrap();
    let mut reader = StreamCsvReader::open(&path, ',').unwrap();
    assert_eq!(
        reader.next_row().unwrap(),
        Some(vec!["id".into(), "name".into()])
    );
    assert_eq!(
        reader.next_row().unwrap(),
        Some(vec!["1".into(), "中文".into()])
    );
    assert_eq!(reader.next_row().unwrap(), None);
    let _ = fs::remove_file(&path);
}

#[test]
fn json_array_stream_splits_nested_and_multiline_elements() {
    let content = r#"[
        {"id":1,"tags":["a]","b\\"],"obj":{"x":1}},
        {
            "id": 2,
            "note": "line1\nline2"
        },
        {"id":3}
    ]"#;
    let path = temp_path("array.json");
    fs::write(&path, content).unwrap();
    let mut stream = JsonObjectStream::open(&path, true).unwrap();
    let first = stream.next_object().unwrap().unwrap();
    assert_eq!(first.get("id"), Some(&serde_json::json!(1)));
    assert_eq!(first.get("tags"), Some(&serde_json::json!(["a]", "b\\"])));
    assert_eq!(first.get("obj"), Some(&serde_json::json!({"x": 1})));
    let second = stream.next_object().unwrap().unwrap();
    assert_eq!(second.get("note"), Some(&serde_json::json!("line1\nline2")));
    let third = stream.next_object().unwrap().unwrap();
    assert_eq!(third.get("id"), Some(&serde_json::json!(3)));
    assert!(stream.next_object().unwrap().is_none());
    let _ = fs::remove_file(&path);
}

#[test]
fn json_array_stream_handles_utf16_and_empty_array() {
    let text = "[{\"id\":1,\"name\":\"中文\"},{\"id\":2}]";
    let mut bytes = vec![0xFE, 0xFF];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_be_bytes());
    }
    let path = temp_path("array_utf16be.json");
    fs::write(&path, &bytes).unwrap();
    let mut stream = JsonObjectStream::open(&path, true).unwrap();
    assert_eq!(
        stream.next_object().unwrap().unwrap().get("name"),
        Some(&serde_json::json!("中文"))
    );
    assert_eq!(
        stream.next_object().unwrap().unwrap().get("id"),
        Some(&serde_json::json!(2))
    );
    assert!(stream.next_object().unwrap().is_none());
    let _ = fs::remove_file(&path);

    let empty = temp_path("empty.json");
    fs::write(&empty, "  [ ]  ").unwrap();
    let mut stream = JsonObjectStream::open(&empty, true).unwrap();
    assert!(stream.next_object().unwrap().is_none());
    let _ = fs::remove_file(&empty);
}

#[test]
fn json_array_stream_reports_actionable_errors() {
    let cases: [(&str, &str); 4] = [
        (r#"[{"a":1}, 42]"#, "第 2 项不是对象"),
        (r#"[{"a":1},]"#, "空元素"),
        (r#"{"a":1}"#, "顶层必须是数组"),
        (r#"[{"a":1}"#, "缺少结束符"),
    ];
    for (content, expected) in cases {
        let path = temp_path("bad.json");
        fs::write(&path, content).unwrap();
        let mut stream = JsonObjectStream::open(&path, true).unwrap();
        let mut last_err = String::new();
        loop {
            match stream.next_object() {
                Ok(Some(_)) => continue,
                Ok(None) => break,
                Err(e) => {
                    last_err = format!("{e}");
                    break;
                }
            }
        }
        assert!(
            last_err.contains(expected),
            "内容 {content} 错误应含 {expected}，实际: {last_err}"
        );
        let _ = fs::remove_file(&path);
    }
    let trailing = temp_path("trailing.json");
    fs::write(&trailing, r#"[{"a":1}] extra"#).unwrap();
    let mut stream = JsonObjectStream::open(&trailing, true).unwrap();
    assert!(stream.next_object().unwrap().is_some());
    let err = stream.next_object().unwrap_err();
    assert!(format!("{err}").contains("多余内容"));
    let _ = fs::remove_file(&trailing);
}

#[test]
fn ndjson_stream_skips_blank_lines_and_reports_line_number() {
    let path = temp_path("sample.ndjson");
    fs::write(&path, "\u{feff}\n{\"a\":1}\r\n\n  \n{\"a\":2}\n").unwrap();
    let mut stream = JsonObjectStream::open(&path, false).unwrap();
    assert_eq!(
        stream.next_object().unwrap().unwrap().get("a"),
        Some(&serde_json::json!(1))
    );
    assert_eq!(
        stream.next_object().unwrap().unwrap().get("a"),
        Some(&serde_json::json!(2))
    );
    assert!(stream.next_object().unwrap().is_none());
    let _ = fs::remove_file(&path);

    let bad = temp_path("bad.ndjson");
    fs::write(&bad, "{\"a\":1}\n\n{bad}\n").unwrap();
    let mut stream = JsonObjectStream::open(&bad, false).unwrap();
    assert!(stream.next_object().unwrap().is_some());
    let err = stream.next_object().unwrap_err();
    assert!(format!("{err}").contains("第 3 行解析失败"), "实际: {err}");
    let _ = fs::remove_file(&bad);
}

#[test]
fn delimiter_detection_and_type_inference() {
    assert_eq!(detect_csv_delimiter("a;b;c\n1;2;3"), ';');
    assert_eq!(detect_csv_delimiter("a\tb\tc\n"), '\t');
    assert_eq!(detect_csv_delimiter("a,b\n1,2"), ',');
    assert_eq!(detect_csv_delimiter("\"a;b\",c\n1,2"), ',');

    let rows = vec![
        vec!["1".to_string(), "2.5".to_string(), "x".to_string()],
        vec!["2".to_string(), "3".to_string(), "y".to_string()],
    ];
    assert_eq!(infer_text_column_sql_type(&rows, 0), "INTEGER");
    assert_eq!(infer_text_column_sql_type(&rows, 1), "REAL");
    assert_eq!(infer_text_column_sql_type(&rows, 2), "TEXT");
    assert_eq!(parse_text_cell_for_type("", "INTEGER"), SqliteValue::Null);
    assert_eq!(
        parse_text_cell_for_type(" 42 ", "INTEGER"),
        SqliteValue::Integer(42)
    );
    assert_eq!(
        parse_text_cell_for_type("3.5", "REAL"),
        SqliteValue::Real(3.5)
    );
    assert_eq!(
        parse_text_cell_for_type("abc", "INTEGER"),
        SqliteValue::Text("abc".into())
    );

    let objects = vec![
        serde_json::json!({"id": 1, "score": 1.5, "name": "a"})
            .as_object()
            .unwrap()
            .clone(),
        serde_json::json!({"id": 2, "score": 2, "name": "b"})
            .as_object()
            .unwrap()
            .clone(),
    ];
    assert_eq!(infer_json_column_sql_type(&objects, "id"), "INTEGER");
    assert_eq!(infer_json_column_sql_type(&objects, "score"), "REAL");
    assert_eq!(infer_json_column_sql_type(&objects, "name"), "TEXT");
    assert_eq!(infer_json_column_sql_type(&objects, "missing"), "TEXT");

    assert_eq!(
        deduplicate_column_names(vec!["id".into(), "".into(), "ID".into(), "id_2".into()]),
        vec!["id", "col_2", "ID_2", "id_2"]
    );
}
