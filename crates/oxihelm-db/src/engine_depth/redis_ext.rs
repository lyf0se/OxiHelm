//! Redis 深度扩展（迭代 C P1-7）：游标分页扫描、HSCAN/SSCAN 限长读取、Stream/RedisJSON 详情、
//! 批量删键 / 直接改 TTL / Slowlog 命令构造与解析。

use oxihelm_types::{ConnectionSummary, OxiError, OxiResult, RedisKeyEntry};
use redis::aio::MultiplexedConnection;
use redis::Value as RedisValue;
use serde_json::{Map as JsonMap, Value as JsonValue};

/// 单次 SCAN 返回的最大键数量。
const MAX_SCAN_LIMIT: usize = 200;
/// 单页扫描最多推进的 SCAN 轮数，防止超大库上空转阻塞；稀疏 MATCH 时允许跨多轮凑满一页。
const MAX_SCAN_ROUNDS: usize = 64;
/// 集合限长读取最多推进的 SCAN 轮数。
const MAX_COLLECTION_SCAN_ROUNDS: usize = 64;
/// HSCAN/SSCAN 的 COUNT 提示上限。
const SCAN_COUNT_HINT: usize = 100;
/// 单次批量删除的 DEL 参数上限。
const MAX_DEL_KEYS_PER_BATCH: usize = 512;
/// SLOWLOG 单次最大拉取条数。
const MAX_SLOWLOG_ITEMS: usize = 256;

fn value_to_text(value: &RedisValue) -> Option<String> {
    match value {
        RedisValue::BulkString(bytes) => String::from_utf8(bytes.clone()).ok(),
        RedisValue::SimpleString(text) => Some(text.clone()),
        RedisValue::Int(number) => Some(number.to_string()),
        RedisValue::Double(number) => Some(number.to_string()),
        RedisValue::Boolean(flag) => Some(if *flag { "1" } else { "0" }.to_string()),
        RedisValue::BigNumber(bytes) => String::from_utf8(bytes.clone()).ok(),
        RedisValue::VerbatimString { text, .. } => Some(text.clone()),
        RedisValue::Okay => Some("OK".to_string()),
        _ => None,
    }
}

fn value_to_bytes(value: &RedisValue) -> Vec<u8> {
    match value {
        RedisValue::BulkString(bytes) => bytes.clone(),
        RedisValue::VerbatimString { text, .. } => text.as_bytes().to_vec(),
        other => value_to_text(other).unwrap_or_default().into_bytes(),
    }
}

fn value_to_i64(value: &RedisValue) -> Option<i64> {
    match value {
        RedisValue::Int(number) => Some(*number),
        RedisValue::Double(number) => Some(*number as i64),
        other => value_to_text(other).and_then(|text| text.trim().parse::<i64>().ok()),
    }
}

/// 解析 `SCAN` / `HSCAN` / `SSCAN` 的统一二元响应：`[cursor, [items...]]`。
pub fn parse_scan_reply(reply: &RedisValue) -> Option<(u64, Vec<RedisValue>)> {
    let RedisValue::Array(parts) = reply else {
        return None;
    };
    if parts.len() != 2 {
        return None;
    }
    let cursor: u64 = value_to_text(&parts[0])?.trim().parse().ok()?;
    let items = match &parts[1] {
        RedisValue::Array(values) | RedisValue::Set(values) => values.clone(),
        RedisValue::Map(pairs) => pairs
            .iter()
            .flat_map(|(key, val)| [key.clone(), val.clone()])
            .collect(),
        _ => return None,
    };
    Some((cursor, items))
}

/// 将任意 RESP 值转为可展示文本：合法 UTF-8 直接返回；二进制/非文本值保留为
/// `<binary N bytes: hex...>` 形式，避免 Stream 字段值静默丢失。
fn stream_value_to_text(value: &RedisValue) -> String {
    if let Some(text) = value_to_text(value) {
        return text;
    }
    match value {
        RedisValue::BulkString(bytes) | RedisValue::BigNumber(bytes) => {
            format!("<binary {} bytes: {}>", bytes.len(), encode_hex(bytes))
        }
        RedisValue::Nil => String::new(),
        other => format!("<{other:?}>"),
    }
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// 解析 Stream `XREVRANGE` 响应为 `[{ id, fields: [[name, value], ...] }]`。
///
/// `fields` 使用有序 `[name, value]` 对数组：保留重复字段名的全部条目（对象 map 会覆盖同名键），
/// 二进制字段值转为 `<binary N bytes: hex>`，不再静默丢失。
pub fn parse_stream_entries(reply: &RedisValue) -> JsonValue {
    let RedisValue::Array(entries) = reply else {
        return JsonValue::Array(Vec::new());
    };
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let RedisValue::Array(parts) = entry else {
            continue;
        };
        let Some(id) = parts.first().and_then(value_to_text) else {
            continue;
        };
        let mut fields = Vec::new();
        if let Some(RedisValue::Array(pairs)) = parts.get(1) {
            let mut idx = 0;
            while idx + 1 < pairs.len() {
                let name = stream_value_to_text(&pairs[idx]);
                let val = stream_value_to_text(&pairs[idx + 1]);
                fields.push(JsonValue::Array(vec![
                    JsonValue::String(name),
                    JsonValue::String(val),
                ]));
                idx += 2;
            }
        }
        let mut object = JsonMap::new();
        object.insert("id".to_string(), JsonValue::String(id));
        object.insert("fields".to_string(), JsonValue::Array(fields));
        out.push(JsonValue::Object(object));
    }
    JsonValue::Array(out)
}

/// 解析 `SLOWLOG GET` 响应为结构化 JSON 数组。
pub fn parse_slowlog_entries(reply: &RedisValue) -> JsonValue {
    let RedisValue::Array(entries) = reply else {
        return JsonValue::Array(Vec::new());
    };
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let RedisValue::Array(parts) = entry else {
            continue;
        };
        let command: Vec<JsonValue> = match parts.get(3) {
            Some(RedisValue::Array(args)) => args
                .iter()
                .map(|arg| JsonValue::String(value_to_text(arg).unwrap_or_default()))
                .collect(),
            _ => Vec::new(),
        };
        let mut object = JsonMap::new();
        object.insert(
            "id".to_string(),
            JsonValue::from(parts.first().and_then(value_to_i64).unwrap_or(0)),
        );
        object.insert(
            "timestamp".to_string(),
            JsonValue::from(parts.get(1).and_then(value_to_i64).unwrap_or(0)),
        );
        object.insert(
            "durationMicros".to_string(),
            JsonValue::from(parts.get(2).and_then(value_to_i64).unwrap_or(0)),
        );
        object.insert("command".to_string(), JsonValue::Array(command));
        object.insert(
            "clientAddr".to_string(),
            JsonValue::String(parts.get(4).and_then(value_to_text).unwrap_or_default()),
        );
        object.insert(
            "clientName".to_string(),
            JsonValue::String(parts.get(5).and_then(value_to_text).unwrap_or_default()),
        );
        out.push(JsonValue::Object(object));
    }
    JsonValue::Array(out)
}

/// 构造直接修改 TTL 的 Redis 命令：正数秒 → `EXPIRE`；`-1` / `None` → `PERSIST`（永久）。
pub fn build_ttl_command(key: &str, expire_secs: Option<i64>) -> OxiResult<Vec<String>> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("Redis 键名不能为空".to_string()));
    }
    match expire_secs {
        Some(sec) if sec > 0 => Ok(vec![
            "EXPIRE".to_string(),
            trimmed.to_string(),
            sec.to_string(),
        ]),
        Some(-1) | None => Ok(vec!["PERSIST".to_string(), trimmed.to_string()]),
        Some(other) => Err(OxiError::Validation(format!(
            "TTL 参数无效（{other}）：正数表示过期秒数，-1 表示永久（PERSIST）"
        ))),
    }
}

/// 构造批量删键的 `DEL` 命令组：去除空白键并保序去重，按 `batch_size` 分批（上限 512）。
pub fn build_batch_delete_commands(
    keys: &[String],
    batch_size: usize,
) -> OxiResult<Vec<Vec<String>>> {
    let mut seen: Vec<String> = Vec::new();
    for key in keys {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !seen.iter().any(|existing| existing == trimmed) {
            seen.push(trimmed.to_string());
        }
    }
    if seen.is_empty() {
        return Err(OxiError::Validation("待删除键列表不能为空".to_string()));
    }
    let size = batch_size.clamp(1, MAX_DEL_KEYS_PER_BATCH);
    let mut commands = Vec::new();
    for chunk in seen.chunks(size) {
        let mut cmd = Vec::with_capacity(chunk.len() + 1);
        cmd.push("DEL".to_string());
        cmd.extend(chunk.iter().cloned());
        commands.push(cmd);
    }
    Ok(commands)
}

async fn run_token_command(
    conn: &mut MultiplexedConnection,
    tokens: &[String],
    context: &str,
) -> OxiResult<RedisValue> {
    let Some((first, rest)) = tokens.split_first() else {
        return Err(OxiError::Validation("Redis 命令不能为空".to_string()));
    };
    let mut cmd = redis::cmd(first);
    for arg in rest {
        cmd.arg(arg);
    }
    cmd.query_async(conn)
        .await
        .map_err(|e| OxiError::Execution(format!("{context}失败: {e}")))
}

/// 直接修改指定键的 TTL：`expire_secs > 0` 设置过期秒数，`-1`/`None` 永久；返回是否命中键。
pub async fn set_key_ttl(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    key: &str,
    expire_secs: Option<i64>,
) -> OxiResult<bool> {
    let tokens = build_ttl_command(key, expire_secs)?;
    let mut conn = crate::pool::acquire_redis_conn(conn_info, password).await?;
    let applied = run_token_command(&mut conn, &tokens, "更新 Redis TTL ").await?;
    Ok(value_to_i64(&applied).unwrap_or(0) > 0)
}

/// 批量删除 Redis 键（自动分批执行 `DEL`），返回实际删除的键总数。
pub async fn delete_keys(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    keys: &[String],
) -> OxiResult<u64> {
    let batches = build_batch_delete_commands(keys, 256)?;
    let mut conn = crate::pool::acquire_redis_conn(conn_info, password).await?;
    let mut removed: u64 = 0;
    for tokens in batches {
        let reply = run_token_command(&mut conn, &tokens, "批量删除 Redis 键").await?;
        removed += value_to_i64(&reply).unwrap_or(0).max(0) as u64;
    }
    Ok(removed)
}

/// 读取 `SLOWLOG GET` 最近 `count` 条慢日志（1–256 条）。
pub async fn fetch_slowlog(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    count: usize,
) -> OxiResult<JsonValue> {
    let count = count.clamp(1, MAX_SLOWLOG_ITEMS);
    let mut conn = crate::pool::acquire_redis_conn(conn_info, password).await?;
    let reply: RedisValue = redis::cmd("SLOWLOG")
        .arg("GET")
        .arg(count)
        .query_async(&mut conn)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Redis SLOWLOG 失败: {e}")))?;
    Ok(parse_slowlog_entries(&reply))
}

/// 将单轮 `SCAN` 批次去重合并进本页收集器，返回是否已达到页上限。
///
/// - 去重并保持首次出现顺序；
/// - 本页返回条数严格不超过 `limit`（且不超过 `MAX_SCAN_LIMIT` 硬上限），
///   避免单轮 `SCAN` 返回远超 `COUNT` 提示的整批键时突破每页上限；
/// - 若整批仍不足以凑满一页则返回 `false`，由调用方继续推进游标扫描下一轮。
pub(crate) fn merge_scan_batch(
    collected: &mut Vec<String>,
    batch: Vec<String>,
    limit: usize,
) -> bool {
    let cap = limit.clamp(1, MAX_SCAN_LIMIT);
    for key in batch {
        if collected.len() >= cap {
            break;
        }
        if !collected.contains(&key) {
            collected.push(key);
        }
    }
    collected.len() >= cap
}

/// 使用 `SCAN` 游标分页扫描键列表（`count` 为单页上限 1–200）。
///
/// 返回 `(entries, next_cursor)`：`next_cursor == 0` 表示扫描已遍历完毕；
/// 否则把 `next_cursor` 传回本函数即可继续加载下一页，避免一次性扫描超大库。
pub async fn scan_keys_page(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    pattern: &str,
    count: usize,
    cursor: u64,
) -> OxiResult<(Vec<RedisKeyEntry>, u64)> {
    let mut conn = crate::pool::acquire_redis_conn(conn_info, password).await?;
    let match_pat = if pattern.trim().is_empty() {
        "*"
    } else {
        pattern.trim()
    };
    let limit = count.clamp(1, MAX_SCAN_LIMIT);

    let mut cursor = cursor;
    let mut collected_keys: Vec<String> = Vec::new();
    for _ in 0..MAX_SCAN_ROUNDS {
        let (next_cursor, batch): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(match_pat)
            .arg("COUNT")
            .arg(limit)
            .query_async(&mut conn)
            .await
            .map_err(|e| OxiError::Execution(format!("Redis SCAN 失败: {e}")))?;

        let reached_page_cap = merge_scan_batch(&mut collected_keys, batch, limit);
        cursor = next_cursor;
        if cursor == 0 || reached_page_cap {
            break;
        }
    }

    collected_keys.sort();
    if collected_keys.is_empty() {
        return Ok((Vec::new(), cursor));
    }

    let mut pipe = redis::pipe();
    for key in &collected_keys {
        pipe.cmd("TYPE").arg(key).cmd("TTL").arg(key);
    }
    let meta: Vec<RedisValue> = pipe
        .query_async(&mut conn)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Redis 键元数据失败: {e}")))?;

    let mut entries = Vec::with_capacity(collected_keys.len());
    for (idx, key) in collected_keys.into_iter().enumerate() {
        let key_type = meta
            .get(idx * 2)
            .and_then(value_to_text)
            .unwrap_or_else(|| "unknown".to_string());
        let ttl_secs = meta.get(idx * 2 + 1).and_then(value_to_i64).unwrap_or(-2);
        entries.push(RedisKeyEntry {
            key,
            key_type,
            ttl_secs,
        });
    }
    Ok((entries, cursor))
}

async fn scan_collection_limited(
    conn: &mut MultiplexedConnection,
    command: &str,
    key: &str,
    limit: isize,
    pair_mode: bool,
) -> OxiResult<RedisValue> {
    let max_units = limit.max(1) as usize;
    let count_hint = max_units.clamp(10, SCAN_COUNT_HINT);
    let mut cursor: u64 = 0;
    let mut out: Vec<RedisValue> = Vec::new();
    let mut rounds = 0usize;
    loop {
        rounds += 1;
        let reply: RedisValue = redis::cmd(command)
            .arg(key)
            .arg(cursor)
            .arg("COUNT")
            .arg(count_hint)
            .query_async(conn)
            .await
            .map_err(|e| OxiError::Execution(format!("{command} 读取集合失败: {e}")))?;
        let (next, items) = parse_scan_reply(&reply)
            .ok_or_else(|| OxiError::Execution(format!("{command} 响应格式异常")))?;
        if pair_mode {
            let mut idx = 0;
            while idx + 1 < items.len() && out.len() / 2 < max_units {
                out.push(RedisValue::BulkString(value_to_bytes(&items[idx])));
                out.push(RedisValue::BulkString(value_to_bytes(&items[idx + 1])));
                idx += 2;
            }
        } else {
            for item in &items {
                if out.len() >= max_units {
                    break;
                }
                out.push(RedisValue::BulkString(value_to_bytes(item)));
            }
        }
        let units = if pair_mode { out.len() / 2 } else { out.len() };
        cursor = next;
        if cursor == 0 || units >= max_units || rounds >= MAX_COLLECTION_SCAN_ROUNDS {
            break;
        }
    }
    Ok(RedisValue::Array(out))
}

/// 用 `HSCAN` 限长读取 Hash 字段对（返回扁平 `[field, value, ...]`，兼容既有解码逻辑）。
pub(crate) async fn fetch_hash_limited(
    conn: &mut MultiplexedConnection,
    key: &str,
    limit: isize,
) -> OxiResult<RedisValue> {
    scan_collection_limited(conn, "HSCAN", key, limit, true).await
}

/// 用 `SSCAN` 限长读取 Set 成员（避免大集合上 `SMEMBERS` 阻塞）。
pub(crate) async fn fetch_set_limited(
    conn: &mut MultiplexedConnection,
    key: &str,
    limit: isize,
) -> OxiResult<RedisValue> {
    scan_collection_limited(conn, "SSCAN", key, limit, false).await
}

async fn fetch_stream_limited(
    conn: &mut MultiplexedConnection,
    key: &str,
    limit: isize,
) -> OxiResult<JsonValue> {
    let count = limit.max(1);
    let reply: RedisValue = redis::cmd("XREVRANGE")
        .arg(key)
        .arg("+")
        .arg("-")
        .arg("COUNT")
        .arg(count)
        .query_async(conn)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Stream 失败: {e}")))?;
    Ok(parse_stream_entries(&reply))
}

async fn fetch_json_value(conn: &mut MultiplexedConnection, key: &str) -> OxiResult<JsonValue> {
    let reply: RedisValue = redis::cmd("JSON.GET")
        .arg(key)
        .query_async(conn)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 RedisJSON 失败: {e}")))?;
    match &reply {
        RedisValue::Nil => Ok(JsonValue::Null),
        other => {
            let text = value_to_text(other).unwrap_or_default();
            Ok(serde_json::from_str::<JsonValue>(&text).unwrap_or(JsonValue::String(text)))
        }
    }
}

/// 读取 Stream / RedisJSON 键详情；模块缺失或命令失败时优雅降级为提示文本。
pub(crate) async fn fetch_extended_detail(
    conn: &mut MultiplexedConnection,
    key: &str,
    key_type: &str,
    limit: isize,
) -> (JsonValue, Option<String>, Option<JsonValue>) {
    match key_type {
        "stream" => match fetch_stream_limited(conn, key, limit).await {
            Ok(value) => (value, None, None),
            Err(err) => (
                JsonValue::String(format!("读取 Stream 失败: {err}")),
                None,
                None,
            ),
        },
        "ReJSON-RL" | "ReJSON" | "json" => match fetch_json_value(conn, key).await {
            Ok(value) => (value.clone(), Some("json".to_string()), Some(value)),
            Err(err) => (
                JsonValue::String(format!("当前 Redis 未加载 RedisJSON 模块或读取失败: {err}")),
                None,
                None,
            ),
        },
        other => (
            JsonValue::String(format!("暂不支持直接展开类型 `{other}`，请在命令区查询")),
            None,
            None,
        ),
    }
}

#[cfg(test)]
#[path = "../tests/engine_depth_redis_tests.rs"]
mod tests;
