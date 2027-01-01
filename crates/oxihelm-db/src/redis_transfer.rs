//! Redis 跨逻辑库 / 跨实例键迁移（`connection_import` 式拆分，独立模块避免撑大 `redis_backup.rs`）。
//!
//! 对照源库 `SCAN` 匹配键并管道读取 `PTTL` + `DUMP`，原样 `RESTORE` 到目标库（可选覆盖 / 删除源键）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use oxihelm_types::{ConnectionSummary, DbSqlIoProgress, OxiError, OxiResult, RedisDataIoResult};

use crate::redis_backup::{
    display_key, emit_progress, fetch_dump_batch, restore_record, scan_round, RedisKeyRecord,
    PIPELINE_KEYS, PROGRESS_MIN_INTERVAL_MS,
};

/// 将源库匹配 `pattern` 的键原样迁移到目标库（可跨连接 / 跨逻辑库），可选导出后删除源键。
#[allow(clippy::too_many_arguments)]
pub async fn transfer_keys<F>(
    source_conn: &ConnectionSummary,
    source_password: Option<&str>,
    pattern: &str,
    target_conn: &ConnectionSummary,
    target_password: Option<&str>,
    replace: bool,
    delete_source: bool,
    task_id: &str,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<RedisDataIoResult>
where
    F: FnMut(DbSqlIoProgress) + Send,
{
    let pattern_text = if pattern.trim().is_empty() {
        "*"
    } else {
        pattern.trim()
    };
    let mut source = crate::pool::acquire_redis_conn(source_conn, source_password).await?;
    let mut target = crate::pool::acquire_redis_conn(target_conn, target_password).await?;
    let start = Instant::now();
    let mut processed = 0u64;
    let mut skipped = 0u64;
    let mut last_emit = Instant::now();
    emit_progress(
        &mut on_progress,
        task_id,
        "redis_transfer",
        0,
        0,
        format!("开始迁移匹配 `{pattern_text}` 的 Redis 键..."),
    );
    let mut cursor: u64 = 0;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(OxiError::Execution(format!(
                "已取消 Redis 跨库迁移（已迁移 {processed} 个键，已写入目标键不回滚）"
            )));
        }
        let (next_cursor, keys) = scan_round(&mut source, cursor, pattern_text).await?;
        for chunk in keys.chunks(PIPELINE_KEYS) {
            if cancel.load(Ordering::SeqCst) {
                return Err(OxiError::Execution(format!(
                    "已取消 Redis 跨库迁移（已迁移 {processed} 个键，已写入目标键不回滚）"
                )));
            }
            for (key, ttl_ms, payload) in fetch_dump_batch(&mut source, chunk).await? {
                if ttl_ms == -2 || payload.is_none() || ttl_ms == 0 {
                    skipped += 1;
                    continue;
                }
                let record = RedisKeyRecord {
                    key,
                    ttl_ms,
                    payload: payload.unwrap_or_default(),
                };
                match restore_record(&mut target, &record, replace).await {
                    Ok(true) => {
                        if delete_source {
                            let deleted: i64 = redis::cmd("DEL")
                                .arg(record.key.as_slice())
                                .query_async(&mut source)
                                .await
                                .map_err(|e| {
                                    OxiError::Execution(format!(
                                        "Redis 迁移后删除源键 `{}` 失败: {e}",
                                        display_key(&record.key)
                                    ))
                                })?;
                            let _ = deleted;
                        }
                        processed += 1;
                    }
                    Ok(false) => skipped += 1,
                    Err(e) => return Err(e),
                }
            }
            if last_emit.elapsed().as_millis() >= PROGRESS_MIN_INTERVAL_MS {
                last_emit = Instant::now();
                emit_progress(
                    &mut on_progress,
                    task_id,
                    "redis_transfer",
                    processed,
                    0,
                    format!("已迁移 {processed} 个键，跳过 {skipped} 个..."),
                );
            }
        }
        cursor = next_cursor;
        if cursor == 0 {
            break;
        }
    }
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message =
        format!("Redis 跨库迁移完成：成功 {processed} 个键，跳过 {skipped} 个（{elapsed_ms} ms）");
    emit_progress(
        &mut on_progress,
        task_id,
        "redis_transfer",
        processed,
        0,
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
