use super::*;

fn bulk(text: &str) -> RedisValue {
    RedisValue::BulkString(text.as_bytes().to_vec())
}

#[test]
fn test_build_ttl_command_variants() {
    assert_eq!(
        build_ttl_command(" user:1 ", Some(60)).unwrap(),
        vec!["EXPIRE".to_string(), "user:1".to_string(), "60".to_string()]
    );
    assert_eq!(
        build_ttl_command("user:1", Some(-1)).unwrap(),
        vec!["PERSIST".to_string(), "user:1".to_string()]
    );
    assert_eq!(
        build_ttl_command("user:1", None).unwrap(),
        vec!["PERSIST".to_string(), "user:1".to_string()]
    );
    assert!(build_ttl_command("user:1", Some(0)).is_err());
    assert!(build_ttl_command("user:1", Some(-2)).is_err());
    assert!(build_ttl_command("  ", Some(10)).is_err());
}

#[test]
fn test_build_batch_delete_commands_dedupes_and_chunks() {
    let keys: Vec<String> = ["a", "b", " a ", "", "c", "b"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let batches = build_batch_delete_commands(&keys, 2).unwrap();
    assert_eq!(
        batches,
        vec![
            vec!["DEL".to_string(), "a".to_string(), "b".to_string()],
            vec!["DEL".to_string(), "c".to_string()],
        ]
    );
    // batch_size 为 0 时按 1 分批；超过上限 512 时自动收敛
    let single = build_batch_delete_commands(&keys, 0).unwrap();
    assert_eq!(single.len(), 3);
    let many: Vec<String> = (0..600).map(|i| format!("k{i}")).collect();
    let big = build_batch_delete_commands(&many, 10_000).unwrap();
    assert_eq!(big.len(), 2);
    assert_eq!(big[0].len(), 513);
    assert_eq!(big[1].len(), 89);
    assert!(build_batch_delete_commands(&[], 10).is_err());
    assert!(build_batch_delete_commands(&[" ".to_string()], 10).is_err());
}

#[test]
fn test_parse_scan_reply_shapes() {
    let reply = RedisValue::Array(vec![
        bulk("17"),
        RedisValue::Array(vec![bulk("f1"), bulk("v1"), bulk("f2"), bulk("v2")]),
    ]);
    let (cursor, items) = parse_scan_reply(&reply).unwrap();
    assert_eq!(cursor, 17);
    assert_eq!(items.len(), 4);
    assert_eq!(value_to_text(&items[0]).unwrap(), "f1");

    // RESP3 Map 形态也能展平为 field/value 列表
    let map_reply = RedisValue::Array(vec![
        bulk("0"),
        RedisValue::Map(vec![(bulk("k"), bulk("v"))]),
    ]);
    let (cursor, items) = parse_scan_reply(&map_reply).unwrap();
    assert_eq!(cursor, 0);
    assert_eq!(items.len(), 2);

    assert!(parse_scan_reply(&RedisValue::Nil).is_none());
    assert!(parse_scan_reply(&RedisValue::Array(vec![bulk("0")])).is_none());
    assert!(parse_scan_reply(&RedisValue::Array(vec![
        bulk("not-a-number"),
        RedisValue::Array(vec![])
    ]))
    .is_none());
    assert!(parse_scan_reply(&RedisValue::Array(vec![bulk("0"), bulk("x")])).is_none());
}

#[test]
fn test_parse_stream_entries_and_slowlog_entries() {
    let stream = RedisValue::Array(vec![RedisValue::Array(vec![
        bulk("1700000000000-0"),
        RedisValue::Array(vec![bulk("user"), bulk("alice"), bulk("n"), bulk("2")]),
    ])]);
    assert_eq!(
        parse_stream_entries(&stream),
        serde_json::json!([
            {"id": "1700000000000-0", "fields": {"user": "alice", "n": "2"}}
        ])
    );
    assert_eq!(
        parse_stream_entries(&RedisValue::Nil),
        serde_json::json!([])
    );

    let slow = RedisValue::Array(vec![RedisValue::Array(vec![
        RedisValue::Int(42),
        RedisValue::Int(1_700_000_000),
        RedisValue::Int(1234),
        RedisValue::Array(vec![bulk("SET"), bulk("k"), bulk("v")]),
        bulk("127.0.0.1:6379"),
        bulk("app"),
    ])]);
    assert_eq!(
        parse_slowlog_entries(&slow),
        serde_json::json!([{
            "id": 42,
            "timestamp": 1700000000,
            "durationMicros": 1234,
            "command": ["SET", "k", "v"],
            "clientAddr": "127.0.0.1:6379",
            "clientName": "app"
        }])
    );
    // 字段缺失的条目也保持结构稳定
    let partial = RedisValue::Array(vec![RedisValue::Array(vec![RedisValue::Int(1)])]);
    let parsed = parse_slowlog_entries(&partial);
    assert_eq!(parsed[0]["command"], serde_json::json!([]));
    assert_eq!(parsed[0]["durationMicros"], serde_json::json!(0));
    assert_eq!(
        parse_slowlog_entries(&RedisValue::Okay),
        serde_json::json!([])
    );
}
