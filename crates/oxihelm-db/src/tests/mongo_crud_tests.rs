//! 本文件由原模块内联测试拆出（`#[path]` 挂回原模块），避免大文件继续膨胀。

use super::*;
use crate::mongo_restore::read_next_bson_doc;

#[test]
fn validates_mongo_database_and_collection_names() {
    assert_eq!(validate_db_name(" shop ").unwrap(), "shop");
    assert!(validate_db_name("").is_err());
    assert!(validate_db_name("bad/name").is_err());
    assert!(validate_db_name("bad name").is_err());
    assert!(validate_db_name("bad$name").is_err());
    assert_eq!(validate_collection_name("orders").unwrap(), "orders");
    assert!(validate_collection_name("").is_err());
    assert!(validate_collection_name("a$b").is_err());
    assert!(validate_collection_name("system.users").is_err());
    assert!(validate_collection_name("a\0b").is_err());
}

#[test]
fn parses_bulk_insert_json_array_and_rejects_invalid_shapes() {
    let docs =
        parse_json_array_to_bson_docs(r#"[{"name":"a","_id":"507f1f77bcf86cd799439011"},{"n":2}]"#)
            .unwrap();
    assert_eq!(docs.len(), 2);
    assert!(matches!(
        docs[0].get("_id"),
        Some(mongodb::bson::Bson::ObjectId(_))
    ));
    assert!(parse_json_array_to_bson_docs("[]").is_err());
    assert!(parse_json_array_to_bson_docs(r#"{"a":1}"#).is_err());
    assert!(parse_json_array_to_bson_docs(r#"[1,2]"#).is_err());
    assert!(parse_json_array_to_bson_docs("not json").is_err());
    assert!(parse_json_array_to_bson_docs("").is_err());
}

#[test]
fn non_empty_filter_guard_blocks_full_collection_mutations() {
    assert!(parse_non_empty_filter(r#"{"_id": 1}"#).is_ok());
    assert!(parse_non_empty_filter(r#"{"$expr": {"$eq": [1, 1]}}"#).is_ok());
    let err = parse_non_empty_filter("{}").unwrap_err();
    assert!(format!("{err}").contains("非空"), "{err}");
    assert!(parse_non_empty_filter("not json").is_err());
}

#[test]
fn read_next_bson_doc_streams_documents_and_detects_truncation() {
    let d1 = doc! {"a": 1, "b": "x"};
    let d2 = doc! {"c": [1, 2, 3]};
    let mut bytes = Vec::new();
    d1.to_writer(&mut bytes).unwrap();
    d2.to_writer(&mut bytes).unwrap();
    let mut reader = std::io::Cursor::new(bytes.clone());
    assert_eq!(read_next_bson_doc(&mut reader).unwrap(), Some(d1));
    assert_eq!(read_next_bson_doc(&mut reader).unwrap(), Some(d2));
    assert_eq!(read_next_bson_doc(&mut reader).unwrap(), None);

    // 头部长度被截断
    let mut truncated = std::io::Cursor::new(vec![0x05, 0x00]);
    assert!(read_next_bson_doc(&mut truncated).is_err());
    // 文档内容被截断
    let mut short = bytes.clone();
    short.truncate(bytes.len() - 3);
    let mut r = std::io::Cursor::new(short);
    assert!(read_next_bson_doc(&mut r).unwrap().is_some());
    assert!(read_next_bson_doc(&mut r).is_err());
    // 非法长度字段
    let mut bad_len = std::io::Cursor::new(vec![1u8, 0, 0, 0, 0]);
    assert!(read_next_bson_doc(&mut bad_len).is_err());
}
