//! MongoDB 流式 BSON 恢复（`.bson` / `.bson.gz` → 集合）：自 `mongo_crud.rs` 拆出，
//! 保持单文件 ≤600 行门禁；文件读取与 gzip 解压在阻塞线程池按批执行，不占用 Tokio 异步线程。

use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use mongodb::bson::Document;
use oxihelm_types::{
    ConnectionSummary, DbSqlIoProgress, MongoBulkMutationResult, OxiError, OxiResult,
};

use crate::mongo_crud::{validate_collection_name, validate_db_name};

/// BSON 恢复默认批大小与上限。
const DEFAULT_BSON_BATCH: usize = 500;
const MAX_BSON_BATCH: usize = 5000;
/// 单条 BSON 文档长度上限（防御畸形长度字段导致超大内存分配）。
const MAX_BSON_DOC_BYTES: usize = 64 * 1024 * 1024;
/// 进度回调最小间隔。
const PROGRESS_MIN_INTERVAL_MS: u128 = 120;

/// 统计已从底层文件读取的字节数（用于 `.bson.gz` 压缩流的真实进度）。
struct CountingReader<R> {
    inner: R,
    counter: Arc<AtomicU64>,
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.counter.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// 从流中读取下一个 BSON 文档；干净 EOF 返回 `None`，半截长度/内容返回明确截断错误。
pub fn read_next_bson_doc<R: Read + ?Sized>(reader: &mut R) -> OxiResult<Option<Document>> {
    let mut len_buf = [0u8; 4];
    let mut first = [0u8; 1];
    match reader.read(&mut first) {
        Ok(0) => return Ok(None),
        Ok(_) => len_buf[0] = first[0],
        Err(e) => return Err(OxiError::Execution(format!("读取 BSON 流失败: {e}"))),
    }
    reader
        .read_exact(&mut len_buf[1..])
        .map_err(|e| OxiError::Validation(format!("BSON 文档长度字段被截断: {e}")))?;
    let length = i32::from_le_bytes(len_buf);
    if length < 5 {
        return Err(OxiError::Validation(format!(
            "BSON 文档长度非法：{length}（最小为 5 字节）"
        )));
    }
    if length as usize > MAX_BSON_DOC_BYTES {
        return Err(OxiError::Validation(format!(
            "BSON 文档长度 {length} 超过安全上限 {MAX_BSON_DOC_BYTES} 字节"
        )));
    }
    let mut buf = vec![0u8; length as usize];
    buf[..4].copy_from_slice(&len_buf);
    reader
        .read_exact(&mut buf[4..])
        .map_err(|e| OxiError::Validation(format!("BSON 文档内容被截断: {e}")))?;
    let doc: Document = mongodb::bson::from_slice(&buf)
        .map_err(|e| OxiError::Validation(format!("BSON 文档解析失败: {e}")))?;
    Ok(Some(doc))
}

fn is_namespace_not_found(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("ns not found") || lower.contains("namespace not found")
}

fn emit_progress<F>(on_progress: &mut F, task_id: &str, current: u64, total: u64, message: String)
where
    F: FnMut(DbSqlIoProgress) + Send,
{
    on_progress(DbSqlIoProgress {
        task_id: task_id.to_owned(),
        phase: "mongo_restore".to_owned(),
        current,
        total,
        current_item: "bson".to_owned(),
        message,
    });
}

async fn flush_bson_batch(
    coll: &mongodb::Collection<Document>,
    batch: &mut Vec<Document>,
    inserted: &mut u64,
    batches: &mut u64,
) -> OxiResult<()> {
    if batch.is_empty() {
        return Ok(());
    }
    let count = batch.len() as u64;
    let docs = std::mem::take(batch);
    coll.insert_many(docs).ordered(true).await.map_err(|e| {
        OxiError::Execution(format!(
            "BSON 恢复写入失败（已成功写入 {inserted} 条文档）: {e}"
        ))
    })?;
    *inserted += count;
    *batches += 1;
    Ok(())
}

/// 在阻塞线程内按批读取 BSON 文档（文件读取与 gzip 解压全部离开 Tokio 异步线程）。
fn read_bson_batch<R: Read + ?Sized>(
    reader: &mut R,
    limit: usize,
    cancel: &AtomicBool,
) -> OxiResult<Vec<Document>> {
    let mut docs = Vec::with_capacity(limit.min(1024));
    while docs.len() < limit {
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        match read_next_bson_doc(reader)? {
            Some(doc) => docs.push(doc),
            None => break,
        }
    }
    Ok(docs)
}

async fn read_bson_batch_blocking(
    reader: Arc<std::sync::Mutex<Box<dyn Read + Send>>>,
    limit: usize,
    cancel: Arc<AtomicBool>,
) -> OxiResult<Vec<Document>> {
    tokio::task::spawn_blocking(move || {
        let mut guard = reader
            .lock()
            .map_err(|_| OxiError::Execution("BSON 读取缓冲区锁异常".into()))?;
        read_bson_batch(&mut **guard, limit, &cancel)
    })
    .await
    .map_err(|e| OxiError::Execution(format!("BSON 读取任务异常: {e}")))?
}

async fn drop_collection_before_restore(
    client: &mongodb::Client,
    db_name: &str,
    coll_name: &str,
) -> OxiResult<()> {
    match client
        .database(db_name)
        .collection::<Document>(coll_name)
        .drop()
        .await
    {
        Ok(()) => Ok(()),
        Err(e) => {
            let text = e.to_string();
            if is_namespace_not_found(&text) {
                Ok(())
            } else {
                Err(OxiError::Execution(format!(
                    "恢复前删除目标集合 {db_name}.{coll_name} 失败: {text}"
                )))
            }
        }
    }
}

/// 流式恢复 `.bson` / `.bson.gz` 连续文档流到目标集合。
#[allow(clippy::too_many_arguments)]
pub async fn restore_bson_file<F>(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
    collection: &str,
    file_path: &str,
    drop_before: bool,
    batch_size: Option<usize>,
    task_id: &str,
    cancel: Arc<AtomicBool>,
    mut on_progress: F,
) -> OxiResult<MongoBulkMutationResult>
where
    F: FnMut(DbSqlIoProgress) + Send,
{
    let db_name = validate_db_name(database)?;
    let coll_name = validate_collection_name(collection)?;
    let path = Path::new(file_path.trim());
    let metadata = tokio::fs::metadata(path)
        .await
        .map_err(|e| OxiError::Validation(format!("BSON 文件不存在：{}（{e}）", path.display())))?;
    if !metadata.is_file() {
        return Err(OxiError::Validation(format!(
            "BSON 文件不存在：{}",
            path.display()
        )));
    }
    let total_bytes = metadata.len();
    let batch_limit = batch_size
        .unwrap_or(DEFAULT_BSON_BATCH)
        .clamp(1, MAX_BSON_BATCH);
    let is_gzip = path.to_string_lossy().to_ascii_lowercase().ends_with(".gz");
    let counter = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let counter_for_reader = Arc::clone(&counter);
    let path_owned = path.to_path_buf();
    // 文件打开与 gzip 解码器构造在阻塞线程池执行，避免占用 Tokio 异步工作线程
    let reader: Box<dyn Read + Send> =
        tokio::task::spawn_blocking(move || -> OxiResult<Box<dyn Read + Send>> {
            let file = File::open(&path_owned)
                .map_err(|e| OxiError::Execution(format!("打开 BSON 文件失败: {e}")))?;
            let counting = CountingReader {
                inner: file,
                counter: counter_for_reader,
            };
            Ok(if is_gzip {
                Box::new(flate2::read::GzDecoder::new(counting))
            } else {
                Box::new(counting)
            })
        })
        .await
        .map_err(|e| OxiError::Execution(format!("打开 BSON 文件任务异常: {e}")))??;
    let reader = Arc::new(std::sync::Mutex::new(reader));

    let start = Instant::now();
    emit_progress(
        &mut on_progress,
        task_id,
        0,
        total_bytes.max(1),
        format!("开始恢复 BSON 文档到 {db_name}.{coll_name}..."),
    );

    if cancel.load(Ordering::SeqCst) {
        return Err(OxiError::Execution(
            "已取消 MongoDB BSON 恢复（已写入 0 条文档，未提交批次已丢弃）".into(),
        ));
    }
    // 先读首个文档验证文件格式，确认有效后才执行 drop_before，避免坏文件导致集合被误删
    let first_batch = read_bson_batch_blocking(Arc::clone(&reader), 1, Arc::clone(&cancel)).await?;
    if first_batch.is_empty() {
        // 空文件：仍允许 drop_before 语义（清空集合后 0 条写入）；删除失败（非 namespace not found）必须上抛
        if drop_before {
            let client = crate::managed_pools::mongo_client(conn_info, password).await?;
            drop_collection_before_restore(&client, &db_name, &coll_name).await?;
        }
        let elapsed_ms = start.elapsed().as_millis() as u64;
        let message = format!("BSON 文件不含文档，未写入任何数据（{elapsed_ms} ms）");
        emit_progress(
            &mut on_progress,
            task_id,
            total_bytes.max(1),
            total_bytes.max(1),
            message.clone(),
        );
        return Ok(MongoBulkMutationResult {
            inserted_count: 0,
            matched_count: 0,
            modified_count: 0,
            deleted_count: 0,
            elapsed_ms,
            message,
        });
    }

    let client = crate::managed_pools::mongo_client(conn_info, password).await?;
    let coll = client.database(&db_name).collection::<Document>(&coll_name);
    if drop_before {
        drop_collection_before_restore(&client, &db_name, &coll_name).await?;
    }

    let cancel_error = |inserted: u64| {
        OxiError::Execution(format!(
            "已取消 MongoDB BSON 恢复（已写入 {inserted} 条文档，未提交批次已丢弃）"
        ))
    };
    let mut inserted = 0u64;
    let mut batches = 0u64;
    let mut pending: Vec<Document> = first_batch;
    let mut last_emit = Instant::now();

    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(cancel_error(inserted));
        }
        if pending.is_empty() {
            pending =
                read_bson_batch_blocking(Arc::clone(&reader), batch_limit, Arc::clone(&cancel))
                    .await?;
            if cancel.load(Ordering::SeqCst) {
                return Err(cancel_error(inserted));
            }
            if pending.is_empty() {
                break;
            }
        }
        flush_bson_batch(&coll, &mut pending, &mut inserted, &mut batches).await?;
        if last_emit.elapsed().as_millis() >= PROGRESS_MIN_INTERVAL_MS {
            last_emit = Instant::now();
            let read_bytes = counter.load(Ordering::Relaxed).min(total_bytes);
            emit_progress(
                &mut on_progress,
                task_id,
                read_bytes,
                total_bytes.max(1),
                format!("已恢复 {inserted} 条文档（{batches} 批）..."),
            );
        }
    }
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let message = format!(
        "BSON 恢复完成：写入 {inserted} 条文档到 {db_name}.{coll_name}（{batches} 批，{elapsed_ms} ms）"
    );
    emit_progress(
        &mut on_progress,
        task_id,
        total_bytes.max(1),
        total_bytes.max(1),
        message.clone(),
    );
    Ok(MongoBulkMutationResult {
        inserted_count: inserted,
        matched_count: 0,
        modified_count: 0,
        deleted_count: 0,
        elapsed_ms,
        message,
    })
}
