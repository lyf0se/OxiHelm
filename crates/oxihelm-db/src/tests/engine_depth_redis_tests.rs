use super::*;
use crate::engine_depth::redis_scan::ScanPageBuilder;
use std::collections::HashSet;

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
            {"id": "1700000000000-0", "fields": [["user", "alice"], ["n", "2"]]}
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

#[test]
fn test_parse_stream_entries_preserves_duplicate_fields_and_binary_values() {
    // 重复字段名（Stream 允许同名字段重复出现）与非法 UTF-8 二进制值都不能静默丢失
    let stream = RedisValue::Array(vec![RedisValue::Array(vec![
        bulk("1-0"),
        RedisValue::Array(vec![
            bulk("tag"),
            bulk("first"),
            bulk("tag"),
            bulk("second"),
            bulk("blob"),
            RedisValue::BulkString(vec![0x00, 0xff, 0x10]),
        ]),
    ])]);
    assert_eq!(
        parse_stream_entries(&stream),
        serde_json::json!([
            {
                "id": "1-0",
                "fields": [
                    ["tag", "first"],
                    ["tag", "second"],
                    ["blob", "<binary 3 bytes: 00ff10>"]
                ]
            }
        ])
    );
}

#[test]
fn test_scan_page_preserves_overflow_keys_without_loss_across_pages() {
    // 单轮 SCAN 返回 350 个键（远超 count=10）：本页只返回 10 个，其余 340 个按返回游标暂存，
    // 后续以同一游标请求时逐页归还，最终所有 350 个键全部可取回，且每页严格不超过 10。
    let base = format!(
        "test-no-loss-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    );
    let all: Vec<String> = (0..350).map(|i| format!("k{i:03}")).collect();
    let mut builder = ScanPageBuilder::new(&base, 0, 10);
    assert!(builder.needs_round());
    assert_eq!(builder.query_cursor(), 0);
    builder.ingest_round(7, all.clone());
    let (first, mut cursor) = builder.finish();
    assert_eq!(first.len(), 10);
    assert_eq!(cursor, 7);

    let mut gathered: Vec<String> = first;
    let mut pages = 0usize;
    loop {
        let mut builder = ScanPageBuilder::new(&base, cursor, 10);
        if builder.needs_round() {
            // 暂存已排空：下一轮 SCAN 从游标 7 继续并返回结束游标 0
            assert_eq!(builder.query_cursor(), 7);
            builder.ingest_round(0, Vec::new());
            let (page, next) = builder.finish();
            assert!(page.is_empty());
            assert_eq!(next, 0);
            cursor = 0;
            break;
        }
        // 暂存未排空时必须使用原游标归还，不得推进游标
        let (page, next) = builder.finish();
        assert!(page.len() <= 10, "page too large: {}", page.len());
        assert_eq!(next, cursor);
        gathered.extend(page);
        pages += 1;
        assert!(pages < 50, "unexpected page loop");
    }
    assert_eq!(cursor, 0);
    assert_eq!(gathered.len(), 350, "暂存键不得丢失");
    let unique: HashSet<String> = gathered.iter().cloned().collect();
    assert_eq!(unique.len(), 350);
    for key in &all {
        assert!(unique.contains(key), "missing key {key}");
    }
    // 暂存队列已清空，可重复从 0 开始新一轮扫描
    let fresh = ScanPageBuilder::new(&base, 0, 10);
    assert!(fresh.needs_round());
    let _ = fresh.finish();
}

#[test]
fn test_scan_page_clamps_limit_and_handles_sparse_empty_rounds() {
    let base = format!(
        "test-clamp-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    );
    let batch: Vec<String> = (0..350).map(|i| format!("b{i:03}")).collect();
    // limit 超过 MAX_SCAN_LIMIT 时按 200 收敛，超出部分仍进入暂存
    let mut builder = ScanPageBuilder::new(&base, 0, 10_000);
    builder.ingest_round(9, batch.clone());
    let (page, cursor) = builder.finish();
    assert_eq!(page.len(), 200);
    assert_eq!(cursor, 9);
    let mut builder = ScanPageBuilder::new(&base, 9, 10_000);
    // 归还剩余 150 个暂存键后不足 200 上限：继续从游标 9 扫描，服务端返回结束游标 0
    assert!(builder.needs_round());
    assert_eq!(builder.query_cursor(), 9);
    builder.ingest_round(0, Vec::new());
    let (rest, done) = builder.finish();
    assert_eq!(rest.len(), 150);
    assert_eq!(done, 0);

    // 稀疏 MATCH：首轮空批次 + 非零游标继续推进，第二轮命中
    let sparse = format!("{base}-sparse");
    let mut builder = ScanPageBuilder::new(&sparse, 0, 10);
    builder.ingest_round(5, Vec::new());
    assert!(builder.needs_round(), "空批次 + 非零游标应继续扫描下一轮");
    assert_eq!(builder.query_cursor(), 5);
    builder.ingest_round(0, vec!["hit".to_owned()]);
    assert!(!builder.needs_round());
    let (page, cursor) = builder.finish();
    assert_eq!(page, vec!["hit".to_owned()]);
    assert_eq!(cursor, 0);

    // 连续空轮耗尽 MAX_SCAN_ROUNDS：返回空页 + 非零游标（前端可继续加载），不误报结束
    let always_empty = format!("{base}-empty");
    let mut builder = ScanPageBuilder::new(&always_empty, 0, 10);
    let mut next = 1u64;
    while builder.needs_round() {
        builder.ingest_round(next, Vec::new());
        next += 1;
    }
    let (page, cursor) = builder.finish();
    assert!(page.is_empty());
    assert!(cursor > 0);
}

#[test]
fn test_scan_page_final_batch_cursor_zero_does_not_lose_overflow_keys() {
    // 复审探针：单轮批次返回 350 键且服务端终页游标为 0，页上限 10。
    // 首屏只返回 10 键，游标不得为 0；利用返回的合成游标逐页取回剩余 340 键，最终所有 350 键可达，
    // 且借还暂存键期间绝不调用服务端 SCAN（不会用合成游标/0 误扫描）。
    let base = format!(
        "test-final-zero-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    );
    let all: Vec<String> = (0..350).map(|i| format!("z{i:03}")).collect();
    let mut builder = ScanPageBuilder::new(&base, 0, 10);
    assert!(builder.needs_round());
    builder.ingest_round(0, all.clone());
    let (first, mut cursor) = builder.finish();
    assert_eq!(first.len(), 10);
    assert_ne!(cursor, 0, "终页仍有溢出键时不得返回结束游标 0");

    let mut gathered: Vec<String> = first;
    let mut pages = 0usize;
    while cursor != 0 {
        let builder = ScanPageBuilder::new(&base, cursor, 10);
        assert!(
            !builder.needs_round(),
            "归还暂存键期间不得再向服务端发起 SCAN（cursor={cursor}）"
        );
        let (page, next) = builder.finish();
        assert!(page.len() <= 10, "page too large: {}", page.len());
        gathered.extend(page);
        cursor = next;
        pages += 1;
        assert!(pages <= 40, "unexpected page loop");
    }
    assert_eq!(pages, 34, "剩余 340 键应分 34 页归还");
    assert_eq!(gathered.len(), 350, "终页游标为 0 时暂存键不得丢失");
    let unique: HashSet<String> = gathered.iter().cloned().collect();
    assert_eq!(unique.len(), 350);
    for key in &all {
        assert!(unique.contains(key), "missing key {key}");
    }
    // 扫描真正结束后，新一轮从 cursor=0 开始应可正常发起 SCAN
    let mut fresh = ScanPageBuilder::new(&base, 0, 10);
    assert!(fresh.needs_round());
    fresh.ingest_round(0, vec!["only".to_owned()]);
    let (page, end) = fresh.finish();
    assert_eq!(page, vec!["only".to_owned()]);
    assert_eq!(end, 0);
}
