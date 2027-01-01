//! 单表流式拷贝流水线：源端 `stream_query_export` → 有界通道 → 独立写入线程逐批事务提交。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use oxihelm_db::query_export::{
    stream_query_export, ExportCell, ExportSink, ExportSummary, MAX_EXPORT_ROWS,
};
use oxihelm_db::sql_dump::quote_table;
use oxihelm_types::{ConnectionKind, ConnectionSummary, DbColumnMeta, OxiError, OxiResult};
use serde_json::Value as JsonValue;

use super::sql_build::{
    build_batch_insert_cells_sql, build_mysql_insert_chunks, build_pg_copy_sql,
    build_single_row_insert_cells_sql, encode_pg_copy_batch, InsertSqlSpec, TransferMode,
};
use super::{TablePlan, TransferProgress};

/// 有界通道容量（批次数）：源端快于目标端时最多积压的已生成 SQL 批次。
pub(super) const WRITER_QUEUE_CAPACITY: usize = 4;
/// 进度回调最小间隔，避免百万行时刷屏。
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(120);
/// MySQL/MariaDB 单条多行 INSERT 的安全字节上限（单趟按已序列化字节累加切批，避免 max_allowed_packet 失败）。
const MYSQL_MAX_INSERT_BYTES: usize = 1_000_000;

/// 写入线程批次载荷：普通 SQL 事务或 PostgreSQL COPY 文本流。
pub(super) enum BatchPayload {
    Sql(String),
    /// 同一事务内顺序执行的多条单行 SQL（Oracle 不支持多行 VALUES）。
    SqlBatch(Vec<String>),
    PgCopy(String),
}

pub(super) struct BatchMessage {
    pub(super) payload: BatchPayload,
    pub(super) rows: u64,
}

pub(super) struct CopiedTable {
    pub(super) rows: u64,
    pub(super) batches: usize,
}

pub(super) struct StreamTableArgs<'a> {
    pub(super) task_id: &'a str,
    pub(super) table_index: usize,
    pub(super) table_total: usize,
    pub(super) base_rows: u64,
    pub(super) base_percent: u32,
    pub(super) source_conn: &'a ConnectionSummary,
    pub(super) source_secret: Option<&'a str>,
    pub(super) source_kind: ConnectionKind,
    pub(super) source_db: Option<&'a str>,
    pub(super) target_conn: &'a ConnectionSummary,
    pub(super) target_secret: Option<&'a str>,
    pub(super) target_kind: ConnectionKind,
    pub(super) target_db: Option<&'a str>,
    pub(super) plan: &'a TablePlan,
    pub(super) mode: TransferMode,
    pub(super) batch_size: usize,
    pub(super) cancel: &'a Arc<AtomicBool>,
    pub(super) on_progress: &'a mut (dyn FnMut(JsonValue) + Send),
}

/// 流式读取单张源表：有界通道把批次 SQL 交给独立写入线程执行，当前批失败即中止。
pub(super) async fn stream_table_copy(args: StreamTableArgs<'_>) -> OxiResult<CopiedTable> {
    let StreamTableArgs {
        task_id,
        table_index,
        table_total,
        base_rows,
        base_percent,
        source_conn,
        source_secret,
        source_kind,
        source_db,
        target_conn,
        target_secret,
        target_kind,
        target_db,
        plan,
        mode,
        batch_size,
        cancel,
        on_progress,
    } = args;

    let select_sql = format!(
        "SELECT * FROM {}",
        quote_table(source_kind, source_db, &plan.source_table)
    );
    let pg_copy_sql = if target_kind == ConnectionKind::Postgres && mode != TransferMode::Upsert {
        Some(build_pg_copy_sql(
            target_db,
            &plan.target_table,
            &plan.target_cols,
        )?)
    } else {
        None
    };
    let (sender, receiver) = mpsc::sync_channel::<BatchMessage>(WRITER_QUEUE_CAPACITY);
    let table_rows_written = Arc::new(AtomicU64::new(0));
    let batches_written = Arc::new(AtomicU64::new(0));
    let writer_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let writer_cancelled = Arc::new(AtomicBool::new(false));

    // 写入线程：独立 OS 线程 + current_thread Tokio 运行时，逐批执行原子事务写入
    let writer = {
        let target_conn = target_conn.clone();
        let target_secret = target_secret.map(str::to_string);
        let target_db = target_db.map(str::to_string);
        let cancel = Arc::clone(cancel);
        let rows_written = Arc::clone(&table_rows_written);
        let batches_written = Arc::clone(&batches_written);
        let writer_error = Arc::clone(&writer_error);
        let writer_cancelled = Arc::clone(&writer_cancelled);
        let writer_pg_copy_sql = pg_copy_sql.clone();
        std::thread::Builder::new()
            .name("oxi-transfer-writer".to_string())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        if let Ok(mut guard) = writer_error.lock() {
                            *guard = Some(format!("初始化写入线程运行时失败：{e}"));
                        }
                        return;
                    }
                };
                runtime.block_on(async move {
                    let mut pg_writer: Option<oxihelm_db::bulk_write::PgCopyWriter> = None;
                    while let Ok(message) = receiver.recv() {
                        if cancel.load(Ordering::SeqCst) {
                            writer_cancelled.store(true, Ordering::SeqCst);
                            break;
                        }
                        let row_count = message.rows;
                        let result: OxiResult<u64> = match message.payload {
                            BatchPayload::Sql(sql) => oxihelm_db::execute_sql_batch_tx(
                                &target_conn,
                                target_secret.as_deref(),
                                target_db.as_deref(),
                                std::slice::from_ref(&sql),
                            )
                            .await
                            .map(|_| row_count),
                            BatchPayload::SqlBatch(statements) => {
                                oxihelm_db::execute_sql_batch_tx(
                                    &target_conn,
                                    target_secret.as_deref(),
                                    target_db.as_deref(),
                                    &statements,
                                )
                                .await
                                .map(|_| row_count)
                            }
                            BatchPayload::PgCopy(payload) => {
                                if pg_writer.is_none() {
                                    match oxihelm_db::bulk_write::PgCopyWriter::connect(
                                        &target_conn,
                                        target_secret.as_deref(),
                                        target_db.as_deref(),
                                    )
                                    .await
                                    {
                                        Ok(writer) => pg_writer = Some(writer),
                                        Err(e) => {
                                            if let Ok(mut guard) = writer_error.lock() {
                                                *guard = Some(format!("{e}"));
                                            }
                                            break;
                                        }
                                    }
                                }
                                match pg_writer
                                    .as_ref()
                                    .map(|w| w.copy_text(writer_pg_copy_sql.as_deref().unwrap_or_default(), payload))
                                {
                                    Some(fut) => match fut.await {
                                        Ok(server_rows) if server_rows == row_count => Ok(server_rows),
                                        Ok(server_rows) => Err(OxiError::Execution(format!(
                                            "PostgreSQL COPY 返回 {server_rows} 行，与发送的 {row_count} 行不一致"
                                        ))),
                                        Err(e) => Err(e),
                                    },
                                    None => Err(OxiError::Execution("PostgreSQL 写入通道未初始化".into())),
                                }
                            }
                        };
                        match result {
                            Ok(_) => {
                                rows_written.fetch_add(row_count, Ordering::SeqCst);
                                batches_written.fetch_add(1, Ordering::SeqCst);
                            }
                            Err(e) => {
                                if let Ok(mut guard) = writer_error.lock() {
                                    *guard = Some(format!("{e}"));
                                }
                                break;
                            }
                        }
                    }
                });
            })
            .map_err(|e| OxiError::Execution(format!("启动数据传输写入线程失败：{e}")))?
    };

    let mut sink = TransferSink {
        task_id: task_id.to_string(),
        table_index,
        table_total,
        base_rows,
        base_percent,
        target_kind,
        target_db: target_db.map(str::to_string),
        source_table: plan.source_table.clone(),
        target_table: plan.target_table.clone(),
        expected_columns: plan.source_cols.clone(),
        source_indices: plan.mappings.iter().map(|m| m.source_index).collect(),
        target_cols: plan.target_cols.clone(),
        target_metas: plan.target_metas.clone(),
        pk_cols: plan.pk_cols.clone(),
        mode,
        batch_size,
        pending: Vec::with_capacity(batch_size),
        sender: Some(sender),
        cancel: Arc::clone(cancel),
        rows_written: Arc::clone(&table_rows_written),
        writer_error: Arc::clone(&writer_error),
        writer_cancelled: Arc::clone(&writer_cancelled),
        on_progress,
        rows_read: 0,
        last_emit: Instant::now(),
        columns_checked: false,
    };

    let mut stream_result: OxiResult<ExportSummary> = stream_query_export(
        source_conn,
        source_secret,
        source_db,
        &select_sql,
        MAX_EXPORT_ROWS,
        &mut sink,
    )
    .await;
    if stream_result.is_ok() {
        if let Err(err) = sink.flush_batch(true) {
            stream_result = Err(err);
        }
    }
    sink.close_sender();
    let _ = tokio::task::spawn_blocking(move || {
        let _ = writer.join();
    })
    .await;

    let rows_written = table_rows_written.load(Ordering::SeqCst);
    let batches = batches_written.load(Ordering::SeqCst) as usize;
    let writer_failure = writer_error.lock().ok().and_then(|guard| guard.clone());
    let was_cancelled = cancel.load(Ordering::SeqCst) || writer_cancelled.load(Ordering::SeqCst);

    if was_cancelled {
        return Err(OxiError::Execution(format!(
            "数据传输已取消（目标表 {} 已提交 {rows_written} 行，未提交批次事务已回滚）",
            plan.target_table
        )));
    }
    if let Some(err) = writer_failure {
        return Err(OxiError::Execution(format!(
            "写入目标表 {} 失败（当前批次事务已回滚，已停止）：{err}",
            plan.target_table
        )));
    }
    match stream_result {
        Ok(summary) => {
            if summary.truncated {
                return Err(OxiError::Validation(format!(
                    "源表 {} 超过 {MAX_EXPORT_ROWS} 行流式上限，已中止（目标表已写入 {rows_written} 行，请拆分源表或改用 SQL 转储/导入）",
                    plan.source_table
                )));
            }
            Ok(CopiedTable {
                rows: rows_written,
                batches,
            })
        }
        Err(err) => Err(err),
    }
}

struct TransferSink<'a> {
    task_id: String,
    table_index: usize,
    table_total: usize,
    base_rows: u64,
    base_percent: u32,
    target_kind: ConnectionKind,
    target_db: Option<String>,
    source_table: String,
    target_table: String,
    /// 源表结构列（`SELECT *` 应返回的列名与顺序）。
    expected_columns: Vec<String>,
    /// 目标列按源列顺序对应的结果行下标（规划阶段确定的显式映射）。
    source_indices: Vec<usize>,
    target_cols: Vec<String>,
    target_metas: Vec<DbColumnMeta>,
    pk_cols: Vec<String>,
    mode: TransferMode,
    batch_size: usize,
    pending: Vec<Vec<ExportCell>>,
    sender: Option<mpsc::SyncSender<BatchMessage>>,
    cancel: Arc<AtomicBool>,
    rows_written: Arc<AtomicU64>,
    writer_error: Arc<Mutex<Option<String>>>,
    writer_cancelled: Arc<AtomicBool>,
    on_progress: &'a mut (dyn FnMut(JsonValue) + Send),
    rows_read: u64,
    last_emit: Instant,
    columns_checked: bool,
}

impl TransferSink<'_> {
    fn close_sender(&mut self) {
        self.sender.take();
    }

    fn total_rows(&self) -> u64 {
        self.base_rows + self.rows_written.load(Ordering::SeqCst)
    }

    fn check_interrupt(&self) -> OxiResult<()> {
        if self.cancel.load(Ordering::SeqCst) || self.writer_cancelled.load(Ordering::SeqCst) {
            return Err(OxiError::Execution("数据传输已取消".into()));
        }
        if let Some(err) = self
            .writer_error
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
        {
            return Err(OxiError::Execution(format!(
                "写入目标表 {} 失败（当前批次事务已回滚，已停止）：{err}",
                self.target_table
            )));
        }
        Ok(())
    }

    fn emit_event(
        &mut self,
        phase: &str,
        table: Option<&str>,
        table_index: usize,
        rows_copied: u64,
        percent: u32,
        message: String,
    ) {
        let payload = TransferProgress {
            task_id: self.task_id.clone(),
            phase: phase.to_string(),
            table: table.map(str::to_string),
            table_index,
            table_total: self.table_total,
            rows_copied,
            percent,
            message,
        };
        (self.on_progress)(serde_json::to_value(payload).unwrap_or(JsonValue::Null));
    }

    fn emit_copy_progress(&mut self, force: bool) {
        if !force && self.last_emit.elapsed() < PROGRESS_MIN_INTERVAL {
            return;
        }
        self.last_emit = Instant::now();
        let rows = self.total_rows();
        let table = self.target_table.clone();
        let message = format!(
            "表 {}/{}（{}）：已读取 {} 行，已提交 {} 行",
            self.table_index, self.table_total, table, self.rows_read, rows
        );
        self.emit_event(
            "copy",
            Some(&table),
            self.table_index,
            rows,
            self.base_percent,
            message,
        );
    }

    fn flush_batch(&mut self, force: bool) -> OxiResult<()> {
        loop {
            let take = if force {
                self.pending.len().min(self.batch_size)
            } else if self.pending.len() >= self.batch_size {
                self.batch_size
            } else {
                0
            };
            if take == 0 {
                return Ok(());
            }
            self.check_interrupt()?;
            let batch: Vec<Vec<ExportCell>> = self.pending.drain(..take).collect();
            self.send_rows(batch)?;
            self.rows_read += take as u64;
            self.emit_copy_progress(false);
        }
    }

    /// 发送一批行：PostgreSQL append/replace 走 COPY 文本流，其余（含 Upsert）走多行 INSERT；
    /// MySQL/MariaDB 单趟按已序列化字节上限切批，避免触发 max_allowed_packet 失败与重复格式化。
    fn send_rows(&mut self, rows: Vec<Vec<ExportCell>>) -> OxiResult<()> {
        if self.target_kind == ConnectionKind::Postgres && self.mode != TransferMode::Upsert {
            let payload = encode_pg_copy_batch(&rows, &self.target_metas)?;
            let row_count = rows.len() as u64;
            return self.send_message(BatchPayload::PgCopy(payload), row_count);
        }
        let spec = InsertSqlSpec {
            kind: self.target_kind,
            database: self.target_db.as_deref(),
            table: &self.target_table,
            target_cols: &self.target_cols,
            target_metas: &self.target_metas,
            pk_cols: &self.pk_cols,
            mode: self.mode,
        };
        if matches!(
            self.target_kind,
            ConnectionKind::Mysql | ConnectionKind::Mariadb
        ) {
            for (sql, chunk_rows) in
                build_mysql_insert_chunks(&spec, &rows, MYSQL_MAX_INSERT_BYTES)?
            {
                self.send_message(BatchPayload::Sql(sql), chunk_rows as u64)?;
            }
            return Ok(());
        }
        if self.target_kind == ConnectionKind::Oracle {
            let statements = build_single_row_insert_cells_sql(&spec, &rows)?;
            let row_count = rows.len() as u64;
            return self.send_message(BatchPayload::SqlBatch(statements), row_count);
        }
        let sql = build_batch_insert_cells_sql(&spec, &rows)?;
        let row_count = rows.len() as u64;
        self.send_message(BatchPayload::Sql(sql), row_count)
    }

    fn send_message(&mut self, payload: BatchPayload, rows: u64) -> OxiResult<()> {
        let send_result = self
            .sender
            .as_ref()
            .ok_or_else(|| OxiError::Execution("写入通道已关闭".into()))?
            .send(BatchMessage { payload, rows });
        if send_result.is_err() {
            self.check_interrupt()?;
            return Err(OxiError::Execution(format!(
                "写入目标表 {} 的写入线程已中止，当前批次事务已回滚",
                self.target_table
            )));
        }
        Ok(())
    }
}

impl ExportSink for TransferSink<'_> {
    fn on_columns(&mut self, columns: &[String]) -> OxiResult<()> {
        if columns != self.expected_columns.as_slice() {
            return Err(OxiError::Validation(format!(
                "源表 {} 结构与 SELECT * 返回列不一致（结构列：{}；查询列：{}），请刷新表结构后重试",
                self.source_table,
                self.expected_columns.join(", "),
                columns.join(", ")
            )));
        }
        self.columns_checked = true;
        Ok(())
    }

    fn on_rows(&mut self, rows: &[Vec<ExportCell>]) -> OxiResult<()> {
        if !self.columns_checked {
            return Err(OxiError::Execution(
                "源端未返回结果集列信息，无法校验列映射".into(),
            ));
        }
        self.check_interrupt()?;
        for (offset, row) in rows.iter().enumerate() {
            if row.len() != self.expected_columns.len() {
                return Err(OxiError::Validation(format!(
                    "源表 {} 待写入的第 {} 行列数 {} 与源表列数 {} 不一致",
                    self.source_table,
                    self.rows_read as usize + self.pending.len() + offset + 1,
                    row.len(),
                    self.expected_columns.len()
                )));
            }
            // 按规划阶段确定的源列→目标列显式映射取值（列名大小写差异不影响映射结果）
            let mut mapped_row = Vec::with_capacity(self.source_indices.len());
            for &source_index in &self.source_indices {
                mapped_row.push(
                    row.get(source_index)
                        .cloned()
                        .unwrap_or(ExportCell::Json(JsonValue::Null)),
                );
            }
            self.pending.push(mapped_row);
        }
        self.flush_batch(false)?;
        self.emit_copy_progress(true);
        Ok(())
    }
}
