//! PostgreSQL 驱动单元测试（数值/二进制解码、协议细节）。

use super::*;
use crate::engine_depth::pg_types::decode_pg_numeric;
use crate::postgres_cells::safe_i64_to_json;
use chrono::Utc;
use oxihelm_types::{ConnectionKind, EnvironmentTag};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn build_pg_numeric(ndigits: &[i16], weight: i16, sign: u16, dscale: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + ndigits.len() * 2);
    out.extend_from_slice(&(ndigits.len() as u16).to_be_bytes());
    out.extend_from_slice(&weight.to_be_bytes());
    out.extend_from_slice(&sign.to_be_bytes());
    out.extend_from_slice(&dscale.to_be_bytes());
    for d in ndigits {
        out.extend_from_slice(&d.to_be_bytes());
    }
    out
}

#[test]
fn test_decode_pg_numeric_and_safe_bigint() {
    // 12345.60 -> groups [1, 2345, 6000], weight=1, pos, dscale=2
    assert_eq!(
        decode_pg_numeric(&build_pg_numeric(&[1, 2345, 6000], 1, 0x0000, 2)),
        "12345.60"
    );
    // -0.0050 -> groups [50], weight=-1, neg, dscale=4
    assert_eq!(
        decode_pg_numeric(&build_pg_numeric(&[50], -1, 0x4000, 4)),
        "-0.0050"
    );
    // 0.00 -> groups [], weight=0, pos, dscale=2
    assert_eq!(
        decode_pg_numeric(&build_pg_numeric(&[], 0, 0x0000, 2)),
        "0.00"
    );
    // 42 -> groups [42], weight=0, pos, dscale=0
    assert_eq!(
        decode_pg_numeric(&build_pg_numeric(&[42], 0, 0x0000, 0)),
        "42"
    );
    // NaN
    assert_eq!(
        decode_pg_numeric(&build_pg_numeric(&[], 0, 0xC000, 0)),
        "NaN"
    );
    // 雪花 ID 安全整数边界
    assert_eq!(
        safe_i64_to_json(9_007_199_254_740_991),
        json!(9_007_199_254_740_991_i64)
    );
    assert_eq!(
        safe_i64_to_json(1_864_293_847_261_923_456),
        json!("1864293847261923456")
    );
}

async fn read_be_u32<R: AsyncReadExt + Unpin>(r: &mut R) -> u32 {
    let mut buf = [0u8; 4];
    r.read_exact(&mut buf).await.unwrap();
    u32::from_be_bytes(buf)
}

async fn write_pg_msg<W: AsyncWriteExt + Unpin>(w: &mut W, tag: u8, payload: &[u8]) {
    w.write_u8(tag).await.unwrap();
    w.write_u32((payload.len() + 4) as u32).await.unwrap();
    w.write_all(payload).await.unwrap();
}

fn build_row_desc(cols: &[(&str, i32, i16, i16)]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(cols.len() as i16).to_be_bytes());
    for (name, oid, typlen, format) in cols {
        out.extend_from_slice(name.as_bytes());
        out.push(0);
        out.extend_from_slice(&0i32.to_be_bytes()); // table oid
        out.extend_from_slice(&0i16.to_be_bytes()); // attnum
        out.extend_from_slice(&oid.to_be_bytes());
        out.extend_from_slice(&typlen.to_be_bytes());
        out.extend_from_slice(&(-1i32).to_be_bytes()); // typmod
        out.extend_from_slice(&format.to_be_bytes());
    }
    out
}

fn build_data_row(fields: &[Option<&[u8]>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(fields.len() as i16).to_be_bytes());
    for f in fields {
        match f {
            Some(bytes) => {
                out.extend_from_slice(&(bytes.len() as i32).to_be_bytes());
                out.extend_from_slice(bytes);
            }
            None => out.extend_from_slice(&(-1i32).to_be_bytes()),
        }
    }
    out
}

#[tokio::test]
async fn test_postgres_wire_protocol_loopback_roundtrip() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server = tokio::spawn(async move {
        for conn_idx in 0..2 {
            let (mut sock, _) = listener.accept().await.unwrap();

            // 处理可选 SSLRequest（80877103）-> 回复 'N' 回落明文
            let first_len = read_be_u32(&mut sock).await;
            let code = read_be_u32(&mut sock).await;
            if first_len == 8 && code == 80_877_103 {
                sock.write_u8(b'N').await.unwrap();
                let startup_len = read_be_u32(&mut sock).await as usize;
                let mut rest = vec![0u8; startup_len - 4];
                sock.read_exact(&mut rest).await.unwrap();
            } else {
                let mut rest = vec![0u8; first_len as usize - 8];
                sock.read_exact(&mut rest).await.unwrap();
            }

            // AuthenticationOk + ReadyForQuery
            write_pg_msg(&mut sock, b'R', &0i32.to_be_bytes()).await;
            write_pg_msg(&mut sock, b'Z', b"I").await;

            // 读取客户端 Extended Query 消息直到 Sync('S')
            let mut seen_sync = false;
            while !seen_sync {
                let Ok(tag) = sock.read_u8().await else {
                    break;
                };
                let len = read_be_u32(&mut sock).await as usize;
                let mut body = vec![0u8; len - 4];
                sock.read_exact(&mut body).await.unwrap();
                if tag == b'S' {
                    seen_sync = true;
                }
            }

            if conn_idx == 0 {
                // 响应 test_connection 的 SELECT version()
                write_pg_msg(&mut sock, b'1', &[]).await; // ParseComplete
                write_pg_msg(&mut sock, b't', &0i16.to_be_bytes()).await; // ParameterDescription
                write_pg_msg(&mut sock, b'T', &build_row_desc(&[("version", 25, -1, 0)])).await;
                write_pg_msg(&mut sock, b'Z', b"I").await;

                // 第二轮 Bind/Execute/Sync
                let mut done = false;
                while !done {
                    let tag = sock.read_u8().await.unwrap();
                    let len = read_be_u32(&mut sock).await as usize;
                    let mut body = vec![0u8; len - 4];
                    sock.read_exact(&mut body).await.unwrap();
                    if tag == b'S' {
                        done = true;
                    }
                }
                write_pg_msg(&mut sock, b'2', &[]).await; // BindComplete
                write_pg_msg(
                    &mut sock,
                    b'D',
                    &build_data_row(&[Some(b"PostgreSQL 17.2 (OxiHelm Mock)")]),
                )
                .await;
                write_pg_msg(&mut sock, b'C', b"SELECT 1\0").await;
                write_pg_msg(&mut sock, b'Z', b"I").await;
            } else {
                // 响应 execute_query 的多类型二进制结果行
                write_pg_msg(&mut sock, b'1', &[]).await;
                write_pg_msg(&mut sock, b't', &0i16.to_be_bytes()).await;
                write_pg_msg(
                    &mut sock,
                    b'T',
                    &build_row_desc(&[
                        ("id", 23, 4, 0),
                        ("big_id", 20, 8, 0),
                        ("ok", 16, 1, 0),
                        ("note", 25, -1, 0),
                        ("timetz", 1266, 12, 0),
                        ("interval", 1186, 16, 0),
                        ("inet", 869, -1, 0),
                        ("cidr", 650, -1, 0),
                        ("tags", 1009, -1, 0),
                        ("nums", 1007, -1, 0),
                        ("tstz", 1184, 8, 0),
                    ]),
                )
                .await;
                write_pg_msg(&mut sock, b'Z', b"I").await;

                let mut done = false;
                while !done {
                    let tag = sock.read_u8().await.unwrap();
                    let len = read_be_u32(&mut sock).await as usize;
                    let mut body = vec![0u8; len - 4];
                    sock.read_exact(&mut body).await.unwrap();
                    if tag == b'S' {
                        done = true;
                    }
                }
                write_pg_msg(&mut sock, b'2', &[]).await;
                let big = 1_864_293_847_261_923_456_i64.to_be_bytes();
                let mut timetz = Vec::new();
                timetz.extend_from_slice(
                    &((12 * 3600 + 30 * 60 + 45) * 1_000_000i64 + 500_000).to_be_bytes(),
                );
                timetz.extend_from_slice(&(-28_800i32).to_be_bytes());
                let mut interval = Vec::new();
                interval.extend_from_slice(
                    &((4 * 3600 + 5 * 60 + 6) * 1_000_000i64 + 789_000).to_be_bytes(),
                );
                interval.extend_from_slice(&3i32.to_be_bytes());
                interval.extend_from_slice(&14i32.to_be_bytes());
                let inet = [2u8, 24, 0, 4, 192, 168, 1, 10];
                let cidr = [2u8, 24, 0, 4, 10, 0, 0, 0];
                // text[] = ['a', NULL]
                let mut tags = Vec::new();
                tags.extend_from_slice(&1i32.to_be_bytes());
                tags.extend_from_slice(&1i32.to_be_bytes());
                tags.extend_from_slice(&25u32.to_be_bytes());
                tags.extend_from_slice(&2i32.to_be_bytes());
                tags.extend_from_slice(&1i32.to_be_bytes());
                tags.extend_from_slice(&1i32.to_be_bytes());
                tags.push(b'a');
                tags.extend_from_slice(&(-1i32).to_be_bytes());
                // int4[] = [1, 2, 3]
                let mut nums = Vec::new();
                nums.extend_from_slice(&1i32.to_be_bytes());
                nums.extend_from_slice(&0i32.to_be_bytes());
                nums.extend_from_slice(&23u32.to_be_bytes());
                nums.extend_from_slice(&3i32.to_be_bytes());
                nums.extend_from_slice(&1i32.to_be_bytes());
                for n in 1i32..=3 {
                    nums.extend_from_slice(&4i32.to_be_bytes());
                    nums.extend_from_slice(&n.to_be_bytes());
                }
                let tstz = 0i64.to_be_bytes();
                write_pg_msg(
                    &mut sock,
                    b'D',
                    &build_data_row(&[
                        Some(&42i32.to_be_bytes()),
                        Some(&big),
                        Some(&[1u8]),
                        None,
                        Some(&timetz),
                        Some(&interval),
                        Some(&inet),
                        Some(&cidr),
                        Some(&tags),
                        Some(&nums),
                        Some(&tstz),
                    ]),
                )
                .await;
                write_pg_msg(&mut sock, b'C', b"SELECT 1\0").await;
                write_pg_msg(&mut sock, b'Z', b"I").await;
            }
        }
    });

    let conn = ConnectionSummary {
        id: "pg-mock".to_string(),
        name: "本地Mock PG".to_string(),
        kind: ConnectionKind::Postgres,
        env: EnvironmentTag::Dev,
        host: "127.0.0.1".to_string(),
        port: addr.port(),
        username: Some("postgres".to_string()),
        database: Some("app".to_string()),
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: false,
        created_at: Utc::now(),
        updated_at: Utc::now(),
    };

    let ping = test_connection(&conn, None).await.unwrap();
    assert!(ping.ok);
    assert!(ping.server_version.contains("PostgreSQL 17.2"));

    let res = execute_query(&conn, None, None, "SELECT id, big_id, ok, note FROM demo")
        .await
        .unwrap();
    assert_eq!(
        res.columns,
        vec![
            "id".to_string(),
            "big_id".to_string(),
            "ok".to_string(),
            "note".to_string(),
            "timetz".to_string(),
            "interval".to_string(),
            "inet".to_string(),
            "cidr".to_string(),
            "tags".to_string(),
            "nums".to_string(),
            "tstz".to_string(),
        ]
    );
    assert_eq!(res.rows.len(), 1);
    assert_eq!(res.rows[0][0], json!(42));
    assert_eq!(res.rows[0][1], json!("1864293847261923456"));
    assert_eq!(res.rows[0][2], json!(true));
    assert!(res.rows[0][3].is_null());
    assert_eq!(res.rows[0][4], json!("12:30:45.500+08:00"));
    assert_eq!(res.rows[0][5], json!("1 year 2 mons 3 days 04:05:06.789"));
    assert_eq!(res.rows[0][6], json!("192.168.1.10/24"));
    assert_eq!(res.rows[0][7], json!("10.0.0.0/24"));
    assert_eq!(res.rows[0][8], json!(["a", null]));
    assert_eq!(res.rows[0][9], json!([1, 2, 3]));
    assert_eq!(res.rows[0][10], json!("2000-01-01T00:00:00+00:00"));

    // 驱动 1-based 错误位置保留在消息中（前端 sqlErrorLocation 解析 `位置: N`）
    let original = tokio_postgres::error::ErrorPosition::Original(18);
    assert_eq!(
        format_pg_error_message("42601", "syntax error", None, Some(&original)),
        "[42601] syntax error（位置: 18）"
    );
    assert_eq!(
        format_pg_error_message(
            "23505",
            "duplicate key",
            Some("Key (id)=(1)"),
            Some(&original)
        ),
        "[23505] duplicate key（Key (id)=(1)）（位置: 18）"
    );
    let internal = tokio_postgres::error::ErrorPosition::Internal {
        position: 7,
        query: "SELECT 1".to_string(),
    };
    assert_eq!(
        format_pg_error_message("42601", "syntax error", None, Some(&internal)),
        "[42601] syntax error"
    );
    assert_eq!(
        format_pg_error_message("42P01", "relation does not exist", None, None),
        "[42P01] relation does not exist"
    );

    server.await.unwrap();
}
