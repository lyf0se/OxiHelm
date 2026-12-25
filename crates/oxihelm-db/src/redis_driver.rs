//! Redis 异步驱动（基于 `redis` + Tokio + 系统 native-tls）。
//!
//! 使用 `ConnectionInfo` + `RedisConnectionInfo` 构造连接，避免密码含 `@:/?#` 等特殊字符引发 URL 解析异常。

use std::time::Instant;

use oxihelm_types::{
    ConnectionSummary, DbTestResult, OxiError, OxiResult, RedisCommandResult, RedisKeyDetail,
    RedisKeyEntry,
};
use redis::aio::MultiplexedConnection;
use redis::Value as RedisValue;
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::pool::acquire_redis_conn;

/// 单次键空间扫描上限。
const MAX_SCAN_LIMIT: usize = 200;
/// 集合类键值详情最大返回元素数量。
const MAX_COLLECTION_ITEMS: isize = 200;

/// 从连接复用缓存获取 Redis 异步多路复用连接（复用前自动 PING 探活）。
async fn open_conn(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<MultiplexedConnection> {
    acquire_redis_conn(conn_info, password).await
}

/// 测试 Redis 连通性并尝试提取 `redis_version`。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
) -> OxiResult<DbTestResult> {
    let start = Instant::now();
    let mut conn = open_conn(conn_info, password).await?;
    let pong: String = redis::cmd("PING")
        .query_async(&mut conn)
        .await
        .map_err(|e| OxiError::Execution(format!("Redis PING 失败: {e}")))?;

    let info_text: String = redis::cmd("INFO")
        .arg("server")
        .query_async(&mut conn)
        .await
        .unwrap_or_default();
    let version = info_text
        .lines()
        .find_map(|line| line.strip_prefix("redis_version:"))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| pong.clone());

    let elapsed_ms = start.elapsed().as_millis() as u64;
    Ok(DbTestResult {
        ok: true,
        server_version: version.clone(),
        elapsed_ms,
        message: format!("连接成功（{pong}），Redis 版本 {version}"),
    })
}

/// 使用 `SCAN` 游标安全扫描键列表，并批量读取每个键的类型与 TTL。
pub async fn scan_keys(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    pattern: &str,
    count: usize,
) -> OxiResult<Vec<RedisKeyEntry>> {
    let mut conn = open_conn(conn_info, password).await?;
    let match_pat = if pattern.trim().is_empty() {
        "*"
    } else {
        pattern.trim()
    };
    let limit = count.clamp(1, MAX_SCAN_LIMIT);

    // 限制扫描轮数，防止在超大库上死循环阻塞
    let mut cursor: u64 = 0;
    let mut collected_keys: Vec<String> = Vec::new();
    for _ in 0..8 {
        let (next_cursor, batch): (u64, Vec<String>) = redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(match_pat)
            .arg("COUNT")
            .arg(limit)
            .query_async(&mut conn)
            .await
            .map_err(|e| OxiError::Execution(format!("Redis SCAN 失败: {e}")))?;

        for k in batch {
            if !collected_keys.contains(&k) {
                collected_keys.push(k);
                if collected_keys.len() >= limit {
                    break;
                }
            }
        }
        cursor = next_cursor;
        if cursor == 0 || collected_keys.len() >= limit {
            break;
        }
    }

    collected_keys.sort();
    if collected_keys.is_empty() {
        return Ok(vec![]);
    }

    let mut pipe = redis::pipe();
    for k in &collected_keys {
        pipe.cmd("TYPE").arg(k).cmd("TTL").arg(k);
    }
    let meta: Vec<RedisValue> = pipe
        .query_async(&mut conn)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Redis 键元数据失败: {e}")))?;

    let mut entries = Vec::with_capacity(collected_keys.len());
    for (idx, key) in collected_keys.into_iter().enumerate() {
        let key_type = meta
            .get(idx * 2)
            .map(redis_val_to_plain_string)
            .unwrap_or_else(|| "unknown".to_string());
        let ttl_secs = meta
            .get(idx * 2 + 1)
            .and_then(|v| match v {
                RedisValue::Int(i) => Some(*i),
                _ => None,
            })
            .unwrap_or(-2);
        entries.push(RedisKeyEntry {
            key,
            key_type,
            ttl_secs,
        });
    }
    Ok(entries)
}

/// 读取单个 Redis 键的完整详情（大集合自动限制返回前 200 项）。
pub async fn get_key_detail(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    key: &str,
) -> OxiResult<RedisKeyDetail> {
    let mut conn = open_conn(conn_info, password).await?;
    let key_type: String = redis::cmd("TYPE")
        .arg(key)
        .query_async(&mut conn)
        .await
        .map_err(|e| OxiError::Execution(format!("读取键类型失败: {e}")))?;
    let ttl_secs: i64 = redis::cmd("TTL")
        .arg(key)
        .query_async(&mut conn)
        .await
        .unwrap_or(-2);

    let mut value_format: Option<String> = None;
    let mut decoded_value: Option<JsonValue> = None;
    let mut hex_dump: Option<String> = None;

    let value: JsonValue = match key_type.as_str() {
        "string" => {
            let v: RedisValue = redis::cmd("GET")
                .arg(key)
                .query_async(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("读取 String 失败: {e}")))?;
            if let RedisValue::BulkString(bytes) = &v {
                let (fmt, decoded, hex) = inspect_raw_string_bytes(bytes);
                value_format = Some(fmt);
                decoded_value = decoded;
                hex_dump = Some(hex);
            }
            redis_val_to_json(&v)
        }
        "hash" => {
            let v: RedisValue = redis::cmd("HGETALL")
                .arg(key)
                .query_async(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("读取 Hash 失败: {e}")))?;
            if let Some((fmt, decoded)) = decode_collection_if_encoded(&v, true) {
                value_format = Some(fmt);
                decoded_value = Some(decoded);
            }
            redis_flat_pairs_to_object(&v)
        }
        "list" => {
            let v: RedisValue = redis::cmd("LRANGE")
                .arg(key)
                .arg(0)
                .arg(MAX_COLLECTION_ITEMS - 1)
                .query_async(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("读取 List 失败: {e}")))?;
            if let Some((fmt, decoded)) = decode_collection_if_encoded(&v, false) {
                value_format = Some(fmt);
                decoded_value = Some(decoded);
            }
            redis_val_to_json(&v)
        }
        "set" => {
            let v: RedisValue = redis::cmd("SMEMBERS")
                .arg(key)
                .query_async(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("读取 Set 失败: {e}")))?;
            if let Some((fmt, decoded)) = decode_collection_if_encoded(&v, false) {
                value_format = Some(fmt);
                decoded_value = Some(decoded);
            }
            redis_val_to_json(&v)
        }
        "zset" => {
            let v: RedisValue = redis::cmd("ZRANGE")
                .arg(key)
                .arg(0)
                .arg(MAX_COLLECTION_ITEMS - 1)
                .arg("WITHSCORES")
                .query_async(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("读取 ZSet 失败: {e}")))?;
            if let Some((fmt, decoded)) = decode_collection_if_encoded(&v, false) {
                value_format = Some(fmt);
                decoded_value = Some(decoded);
            }
            redis_val_to_json(&v)
        }
        "none" => JsonValue::Null,
        other => JsonValue::String(format!("暂不支持直接展开类型 `{other}`，请在命令区查询")),
    };

    Ok(RedisKeyDetail {
        key: key.to_string(),
        key_type,
        ttl_secs,
        value,
        value_format,
        decoded_value,
        hex_dump,
    })
}

/// 执行单条或多条 Redis 原生命令（支持引号包裹参数、多行顺序执行与注释行过滤）。
pub async fn execute_command(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    raw_cmd: &str,
) -> OxiResult<RedisCommandResult> {
    let commands = split_redis_commands(raw_cmd)?;
    if commands.is_empty() {
        return Err(OxiError::Validation("Redis 命令不能为空".to_string()));
    }

    let start = Instant::now();
    let mut conn = open_conn(conn_info, password).await?;

    if commands.len() == 1 {
        let (_, args) = &commands[0];
        let Some((first, rest)) = args.split_first() else {
            return Err(OxiError::Validation("Redis 命令不能为空".to_string()));
        };
        let mut cmd = redis::cmd(first);
        for arg in rest {
            cmd.arg(arg);
        }
        let val: RedisValue = cmd
            .query_async(&mut conn)
            .await
            .map_err(|e| OxiError::Execution(format!("Redis 命令执行失败: {e}")))?;

        return Ok(RedisCommandResult {
            output: redis_val_to_json(&val),
            elapsed_ms: start.elapsed().as_millis() as u64,
        });
    }

    let mut results = Vec::with_capacity(commands.len());
    for (idx, (line, args)) in commands.iter().enumerate() {
        let Some((first, rest)) = args.split_first() else {
            continue;
        };
        let mut cmd = redis::cmd(first);
        for arg in rest {
            cmd.arg(arg);
        }
        let val: RedisValue = cmd.query_async(&mut conn).await.map_err(|e| {
            OxiError::Execution(format!(
                "第 {} 条 Redis 命令 ({line}) 执行失败: {e}",
                idx + 1
            ))
        })?;
        results.push(serde_json::json!({
            "command": line,
            "result": redis_val_to_json(&val),
        }));
    }

    Ok(RedisCommandResult {
        output: JsonValue::Array(results),
        elapsed_ms: start.elapsed().as_millis() as u64,
    })
}

/// 按引号感知切分多行 Redis 命令，跳过空白与 `#` / `//` 注释行。
pub fn split_redis_commands(raw: &str) -> OxiResult<Vec<(String, Vec<String>)>> {
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut in_quote: Option<char> = None;
    let mut escaped = false;

    for ch in raw.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        match in_quote {
            Some(q) => {
                current.push(ch);
                if ch == '\\' {
                    escaped = true;
                } else if ch == q {
                    in_quote = None;
                }
            }
            None => {
                if ch == '\n' {
                    lines.push(std::mem::take(&mut current));
                } else if ch == '\r' {
                    continue;
                } else {
                    if ch == '\'' || ch == '"' {
                        in_quote = Some(ch);
                    } else if ch == '\\' {
                        escaped = true;
                    }
                    current.push(ch);
                }
            }
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }

    let mut commands = Vec::new();
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("//") {
            continue;
        }
        let args = tokenize_redis_command(trimmed)?;
        if !args.is_empty() {
            commands.push((trimmed.to_string(), args));
        }
    }
    Ok(commands)
}

/// 支持单双引号与反斜杠转义的 Redis 命令分词器。
pub fn tokenize_redis_command(input: &str) -> OxiResult<Vec<String>> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quote: Option<char> = None;
    let mut chars = input.trim().chars().peekable();
    let mut token_started = false;

    while let Some(ch) = chars.next() {
        match in_quote {
            Some(q) => {
                if ch == '\\' {
                    if let Some(next) = chars.next() {
                        match next {
                            'n' => current.push('\n'),
                            'r' => current.push('\r'),
                            't' => current.push('\t'),
                            other => current.push(other),
                        }
                    } else {
                        return Err(OxiError::Validation(
                            "命令末尾存在未闭合的转义符".to_string(),
                        ));
                    }
                } else if ch == q {
                    in_quote = None;
                } else {
                    current.push(ch);
                }
            }
            None => {
                if ch.is_whitespace() {
                    if token_started {
                        tokens.push(std::mem::take(&mut current));
                        token_started = false;
                    }
                } else if ch == '\'' || ch == '"' {
                    in_quote = Some(ch);
                    token_started = true;
                } else if ch == '\\' {
                    token_started = true;
                    if let Some(next) = chars.next() {
                        current.push(next);
                    } else {
                        return Err(OxiError::Validation(
                            "命令末尾存在未闭合的转义符".to_string(),
                        ));
                    }
                } else {
                    token_started = true;
                    current.push(ch);
                }
            }
        }
    }

    if in_quote.is_some() {
        return Err(OxiError::Validation(
            "Redis 命令存在未闭合的引号".to_string(),
        ));
    }
    if token_started {
        tokens.push(current);
    }
    Ok(tokens)
}

/// 探测原始 Redis String 字节的编码格式，并生成结构化解码结果与 Hex 转储。
fn inspect_raw_string_bytes(bytes: &[u8]) -> (String, Option<JsonValue>, String) {
    let hex = crate::java_ser::format_hex_dump(bytes, 4096);
    if crate::java_ser::is_java_serialized(bytes) {
        let decoded = match crate::java_ser::decode_java_serialized(bytes) {
            Ok(val) => Some(val),
            Err(err) => Some(serde_json::json!({
                "@format": "java_serialized",
                "@warning": err,
            })),
        };
        return ("java_serialized".to_string(), decoded, hex);
    }
    if crate::java_ser::is_clean_utf8_text(bytes) {
        let trimmed = std::str::from_utf8(bytes).unwrap_or("").trim();
        if (trimmed.starts_with('{') && trimmed.ends_with('}'))
            || (trimmed.starts_with('[') && trimmed.ends_with(']'))
        {
            if let Ok(parsed) = serde_json::from_str::<JsonValue>(trimmed) {
                return ("json".to_string(), Some(parsed), hex);
            }
        }
        return ("text".to_string(), None, hex);
    }
    ("binary".to_string(), None, hex)
}

/// 尝试将集合（Hash/List/Set/ZSet）中的 Java 序列化或 JSON 字符串元素自动解码。
fn decode_collection_if_encoded(v: &RedisValue, is_hash: bool) -> Option<(String, JsonValue)> {
    let mut saw_java = false;
    let mut saw_json = false;

    let mut decode_item = |item: &RedisValue| -> JsonValue {
        if let RedisValue::BulkString(bytes) = item {
            if crate::java_ser::is_java_serialized(bytes) {
                saw_java = true;
                return crate::java_ser::decode_java_serialized(bytes).unwrap_or_else(|err| {
                    serde_json::json!({
                        "@format": "java_serialized",
                        "@warning": err,
                    })
                });
            }
            if crate::java_ser::is_clean_utf8_text(bytes) {
                let trimmed = std::str::from_utf8(bytes).unwrap_or("").trim();
                if (trimmed.starts_with('{') && trimmed.ends_with('}'))
                    || (trimmed.starts_with('[') && trimmed.ends_with(']'))
                {
                    if let Ok(parsed) = serde_json::from_str::<JsonValue>(trimmed) {
                        saw_json = true;
                        return parsed;
                    }
                }
            }
        }
        redis_val_to_json(item)
    };

    let decoded = if is_hash {
        match v {
            RedisValue::Array(items) => {
                let mut map = JsonMap::new();
                let mut iter = items.iter();
                while let (Some(k), Some(val)) = (iter.next(), iter.next()) {
                    map.insert(redis_val_to_plain_string(k), decode_item(val));
                }
                JsonValue::Object(map)
            }
            RedisValue::Map(pairs) => {
                let mut map = JsonMap::new();
                for (k, val) in pairs {
                    map.insert(redis_val_to_plain_string(k), decode_item(val));
                }
                JsonValue::Object(map)
            }
            other => decode_item(other),
        }
    } else {
        match v {
            RedisValue::Array(items)
            | RedisValue::Set(items)
            | RedisValue::Push { data: items, .. } => {
                JsonValue::Array(items.iter().map(&mut decode_item).collect())
            }
            other => decode_item(other),
        }
    };

    if saw_java {
        Some(("java_serialized".to_string(), decoded))
    } else if saw_json {
        Some(("json".to_string(), decoded))
    } else {
        None
    }
}

fn redis_val_to_plain_string(v: &RedisValue) -> String {
    match v {
        RedisValue::SimpleString(s) => s.clone(),
        RedisValue::BulkString(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        RedisValue::Int(i) => i.to_string(),
        RedisValue::Okay => "OK".to_string(),
        RedisValue::Nil => "nil".to_string(),
        other => format!("{other:?}"),
    }
}

fn redis_flat_pairs_to_object(v: &RedisValue) -> JsonValue {
    match v {
        RedisValue::Array(items) => {
            let mut map = JsonMap::new();
            let mut iter = items.iter();
            while let (Some(k), Some(val)) = (iter.next(), iter.next()) {
                map.insert(redis_val_to_plain_string(k), redis_val_to_json(val));
            }
            JsonValue::Object(map)
        }
        RedisValue::Map(pairs) => {
            let mut map = JsonMap::new();
            for (k, val) in pairs {
                map.insert(redis_val_to_plain_string(k), redis_val_to_json(val));
            }
            JsonValue::Object(map)
        }
        other => redis_val_to_json(other),
    }
}

fn redis_val_to_json(v: &RedisValue) -> JsonValue {
    match v {
        RedisValue::Nil => JsonValue::Null,
        RedisValue::Int(i) => JsonValue::from(*i),
        RedisValue::Double(f) => serde_json::Number::from_f64(*f)
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        RedisValue::Boolean(b) => JsonValue::Bool(*b),
        RedisValue::Okay => JsonValue::String("OK".to_string()),
        RedisValue::SimpleString(s) => JsonValue::String(s.clone()),
        RedisValue::BulkString(bytes) => {
            JsonValue::String(String::from_utf8_lossy(bytes).into_owned())
        }
        RedisValue::Array(items)
        | RedisValue::Set(items)
        | RedisValue::Push { data: items, .. } => {
            JsonValue::Array(items.iter().map(redis_val_to_json).collect())
        }
        RedisValue::Map(pairs) => {
            let mut map = JsonMap::new();
            for (k, val) in pairs {
                map.insert(redis_val_to_plain_string(k), redis_val_to_json(val));
            }
            JsonValue::Object(map)
        }
        RedisValue::VerbatimString { text, .. } => JsonValue::String(text.clone()),
        RedisValue::BigNumber(n) => JsonValue::String(String::from_utf8_lossy(n).into_owned()),
        other => JsonValue::String(format!("{other:?}")),
    }
}

/// 将 JSON 标量转为字符串载荷，便于写入 Redis Hash/List/Set/ZSet 成员。
fn json_scalar_to_string(v: &JsonValue) -> String {
    match v {
        JsonValue::String(s) => s.clone(),
        JsonValue::Null => String::new(),
        other => other.to_string(),
    }
}

/// 图形化新增或更新 Redis 键（支持 String/Hash/List/Set/ZSet，保留原 TTL 或按需更新 TTL）。
pub async fn save_key(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    key: &str,
    key_type: &str,
    value: &JsonValue,
    ttl_secs: Option<i64>,
    preserve_ttl: bool,
) -> OxiResult<RedisKeyDetail> {
    let trimmed_key = key.trim();
    if trimmed_key.is_empty() {
        return Err(OxiError::Validation("Redis 键名不能为空".to_string()));
    }
    let normalized_type = key_type.trim().to_lowercase();
    let mut conn = open_conn(conn_info, password).await?;

    // 在修改集合型键前预先读取旧的毫秒级 TTL，确保覆写后可原子还原剩余过期时间
    let existing_pttl: i64 = if ttl_secs.is_none() && preserve_ttl && normalized_type != "string" {
        redis::cmd("PTTL")
            .arg(trimmed_key)
            .query_async(&mut conn)
            .await
            .unwrap_or(-2)
    } else {
        -2
    };

    match normalized_type.as_str() {
        "string" => {
            let text = json_scalar_to_string(value);
            let mut cmd = redis::cmd("SET");
            cmd.arg(trimmed_key).arg(&text);
            match ttl_secs {
                Some(sec) if sec > 0 => {
                    cmd.arg("EX").arg(sec);
                }
                Some(_) => {
                    // <= 0 表示永不过期（SET 默认清除 TTL）
                }
                None if preserve_ttl => {
                    cmd.arg("KEEPTTL");
                }
                None => {}
            }
            cmd.query_async::<String>(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("写入 Redis String 失败: {e}")))?;
        }
        "hash" => {
            let obj = value
                .as_object()
                .ok_or_else(|| OxiError::Validation("Hash 键值必须为 JSON 对象".to_string()))?;
            if obj.is_empty() {
                return Err(OxiError::Validation(
                    "Hash 至少需要包含一个字段，若需清空请直接删除该键".to_string(),
                ));
            }
            let mut pipe = redis::pipe();
            pipe.atomic().cmd("DEL").arg(trimmed_key);
            let mut hset = redis::cmd("HSET");
            hset.arg(trimmed_key);
            for (field, val) in obj {
                hset.arg(field).arg(json_scalar_to_string(val));
            }
            pipe.add_command(hset);
            apply_pipeline_ttl(&mut pipe, trimmed_key, ttl_secs, existing_pttl);
            pipe.query_async::<Vec<RedisValue>>(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("写入 Redis Hash 失败: {e}")))?;
        }
        "list" => {
            let arr = value
                .as_array()
                .ok_or_else(|| OxiError::Validation("List 键值必须为 JSON 数组".to_string()))?;
            if arr.is_empty() {
                return Err(OxiError::Validation(
                    "List 至少需要包含一个元素，若需清空请直接删除该键".to_string(),
                ));
            }
            let mut pipe = redis::pipe();
            pipe.atomic().cmd("DEL").arg(trimmed_key);
            let mut rpush = redis::cmd("RPUSH");
            rpush.arg(trimmed_key);
            for item in arr {
                rpush.arg(json_scalar_to_string(item));
            }
            pipe.add_command(rpush);
            apply_pipeline_ttl(&mut pipe, trimmed_key, ttl_secs, existing_pttl);
            pipe.query_async::<Vec<RedisValue>>(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("写入 Redis List 失败: {e}")))?;
        }
        "set" => {
            let arr = value
                .as_array()
                .ok_or_else(|| OxiError::Validation("Set 键值必须为 JSON 数组".to_string()))?;
            if arr.is_empty() {
                return Err(OxiError::Validation(
                    "Set 至少需要包含一个成员，若需清空请直接删除该键".to_string(),
                ));
            }
            let mut pipe = redis::pipe();
            pipe.atomic().cmd("DEL").arg(trimmed_key);
            let mut sadd = redis::cmd("SADD");
            sadd.arg(trimmed_key);
            for item in arr {
                sadd.arg(json_scalar_to_string(item));
            }
            pipe.add_command(sadd);
            apply_pipeline_ttl(&mut pipe, trimmed_key, ttl_secs, existing_pttl);
            pipe.query_async::<Vec<RedisValue>>(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("写入 Redis Set 失败: {e}")))?;
        }
        "zset" => {
            let arr = value
                .as_array()
                .ok_or_else(|| OxiError::Validation("ZSet 键值必须为数组".to_string()))?;
            if arr.is_empty() {
                return Err(OxiError::Validation(
                    "ZSet 至少需要包含一个成员，若需清空请直接删除该键".to_string(),
                ));
            }
            let mut pipe = redis::pipe();
            pipe.atomic().cmd("DEL").arg(trimmed_key);
            let mut zadd = redis::cmd("ZADD");
            zadd.arg(trimmed_key);
            for item in arr {
                let obj = item.as_object().ok_or_else(|| {
                    OxiError::Validation("ZSet 每项须包含 member 与 score 字段".to_string())
                })?;
                let member = obj
                    .get("member")
                    .map(json_scalar_to_string)
                    .unwrap_or_default();
                let score = obj
                    .get("score")
                    .and_then(|s| {
                        s.as_f64()
                            .or_else(|| s.as_str().and_then(|t| t.trim().parse::<f64>().ok()))
                    })
                    .ok_or_else(|| {
                        OxiError::Validation(format!("ZSet 成员 `{member}` 的 score 不是有效数字"))
                    })?;
                zadd.arg(score).arg(member);
            }
            pipe.add_command(zadd);
            apply_pipeline_ttl(&mut pipe, trimmed_key, ttl_secs, existing_pttl);
            pipe.query_async::<Vec<RedisValue>>(&mut conn)
                .await
                .map_err(|e| OxiError::Execution(format!("写入 Redis ZSet 失败: {e}")))?;
        }
        other => {
            return Err(OxiError::Validation(format!(
                "暂不支持直接可视化写入 `{other}` 类型，请使用命令行操作"
            )));
        }
    }

    get_key_detail(conn_info, password, trimmed_key).await
}

fn apply_pipeline_ttl(
    pipe: &mut redis::Pipeline,
    key: &str,
    ttl_secs: Option<i64>,
    existing_pttl: i64,
) {
    match ttl_secs {
        Some(sec) if sec > 0 => {
            pipe.cmd("EXPIRE").arg(key).arg(sec);
        }
        Some(_) => {}
        None if existing_pttl > 0 => {
            pipe.cmd("PEXPIRE").arg(key).arg(existing_pttl);
        }
        None => {}
    }
}

/// 删除指定的单个 Redis 键，返回被删除的键数量（0 或 1）。
pub async fn delete_key(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    key: &str,
) -> OxiResult<u64> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("待删除键名不能为空".to_string()));
    }
    let mut conn = open_conn(conn_info, password).await?;
    let removed: u64 = redis::cmd("DEL")
        .arg(trimmed)
        .query_async(&mut conn)
        .await
        .map_err(|e| OxiError::Execution(format!("删除 Redis 键失败: {e}")))?;
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_split_redis_commands_multiline_comments_and_quotes() {
        let script =
            "# 健康巡检\r\nPING\r\n\n// 统计\nINFO server\nSET k \"line1\nline2\"\nDBSIZE\n";
        let cmds = split_redis_commands(script).unwrap();
        assert_eq!(cmds.len(), 4);
        assert_eq!(cmds[0].1, vec!["PING"]);
        assert_eq!(cmds[1].1, vec!["INFO", "server"]);
        assert_eq!(cmds[2].1, vec!["SET", "k", "line1\nline2"]);
        assert_eq!(cmds[3].1, vec!["DBSIZE"]);
    }
}
