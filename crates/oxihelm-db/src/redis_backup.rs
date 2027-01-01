//! Redis 键备份 / 还原 / 跨库迁移引擎：基于 `SCAN` + `DUMP` + `RESTORE` 原样保真。
//!
//! - 负载使用 Redis 原生序列化格式（`DUMP` 产出、`RESTORE` 消费），完整保留 String / Hash /
//!   List / Set / ZSet / Stream 等全部数据类型与二进制内容；TTL 以毫秒精度记录并在还原/迁移时恢复；
//! - 扫描与写盘均流式进行（`SCAN` 游标 + 管道批量 `PTTL`/`DUMP`），内存占用与键总量无关；
//! - 备份文件为逐行 JSON（键与负载使用 Base64 编码保证二进制安全），首行带格式版本头；
//!   写入先落 `.part` 再原子重命名，取消或失败自动清理临时文件；
//! - 全流程支持取消标志与进度回调（回调频率由调用方节流）。

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use base64::Engine as _;
use oxihelm_types::{ConnectionSummary, DbSqlIoProgress, OxiError, OxiResult, RedisDataIoResult};
use redis::aio::MultiplexedConnection;
use redis::Value as RedisValue;

/// 备份文件首行格式标识。
const BACKUP_FORMAT: &str = "oxihelm-redis-backup";
/// 备份文件格式版本。
const BACKUP_VERSION: u32 = 1;
/// 单轮 `SCAN` 的 COUNT 提示值。
const SCAN_COUNT: usize = 500;
/// 单次管道批量读取的键数量（每键 2 条命令：PTTL + DUMP）。
pub(crate) const PIPELINE_KEYS: usize = 128;
/// 进度回调最小间隔。
pub(crate) const PROGRESS_MIN_INTERVAL_MS: u128 = 120;

/// 单条备份/迁移记录：键原始字节、剩余毫秒 TTL（`-1` 表示永不过期）与 `DUMP` 负载。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedisKeyRecord {
    pub key: Vec<u8>,
    pub ttl_ms: i64,
    pub payload: Vec<u8>,
}

/// 构造备份文件头行（不含换行）。
pub fn backup_header_line() -> String {
    format!("{{\"format\":\"{BACKUP_FORMAT}\",\"version\":{BACKUP_VERSION}}}")
}

/// 校验备份文件头行是否为受支持的 OxiHelm Redis 备份格式。
pub fn validate_backup_header(line: &str) -> OxiResult<()> {
    let value: serde_json::Value = serde_json::from_str(line.trim()).map_err(|_| {
        OxiError::Validation("不是有效的 OxiHelm Redis 备份文件（文件头不是 JSON）".into())
    })?;
    let format_ok = value.get("format").and_then(|v| v.as_str()) == Some(BACKUP_FORMAT);
    let version = value.get("version").and_then(|v| v.as_u64());
    if !format_ok || version != Some(u64::from(BACKUP_VERSION)) {
        return Err(OxiError::Validation(format!(
            "不支持的 Redis 备份文件格式或版本（期望 {BACKUP_FORMAT} v{BACKUP_VERSION}）"
        )));
    }
    Ok(())
}

/// 将单条记录编码为一行 JSON（键与负载 Base64，二进制安全）。
pub fn encode_record_line(record: &RedisKeyRecord) -> String {
    let engine = base64::engine::general_purpose::STANDARD;
    serde_json::json!({
        "key": engine.encode(&record.key),
        "ttlMs": record.ttl_ms,
        "payload": engine.encode(&record.payload),
    })
    .to_string()
}

/// 解码单行记录 JSON；格式非法、Base64 损坏或字段越界均返回明确错误。
pub fn decode_record_line(line: &str) -> OxiResult<RedisKeyRecord> {
    let engine = base64::engine::general_purpose::STANDARD;
    let value: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|e| OxiError::Validation(format!("Redis 备份记录不是合法 JSON: {e}")))?;
    let key_b64 = value
        .get("key")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OxiError::Validation("Redis 备份记录缺少 key 字段".into()))?;
    let payload_b64 = value
        .get("payload")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OxiError::Validation("Redis 备份记录缺少 payload 字段".into()))?;
    let ttl_ms = value
        .get("ttlMs")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| OxiError::Validation("Redis 备份记录缺少合法 ttlMs 字段".into()))?;
    if ttl_ms < -1 {
        return Err(OxiError::Validation(format!(
            "Redis 备份记录 ttlMs 非法：{ttl_ms}（仅允许 -1 或非负毫秒）"
        )));
    }
    let key = engine
        .decode(key_b64)
        .map_err(|e| OxiError::Validation(format!("Redis 备份记录 key Base64 解码失败: {e}")))?;
    let payload = engine.decode(payload_b64).map_err(|e| {
        OxiError::Validation(format!("Redis 备份记录 payload Base64 解码失败: {e}"))
    })?;
    if key.is_empty() {
        return Err(OxiError::Validation("Redis 备份记录 key 不能为空".into()));
    }
    if payload.is_empty() {
        return Err(OxiError::Validation(
            "Redis 备份记录 payload 不能为空".into(),
        ));
    }
    Ok(RedisKeyRecord {
        key,
        ttl_ms,
        payload,
    })
}

fn value_as_bytes(value: &RedisValue) -> Option<Vec<u8>> {
    match value {
        RedisValue::BulkString(bytes) => Some(bytes.clone()),
        RedisValue::SimpleString(text) => Some(text.as_bytes().to_vec()),
        RedisValue::Okay => Some(b"OK".to_vec()),
        _ => None,
    }
}

fn value_as_i64(value: &RedisValue) -> Option<i64> {
    match value {
        RedisValue::Int(v) => Some(*v),
        RedisValue::BulkString(bytes) => std::str::from_utf8(bytes).ok()?.parse().ok(),
        RedisValue::SimpleString(text) => text.parse().ok(),
        _ => None,
    }
}

/// 解析 `SCAN` 回复 `[游标, [键...]]`（纯函数便于离线单测）。
pub fn parse_scan_reply(value: &RedisValue) -> OxiResult<(u64, Vec<Vec<u8>>)> {
    let RedisValue::Array(parts) = value else {
        return Err(OxiError::Execution("Redis SCAN 回复不是数组".into()));
    };
    if parts.len() != 2 {
        return Err(OxiError::Execution(format!(
            "Redis SCAN 回复数组长度异常：{}",
            parts.len()
        )));
    }
    let cursor = value_as_bytes(&parts[0])
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .and_then(|text| text.trim().parse::<u64>().ok())
        .ok_or_else(|| OxiError::Execution("Redis SCAN 游标格式非法".into()))?;
    let RedisValue::Array(items) = &parts[1] else {
        return Err(OxiError::Execution("Redis SCAN 键列表不是数组".into()));
    };
    let keys = items
        .iter()
        .filter_map(value_as_bytes)
        .filter(|k| !k.is_empty())
        .collect();
    Ok((cursor, keys))
}

/// 键的可读展示文本（非 UTF-8 字节采用 UTF-8 lossy，避免日志/错误信息丢失上下文）。
pub(crate) fn display_key(key: &[u8]) -> String {
    String::from_utf8_lossy(key).into_owned()
}

/// 从源连接执行一轮 `SCAN`。
pub(crate) async fn scan_round(
    conn: &mut MultiplexedConnection,
    cursor: u64,
    pattern: &str,
) -> OxiResult<(u64, Vec<Vec<u8>>)> {
    let raw: RedisValue = redis::cmd("SCAN")
        .arg(cursor)
        .arg("MATCH")
        .arg(pattern)
        .arg("COUNT")
        .arg(SCAN_COUNT)
        .query_async(conn)
        .await
        .map_err(|e| OxiError::Execution(format!("Redis SCAN 失败: {e}")))?;
    parse_scan_reply(&raw)
}

/// 管道批量读取一批键的 `PTTL` 与 `DUMP`：返回与输入键对齐的 `(键, ttlMs, Option<负载>)`。
pub(crate) async fn fetch_dump_batch(
    conn: &mut MultiplexedConnection,
    keys: &[Vec<u8>],
) -> OxiResult<Vec<(Vec<u8>, i64, Option<Vec<u8>>)>> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let mut pipe = redis::pipe();
    for key in keys {
        pipe.cmd("PTTL").arg(key.as_slice());
        pipe.cmd("DUMP").arg(key.as_slice());
    }
    let values: Vec<RedisValue> = pipe
        .query_async(conn)
        .await
        .map_err(|e| OxiError::Execution(format!("Redis 批量读取 PTTL/DUMP 失败: {e}")))?;
    if values.len() != keys.len() * 2 {
        return Err(OxiError::Execution(format!(
            "Redis 批量读取回复数量异常：期望 {}，实际 {}",
            keys.len() * 2,
            values.len()
        )));
    }
    let mut out = Vec::with_capacity(keys.len());
    for (idx, key) in keys.iter().enumerate() {
        let ttl_ms = value_as_i64(&values[idx * 2]).unwrap_or(-2);
        let payload = value_as_bytes(&values[idx * 2 + 1]);
        out.push((key.clone(), ttl_ms, payload));
    }
    Ok(out)
}

pub(crate) fn emit_progress<F>(
    on_progress: &mut F,
    task_id: &str,
    phase: &str,
    current: u64,
    total: u64,
    message: String,
) where
    F: FnMut(DbSqlIoProgress) + Send,
{
    on_progress(DbSqlIoProgress {
        task_id: task_id.to_owned(),
        phase: phase.to_owned(),
        current,
        total,
        current_item: phase.to_owned(),
        message,
    });
}

/// `RESTORE` 单条记录；目标已存在且未开启覆盖（`BUSYKEY`）时返回 `Ok(false)` 表示跳过。
pub(crate) async fn restore_record(
    conn: &mut MultiplexedConnection,
    record: &RedisKeyRecord,
    replace: bool,
) -> OxiResult<bool> {
    let ttl_arg: u64 = if record.ttl_ms > 0 {
        record.ttl_ms as u64
    } else {
        0
    };
    let mut cmd = redis::cmd("RESTORE");
    cmd.arg(record.key.as_slice())
        .arg(ttl_arg)
        .arg(record.payload.as_slice());
    if replace {
        cmd.arg("REPLACE");
    }
    match cmd.query_async::<String>(conn).await {
        Ok(_) => Ok(true),
        Err(e) => {
            let text = e.to_string();
            if !replace && text.to_ascii_lowercase().contains("busykey") {
                Ok(false)
            } else {
                Err(OxiError::Execution(format!(
                    "Redis RESTORE 键 `{}` 失败: {text}",
                    display_key(&record.key)
                )))
            }
        }
    }
}

/// 将源库匹配 `pattern` 的键备份到本地文件（`.part` 原子落盘）。
pub async fn backup_keys_to_file<F>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    pattern: &str,
    output_path: &str,
    task_id: &str,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<RedisDataIoResult>
where
    F: FnMut(DbSqlIoProgress) + Send,
{
    let out_path = output_path.trim();
    if out_path.is_empty() {
        return Err(OxiError::Validation("备份输出文件路径不能为空".into()));
    }
    let path = Path::new(out_path);
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        if !parent.is_dir() {
            return Err(OxiError::Validation(format!(
                "备份输出目录不存在：{}",
                parent.display()
            )));
        }
    }
    if path.is_dir() {
        return Err(OxiError::Validation(
            "备份输出路径是目录，请指定文件名".into(),
        ));
    }
    let part_path = path.with_extension(format!(
        "{}part",
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| format!("{e}."))
            .unwrap_or_default()
    ));
    let mut conn = crate::pool::acquire_redis_conn(conn_info, password).await?;
    let start = Instant::now();
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&part_path)
        .map_err(|e| OxiError::Execution(format!("创建 Redis 备份文件失败: {e}")))?;
    let mut writer = BufWriter::new(file);
    let pattern_text = if pattern.trim().is_empty() {
        "*"
    } else {
        pattern.trim()
    };
    let run: OxiResult<(u64, u64)> = async {
        writeln!(writer, "{}", backup_header_line())
            .map_err(|e| OxiError::Execution(format!("写入 Redis 备份文件头失败: {e}")))?;
        let mut processed = 0u64;
        let mut skipped = 0u64;
        let mut last_emit = Instant::now();
        emit_progress(
            &mut on_progress,
            task_id,
            "redis_backup",
            0,
            0,
            format!("开始备份匹配 `{pattern_text}` 的 Redis 键..."),
        );
        let scan_result = {
            let mut cursor: u64 = 0;
            loop {
                if cancel.load(Ordering::SeqCst) {
                    return Err(OxiError::Execution(format!(
                        "已取消 Redis 备份（已备份 {processed} 个键，临时文件已清理）"
                    )));
                }
                let (next_cursor, keys) = scan_round(&mut conn, cursor, pattern_text).await?;
                for chunk in keys.chunks(PIPELINE_KEYS) {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(OxiError::Execution(format!(
                            "已取消 Redis 备份（已备份 {processed} 个键，临时文件已清理）"
                        )));
                    }
                    for (key, ttl_ms, payload) in fetch_dump_batch(&mut conn, chunk).await? {
                        if ttl_ms == -2 || payload.is_none() || ttl_ms == 0 {
                            skipped += 1;
                            continue;
                        }
                        let record = RedisKeyRecord {
                            key,
                            ttl_ms,
                            payload: payload.unwrap_or_default(),
                        };
                        writeln!(writer, "{}", encode_record_line(&record)).map_err(|e| {
                            OxiError::Execution(format!("写入 Redis 备份文件失败: {e}"))
                        })?;
                        processed += 1;
                    }
                    if last_emit.elapsed().as_millis() >= PROGRESS_MIN_INTERVAL_MS {
                        last_emit = Instant::now();
                        emit_progress(
                            &mut on_progress,
                            task_id,
                            "redis_backup",
                            processed,
                            0,
                            format!("已备份 {processed} 个键，跳过 {skipped} 个（过期/不存在）..."),
                        );
                    }
                }
                cursor = next_cursor;
                if cursor == 0 {
                    break;
                }
            }
            Ok::<(), OxiError>(())
        };
        scan_result?;
        Ok((processed, skipped))
    }
    .await;
    let flush_result = writer
        .flush()
        .map_err(|e| OxiError::Execution(format!("刷新 Redis 备份文件失败: {e}")));
    drop(writer);
    let run = match (run, flush_result) {
        (Ok(pair), Ok(())) => Ok(pair),
        (Err(e), _) | (Ok(_), Err(e)) => Err(e),
    };
    match run {
        Ok((processed, skipped)) => {
            if let Err(e) = fs::rename(&part_path, path) {
                let _ = fs::remove_file(&part_path);
                return Err(OxiError::Execution(format!(
                    "重命名 Redis 备份临时文件失败: {e}"
                )));
            }
            let elapsed_ms = start.elapsed().as_millis() as u64;
            let message =
                format!("Redis 备份完成：{processed} 个键，跳过 {skipped} 个（{elapsed_ms} ms）");
            emit_progress(
                &mut on_progress,
                task_id,
                "redis_backup",
                processed,
                0,
                message.clone(),
            );
            Ok(RedisDataIoResult {
                processed_keys: processed,
                skipped_keys: skipped,
                elapsed_ms,
                output_path: Some(out_path.to_owned()),
                message,
            })
        }
        Err(e) => {
            let _ = fs::remove_file(&part_path);
            Err(e)
        }
    }
}

/// 从本地备份文件流式还原键到目标库（`replace=true` 时使用 `RESTORE ... REPLACE`）。
pub async fn restore_keys_from_file<F>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    file_path: &str,
    replace: bool,
    task_id: &str,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<RedisDataIoResult>
where
    F: FnMut(DbSqlIoProgress) + Send,
{
    let path = Path::new(file_path.trim());
    if !path.is_file() {
        return Err(OxiError::Validation(format!(
            "Redis 备份文件不存在：{}",
            path.display()
        )));
    }
    let total_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let file = File::open(path)
        .map_err(|e| OxiError::Execution(format!("打开 Redis 备份文件失败: {e}")))?;
    let mut reader = BufReader::new(file);
    let mut conn = crate::pool::acquire_redis_conn(conn_info, password).await?;
    let start = Instant::now();
    let mut header = String::new();
    let header_read = reader
        .read_line(&mut header)
        .map_err(|e| OxiError::Execution(format!("读取 Redis 备份文件头失败: {e}")))?;
    if header_read == 0 {
        return Err(OxiError::Validation("Redis 备份文件为空".into()));
    }
    validate_backup_header(&header)?;
    let mut bytes_read = header.len() as u64;
    let mut processed = 0u64;
    let mut skipped = 0u64;
    let mut line_no = 1usize;
    let mut last_emit = Instant::now();
    emit_progress(
        &mut on_progress,
        task_id,
        "redis_restore",
        0,
        total_bytes.max(1),
        format!(
            "开始从备份文件还原 Redis 键（覆盖已存在键：{}）...",
            if replace { "是" } else { "否" }
        ),
    );
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(OxiError::Execution(format!(
                "已取消 Redis 还原（已还原 {processed} 个键）"
            )));
        }
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| OxiError::Execution(format!("读取 Redis 备份文件失败: {e}")))?;
        if n == 0 {
            break;
        }
        bytes_read += n as u64;
        line_no += 1;
        if line.trim().is_empty() {
            continue;
        }
        let record = decode_record_line(&line)
            .map_err(|e| OxiError::Validation(format!("第 {line_no} 行：{e}")))?;
        if record.ttl_ms == 0 {
            skipped += 1;
            continue;
        }
        match restore_record(&mut conn, &record, replace).await {
            Ok(true) => processed += 1,
            Ok(false) => skipped += 1,
            Err(e) => return Err(OxiError::Execution(format!("第 {line_no} 行：{e}"))),
        }
        if last_emit.elapsed().as_millis() >= PROGRESS_MIN_INTERVAL_MS {
            last_emit = Instant::now();
            emit_progress(
                &mut on_progress,
                task_id,
                "redis_restore",
                bytes_read.min(total_bytes),
                total_bytes.max(1),
                format!("已还原 {processed} 个键，跳过 {skipped} 个..."),
            );
        }
    }
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message =
        format!("Redis 还原完成：成功 {processed} 个键，跳过 {skipped} 个（{elapsed_ms} ms）");
    emit_progress(
        &mut on_progress,
        task_id,
        "redis_restore",
        total_bytes.max(1),
        total_bytes.max(1),
        message.clone(),
    );
    Ok(RedisDataIoResult {
        processed_keys: processed,
        skipped_keys: skipped,
        elapsed_ms,
        output_path: None,
        message,
    })
}

#[cfg(test)]
#[path = "tests/redis_backup_tests.rs"]
mod tests;
