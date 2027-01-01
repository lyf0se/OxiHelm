use super::*;

fn array_payload(elem_oid: u32, dims: &[i32], values: &[Option<Vec<u8>>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(dims.len() as i32).to_be_bytes());
    let has_null = if values.iter().any(Option::is_none) {
        1i32
    } else {
        0
    };
    out.extend_from_slice(&has_null.to_be_bytes());
    out.extend_from_slice(&elem_oid.to_be_bytes());
    for d in dims {
        out.extend_from_slice(&d.to_be_bytes());
        out.extend_from_slice(&1i32.to_be_bytes());
    }
    for v in values {
        match v {
            Some(bytes) => {
                out.extend_from_slice(&(bytes.len() as i32).to_be_bytes());
                out.extend_from_slice(bytes);
            }
            None => out.extend_from_slice(&(-1i32).to_be_bytes()),
        }
    }
    out
}

#[test]
fn test_decode_timetz_offsets_and_fraction() {
    let mut raw = Vec::new();
    raw.extend_from_slice(&((12 * 3600 + 30 * 60 + 45) * MICROS_PER_SEC + 500_000).to_be_bytes());
    raw.extend_from_slice(&(-28_800i32).to_be_bytes()); // UTC+08:00（以西为 -28800）
    assert_eq!(decode_timetz(&raw).unwrap(), "12:30:45.500+08:00");

    let mut india = Vec::new();
    india.extend_from_slice(&(9 * 3600 * MICROS_PER_SEC).to_be_bytes());
    india.extend_from_slice(&(-19_800i32).to_be_bytes()); // UTC+05:30
    assert_eq!(decode_timetz(&india).unwrap(), "09:00:00+05:30");

    let mut west = Vec::new();
    west.extend_from_slice(&(86_400 * MICROS_PER_SEC).to_be_bytes());
    west.extend_from_slice(&18_000i32.to_be_bytes()); // UTC-05:00
    assert_eq!(decode_timetz(&west).unwrap(), "24:00:00-05:00");

    let mut odd = Vec::new();
    odd.extend_from_slice(&0i64.to_be_bytes());
    odd.extend_from_slice(&(-(3600i32 + 2 * 60 + 3)).to_be_bytes());
    assert_eq!(decode_timetz(&odd).unwrap(), "00:00:00+01:02:03");

    assert_eq!(decode_timetz(&[0u8; 12]).unwrap(), "00:00:00+00:00");
    assert!(decode_timetz(&[0u8; 11]).is_none());
    let mut bad_zone = Vec::new();
    bad_zone.extend_from_slice(&0i64.to_be_bytes());
    bad_zone.extend_from_slice(&(-(25 * 3600i32)).to_be_bytes());
    assert!(decode_timetz(&bad_zone).is_none());
}

#[test]
fn test_decode_interval_parts_and_signs() {
    let make = |micros: i64, days: i32, months: i32| -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&micros.to_be_bytes());
        out.extend_from_slice(&days.to_be_bytes());
        out.extend_from_slice(&months.to_be_bytes());
        out
    };
    assert_eq!(
        decode_interval(&make(
            (4 * 3600 + 5 * 60 + 6) * MICROS_PER_SEC + 789_000,
            3,
            14
        ))
        .unwrap(),
        "1 year 2 mons 3 days 04:05:06.789"
    );
    assert_eq!(
        decode_interval(&make(0, 1, -13)).unwrap(),
        "-1 years -1 mons 1 day"
    );
    assert_eq!(
        decode_interval(&make(-1_500_000, 0, 0)).unwrap(),
        "-00:00:01.5"
    );
    assert_eq!(decode_interval(&make(0, 0, 0)).unwrap(), "00:00:00");
    assert_eq!(decode_interval(&make(0, 0, 1)).unwrap(), "1 mon");
    assert_eq!(
        decode_interval(&make(36 * 3600 * MICROS_PER_SEC, 0, 0)).unwrap(),
        "36:00:00"
    );
    assert!(decode_interval(&[0u8; 15]).is_none());
}

#[test]
fn test_decode_inet_ipv4_ipv6_and_prefix() {
    let v4 = [2u8, 24, 0, 4, 192, 168, 1, 10];
    assert_eq!(decode_inet(&v4, false).unwrap(), "192.168.1.10/24");
    let v4_full = [2u8, 32, 0, 4, 192, 168, 1, 10];
    assert_eq!(decode_inet(&v4_full, false).unwrap(), "192.168.1.10");
    assert_eq!(decode_inet(&v4_full, true).unwrap(), "192.168.1.10/32");
    let v4_cidr_flag = [2u8, 24, 1, 4, 10, 0, 0, 0];
    assert_eq!(decode_inet(&v4_cidr_flag, false).unwrap(), "10.0.0.0/24");

    let mut v6 = vec![3u8, 64, 0, 16];
    let addr: [u8; 16] = [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
    v6.extend_from_slice(&addr);
    assert_eq!(decode_inet(&v6, false).unwrap(), "2001:db8::1/64");
    let mut v6_full = vec![3u8, 128, 0, 16];
    v6_full.extend_from_slice(&[0u8; 15]);
    v6_full.push(1);
    assert_eq!(decode_inet(&v6_full, false).unwrap(), "::1");
    assert_eq!(decode_inet(&v6_full, true).unwrap(), "::1/128");

    assert!(decode_inet(&[2u8, 24, 0, 4, 1, 2], false).is_none());
    assert!(decode_inet(&[9u8, 24, 0, 4, 1, 2, 3, 4], false).is_none());
    assert!(decode_inet(&[2u8, 33, 0, 4, 1, 2, 3, 4], false).is_none());
}

#[test]
fn test_format_ipv6_rfc5952_compression() {
    let to_bytes =
        |groups: [u16; 8]| -> Vec<u8> { groups.iter().flat_map(|g| g.to_be_bytes()).collect() };
    assert_eq!(format_ipv6(&to_bytes([0; 8])).unwrap(), "::");
    assert_eq!(
        format_ipv6(&to_bytes([0xfe80, 0, 0, 0, 0, 0, 0, 1])).unwrap(),
        "fe80::1"
    );
    assert_eq!(
        format_ipv6(&to_bytes([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0])).unwrap(),
        "2001:db8::"
    );
    // 等长零段取最左；单个零组不压缩
    assert_eq!(
        format_ipv6(&to_bytes([0, 0, 1, 0, 0, 1, 1, 1])).unwrap(),
        "::1:0:0:1:1:1"
    );
    assert_eq!(
        format_ipv6(&to_bytes([1, 0, 1, 0, 1, 0, 1, 0])).unwrap(),
        "1:0:1:0:1:0:1:0"
    );
}

#[test]
fn test_decode_arrays_scalar_nested_null_and_malformed() {
    // 一维 int4 数组：[1, NULL, 3]
    let raw = array_payload(
        23,
        &[3],
        &[
            Some(1i32.to_be_bytes().to_vec()),
            None,
            Some(3i32.to_be_bytes().to_vec()),
        ],
    );
    assert_eq!(
        decode_array(&raw, 1007).unwrap(),
        serde_json::json!([1, null, 3])
    );

    // 空数组：ndim=0
    let empty = array_payload(23, &[], &[]);
    assert_eq!(decode_array(&empty, 1007).unwrap(), serde_json::json!([]));

    // 2x2 文本二维数组
    let text = array_payload(
        25,
        &[2, 2],
        &[
            Some(b"a".to_vec()),
            Some(b"b".to_vec()),
            Some(b"c".to_vec()),
            Some(b"d".to_vec()),
        ],
    );
    assert_eq!(
        decode_array(&text, 1009).unwrap(),
        serde_json::json!([["a", "b"], ["c", "d"]])
    );

    // int8 超安全整数以字符串保留
    let big = 1_864_293_847_261_923_456_i64.to_be_bytes().to_vec();
    let big_arr = array_payload(20, &[1], &[Some(big)]);
    assert_eq!(
        decode_array(&big_arr, 1016).unwrap(),
        serde_json::json!(["1864293847261923456"])
    );

    // uuid 数组
    let uuid_bytes: Vec<u8> = (0u8..16).collect();
    let uuid_arr = array_payload(2950, &[1], &[Some(uuid_bytes)]);
    assert_eq!(
        decode_array(&uuid_arr, 2951).unwrap(),
        serde_json::json!(["00010203-0405-0607-0809-0a0b0c0d0e0f"])
    );

    // 布尔 + 浮点 + 日期 + 时间戳数组元素
    let bool_arr = array_payload(16, &[2], &[Some(vec![1]), Some(vec![0])]);
    assert_eq!(
        decode_array(&bool_arr, 1000).unwrap(),
        serde_json::json!([true, false])
    );
    let date_arr = array_payload(1082, &[1], &[Some(0i32.to_be_bytes().to_vec())]);
    assert_eq!(
        decode_array(&date_arr, 1182).unwrap(),
        serde_json::json!(["2000-01-01"])
    );
    let ts_arr = array_payload(1114, &[1], &[Some(MICROS_PER_SEC.to_be_bytes().to_vec())]);
    assert_eq!(
        decode_array(&ts_arr, 1115).unwrap(),
        serde_json::json!(["2000-01-01 00:00:01"])
    );
    let tstz_arr = array_payload(1184, &[1], &[Some(MICROS_PER_SEC.to_be_bytes().to_vec())]);
    assert_eq!(
        decode_array(&tstz_arr, 1185).unwrap(),
        serde_json::json!(["2000-01-01T00:00:01+00:00"])
    );
    // numeric 42 的二进制：ndigits=1, weight=0, sign=0, dscale=0, digits=[42]
    let numeric_arr = array_payload(1700, &[1], &[Some(vec![0, 1, 0, 0, 0, 0, 0, 0, 0, 42])]);
    assert_eq!(
        decode_array(&numeric_arr, 1231).unwrap(),
        serde_json::json!(["42"])
    );

    // 截断 / 尾部多余字节 / 未知元素类型 → None 触发回落
    let truncated = &raw[..raw.len() - 2];
    assert!(decode_array(truncated, 1007).is_none());
    let mut trailing = raw.clone();
    trailing.push(0);
    assert!(decode_array(&trailing, 1007).is_none());
    let unknown = array_payload(99999, &[1], &[Some(vec![1])]);
    assert!(decode_array(&unknown, 1000).is_none());
    assert!(decode_array(&[0u8; 8], 1007).is_none());
}

#[test]
fn test_decode_scalar_edge_values() {
    assert_eq!(
        decode_scalar(114, br#"{"k":1}"#).unwrap(),
        serde_json::json!({"k": 1})
    );
    assert_eq!(
        decode_scalar(3802, b"\x01{\"k\":[1,2]}").unwrap(),
        serde_json::json!({"k": [1, 2]})
    );
    assert!(decode_scalar(3802, b"{\"k\":1}").is_none());
    assert!(decode_scalar(3802, b"\x01not-json").is_none());
    assert_eq!(
        decode_scalar(701, &f64::NAN.to_be_bytes()).unwrap(),
        JsonValue::String("NaN".into())
    );
    assert!(decode_scalar(23, &[1, 2, 3]).is_none());
    assert!(decode_scalar(1082, &i32::MAX.to_be_bytes()).is_none());
    assert!(decode_scalar(12345, b"x").is_none());
    assert_eq!(
        decode_scalar(18, b"x").unwrap(),
        JsonValue::String("x".into())
    );
    assert_eq!(
        decode_scalar(19, b"name").unwrap(),
        JsonValue::String("name".into())
    );
    assert!(decode_scalar(19, &[0xff, 0xfe]).is_none());
    assert_eq!(
        decode_scalar(17, &[1, 2, 3]).unwrap(),
        JsonValue::String("<BINARY 3 bytes>".into())
    );
    // timestamptz 微秒边界溢出 → None
    assert!(decode_scalar(1184, &i64::MAX.to_be_bytes()).is_none());
}
