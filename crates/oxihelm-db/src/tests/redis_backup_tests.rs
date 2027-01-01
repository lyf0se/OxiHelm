//! 本文件由原模块内联测试拆出（`#[path]` 挂回原模块），避免大文件继续膨胀。

use super::*;

fn record(key: &[u8], ttl_ms: i64, payload: &[u8]) -> RedisKeyRecord {
    RedisKeyRecord {
        key: key.to_vec(),
        ttl_ms,
        payload: payload.to_vec(),
    }
}

#[test]
fn header_and_record_roundtrip_preserve_binary_and_ttl() {
    assert!(validate_backup_header(&backup_header_line()).is_ok());
    assert!(validate_backup_header("{\"format\":\"other\",\"version\":1}").is_err());
    assert!(validate_backup_header("{\"format\":\"oxihelm-redis-backup\",\"version\":2}").is_err());
    assert!(validate_backup_header("not json").is_err());

    let original = record(&[0xff, 0x00, b':', 0x80], -1, &[0x00, 0xfe, 0xff, 0x01]);
    let line = encode_record_line(&original);
    assert!(!line.contains('\n'));
    let decoded = decode_record_line(&line).unwrap();
    assert_eq!(decoded, original);

    let with_ttl = record(b"user:1", 12_345, b"\x00dump");
    assert_eq!(
        decode_record_line(&encode_record_line(&with_ttl)).unwrap(),
        with_ttl
    );
}

#[test]
fn decode_record_line_rejects_corrupt_fields() {
    let bad_json = decode_record_line("{").unwrap_err();
    assert!(format!("{bad_json}").contains("JSON"), "{bad_json}");
    let missing = decode_record_line(r#"{"key":"YQ==","ttlMs":-1}"#).unwrap_err();
    assert!(format!("{missing}").contains("payload"), "{missing}");
    let bad_b64 = decode_record_line(r#"{"key":"***","ttlMs":-1,"payload":"YQ=="}"#).unwrap_err();
    assert!(format!("{bad_b64}").contains("Base64"), "{bad_b64}");
    let bad_ttl = decode_record_line(r#"{"key":"YQ==","ttlMs":-5,"payload":"YQ=="}"#).unwrap_err();
    assert!(format!("{bad_ttl}").contains("ttlMs"), "{bad_ttl}");
    let empty_key = decode_record_line(r#"{"key":"","ttlMs":-1,"payload":"YQ=="}"#).unwrap_err();
    assert!(format!("{empty_key}").contains("不能为空"), "{empty_key}");
    let empty_payload =
        decode_record_line(r#"{"key":"YQ==","ttlMs":-1,"payload":""}"#).unwrap_err();
    assert!(
        format!("{empty_payload}").contains("不能为空"),
        "{empty_payload}"
    );
}

#[test]
fn parse_scan_reply_handles_cursor_and_binary_keys() {
    let reply = RedisValue::Array(vec![
        RedisValue::BulkString(b"42".to_vec()),
        RedisValue::Array(vec![
            RedisValue::BulkString(vec![0xff, 0x01]),
            RedisValue::BulkString(b"plain".to_vec()),
            RedisValue::Nil,
        ]),
    ]);
    let (cursor, keys) = parse_scan_reply(&reply).unwrap();
    assert_eq!(cursor, 42);
    assert_eq!(keys, vec![vec![0xff, 0x01], b"plain".to_vec()]);
    assert!(parse_scan_reply(&RedisValue::Nil).is_err());
    assert!(parse_scan_reply(&RedisValue::Array(vec![RedisValue::Nil])).is_err());
    assert!(parse_scan_reply(&RedisValue::Array(vec![
        RedisValue::BulkString(b"bad".to_vec()),
        RedisValue::Array(vec![]),
    ]))
    .is_err());
}

#[test]
fn display_key_is_lossy_safe() {
    assert_eq!(display_key(b"abc"), "abc");
    assert!(!display_key(&[0xff, 0xfe]).is_empty());
}
