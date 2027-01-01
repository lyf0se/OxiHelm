//! 跨库数据传输执行器（迭代 C P1-5）：流式分页读 → 批量事务写。
//!
//! - 源端通过 `oxihelm_db::query_export::stream_query_export` 流式读取，不受 2000 行预览截断限制；
//! - 目标端按批构造多行 INSERT（append / replace / upsert），每批经 `execute_sql_batch_tx` 原子提交；
//! - 写入由独立 OS 线程 + 轻量 Tokio 运行时消费有界通道，内存占用恒定，源读取再快也不会把整表堆进内存；
//! - 全部写语句（含自动建表 `CREATE TABLE IF NOT EXISTS` 与 replace 前置清空）在启动前一次性经服务端
//!   `enforce_risk_guard` 风控评估，只读连接直接拒绝；
//! - 支持多表批量、自动建表、任务取消（`db_cancel_transfer`）与 JSON 进度事件（`TransferProgress`）。
//!
//! 对外以 JSON 字符串/`serde_json::Value` 暴露，便于 Tauri、`oxh` CLI 与 `oxihelm-mcp` 同源复用。

mod plan;
mod sql_build;
mod stream;
mod validate;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use oxihelm_types::{ActionDomain, DbColumnMeta, OxiError, OxiResult};
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use crate::{ActiveBatchTxGuard, OxiHelmCore};
use plan::plan_auto_create;
use sql_build::{
    build_clear_target_sql, build_risk_command, collect_primary_keys, ensure_supported_source_kind,
    ensure_supported_target_kind, resolve_column_mapping, table_basename, ColumnMapping,
    RiskCommandSpec, TransferMode,
};
use stream::{stream_table_copy, StreamTableArgs};
use validate::{
    cancelled_error, effective_database, endpoint_storage_key, is_table_not_found_error,
    normalize_source_tables, qualify_target_tables, resolve_target_tables,
    same_connection_table_overlap, TransferEndpoints,
};

/// 单批最大行数（避免构造超长 SQL 语句）。
const MAX_BATCH_SIZE: usize = 2000;

/// 数据传输请求（JSON 字段 camelCase，与前端 `TransferDataInput` 一一对应）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransferInput {
    pub source_connection_id: String,
    #[serde(default)]
    pub source_database: Option<String>,
    pub source_tables: Vec<String>,
    pub target_connection_id: String,
    #[serde(default)]
    pub target_database: Option<String>,
    #[serde(default)]
    pub target_tables: Vec<String>,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub auto_create: bool,
    #[serde(default)]
    pub batch_size: Option<usize>,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferTableResult {
    source_table: String,
    target_table: String,
    rows_copied: u64,
    batches: usize,
    created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferResult {
    tables: Vec<TransferTableResult>,
    total_rows: u64,
    total_batches: usize,
    elapsed_ms: u64,
    message: String,
}

/// 推送给前端的进度事件（`db-transfer-progress`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TransferProgress {
    task_id: String,
    phase: String,
    table: Option<String>,
    table_index: usize,
    table_total: usize,
    rows_copied: u64,
    percent: u32,
    message: String,
}

/// 单张表的执行计划（规划阶段确定，执行阶段只读）。
struct TablePlan {
    source_table: String,
    target_table: String,
    /// 源表列名（`SELECT *` 返回列顺序，用于校验源端列与结构一致）。
    source_cols: Vec<String>,
    /// 源列 → 目标列显式映射（规划阶段忽略大小写解析一次，写入阶段按 `source_index` 取值）。
    mappings: Vec<ColumnMapping>,
    target_cols: Vec<String>,
    target_metas: Vec<DbColumnMeta>,
    pk_cols: Vec<String>,
    created: bool,
    create_statements: Vec<String>,
    will_clear: bool,
    risk_sql: String,
}

/// 进度事件发射器：绑定任务与表总数，逐事件向调用方推送 `TransferProgress`。
pub(super) struct ProgressEmitter<'a> {
    pub(super) on_progress: &'a mut (dyn FnMut(JsonValue) + Send),
    pub(super) task_id: &'a str,
    pub(super) table_total: usize,
}

impl ProgressEmitter<'_> {
    pub(super) fn emit(
        &mut self,
        phase: &str,
        table: Option<&str>,
        table_index: usize,
        rows_copied: u64,
        percent: u32,
        message: String,
    ) {
        let payload = TransferProgress {
            task_id: self.task_id.to_string(),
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
}

impl OxiHelmCore {
    /// 跨库/多表数据传输（JSON 请求 → JSON 结果；Tauri / CLI / MCP 同源入口）。
    pub async fn db_transfer_data<F>(
        &self,
        input_json: &str,
        task_id: String,
        mut on_progress: F,
    ) -> OxiResult<JsonValue>
    where
        F: FnMut(JsonValue) + Send,
    {
        let input: TransferInput = serde_json::from_str(input_json)
            .map_err(|e| OxiError::Validation(format!("数据传输请求解析失败：{e}")))?;
        let task_key = task_id.trim().to_string();
        if task_key.is_empty() {
            return Err(OxiError::Validation("数据传输任务 ID 不能为空".into()));
        }
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_key.clone(), Arc::clone(&cancel_flag));
        }
        let outcome = self
            .run_transfer(input, &task_key, &cancel_flag, &mut on_progress)
            .await;
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(&task_key);
        }
        outcome.map(|result| serde_json::to_value(result).unwrap_or(JsonValue::Null))
    }

    /// 取消正在运行的数据传输任务；返回 `false` 表示任务不存在或已结束。
    pub fn db_cancel_transfer(&self, task_id: &str) -> bool {
        let key = task_id.trim();
        if key.is_empty() {
            return false;
        }
        if let Ok(guard) = self.sql_io_cancels.lock() {
            if let Some(flag) = guard.get(key) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    async fn run_transfer(
        &self,
        input: TransferInput,
        task_id: &str,
        cancel: &Arc<AtomicBool>,
        on_progress: &mut (dyn FnMut(JsonValue) + Send),
    ) -> OxiResult<TransferResult> {
        let started = Instant::now();
        let mode = TransferMode::parse(&input.mode)?;
        let source_tables = normalize_source_tables(&input.source_tables)?;
        let target_tables = resolve_target_tables(&input.target_tables, &source_tables)?;
        let table_total = source_tables.len();

        let (source_raw, source_secret) =
            self.load_conn_with_secret(&input.source_connection_id)?;
        let (target_raw, target_secret) =
            self.load_conn_with_secret(&input.target_connection_id)?;
        ensure_supported_source_kind(source_raw.kind)?;
        ensure_supported_target_kind(target_raw.kind, mode)?;
        self.ensure_connection_writable(&target_raw.id)?;
        let source_conn = self.resolve_tunneled_db_conn(source_raw).await?;
        let target_conn = self.resolve_tunneled_db_conn(target_raw).await?;
        let source_db = effective_database(&source_conn, input.source_database.as_deref());
        let target_db = effective_database(&target_conn, input.target_database.as_deref());
        let source_kind = source_conn.kind;
        let target_kind = target_conn.kind;
        // Oracle 显式指定目标 Schema（OWNER）时把目标表限定为 OWNER.TABLE，避免写入连接默认用户 Schema
        let target_tables =
            qualify_target_tables(target_kind, input.target_database.as_deref(), target_tables);
        // 未显式指定时按引擎默认批大小（PostgreSQL COPY / MySQL 字节自适应批采用更大默认批次）
        let batch_size = input
            .batch_size
            .unwrap_or_else(|| sql_build::default_batch_size_for(target_kind))
            .clamp(1, MAX_BATCH_SIZE);

        // 同连接、同数据库作用域内源表与目标表存在交集时直接拒绝：
        // replace/upsert 的前置清空或流式写入会破坏仍在读取的源数据，必须在规划阶段（任何写入之前）失败。
        let source_storage = endpoint_storage_key(source_kind, &source_conn.id, &source_conn.host);
        let target_storage = endpoint_storage_key(target_kind, &target_conn.id, &target_conn.host);
        let overlap = same_connection_table_overlap(&TransferEndpoints {
            source_storage_key: &source_storage,
            target_storage_key: &target_storage,
            source_database: source_db.as_deref(),
            target_database: target_db.as_deref(),
            source_tables: &source_tables,
            target_tables: &target_tables,
        });
        if !overlap.is_empty() {
            return Err(OxiError::Validation(format!(
                "源表与目标表在同一连接的同一数据库内存在交集：{}；无法在同一连接内传输同名表（清空或写入会破坏仍在读取的源数据），请改用其它连接/目标库或修改目标表名",
                overlap.join("、")
            )));
        }

        ProgressEmitter {
            on_progress: &mut *on_progress,
            task_id,
            table_total,
        }
        .emit(
            "planning",
            None,
            0,
            0,
            0,
            format!("正在读取源/目标表结构并生成执行计划（{table_total} 张表）..."),
        );

        // 规划阶段：逐表解析源/目标结构、自动建表 DDL、主键与风控代表性命令
        let mut plans: Vec<TablePlan> = Vec::with_capacity(table_total);
        // 同一批次中先规划的自动建表目标（小写基名），供后续表的外键可用性判定
        let mut prior_batch_targets: HashSet<String> = HashSet::new();
        for (source_table, target_table) in source_tables.iter().zip(target_tables.iter()) {
            let source_struct = oxihelm_db::fetch_table_structure(
                &source_conn,
                source_secret.as_deref(),
                source_db.as_deref(),
                source_table,
            )
            .await
            .map_err(|e| OxiError::Validation(format!("读取源表 {source_table} 结构失败：{e}")))?;
            if source_struct.columns.is_empty() {
                return Err(OxiError::Validation(format!(
                    "源表 {source_table} 未读取到字段结构，无法确定写入列"
                )));
            }
            let source_cols: Vec<String> = source_struct
                .columns
                .iter()
                .map(|c| c.name.clone())
                .collect();

            let existing_target = match oxihelm_db::fetch_table_structure(
                &target_conn,
                target_secret.as_deref(),
                target_db.as_deref(),
                target_table,
            )
            .await
            {
                Ok(st) if !st.columns.is_empty() => Some(st),
                Ok(_) => None,
                Err(err) => {
                    let message = err.to_string();
                    if is_table_not_found_error(target_kind, &message) {
                        None
                    } else {
                        return Err(OxiError::Execution(format!(
                            "读取目标表 {target_table} 结构失败（非缺表错误，已中止）：{message}"
                        )));
                    }
                }
            };

            let (mapped_meta, create_statements, created) = if let Some(st) = existing_target {
                (st.columns, Vec::new(), false)
            } else if input.auto_create {
                let (mapped, statements) = plan_auto_create(
                    &target_conn,
                    target_secret.as_deref(),
                    target_db.as_deref(),
                    target_kind,
                    target_table,
                    &source_struct,
                    &prior_batch_targets,
                )
                .await?;
                (mapped, statements, true)
            } else {
                return Err(OxiError::Validation(format!(
                    "目标表 {target_table} 不存在或无法读取结构；如需自动建表请开启 autoCreate（复制列、主键、可移植默认值、索引与可用外键）"
                )));
            };

            let mappings = resolve_column_mapping(&source_cols, &mapped_meta)?;
            let target_cols: Vec<String> = mappings.iter().map(|m| m.target_name.clone()).collect();
            let target_metas: Vec<DbColumnMeta> =
                mappings.iter().map(|m| m.target_meta.clone()).collect();
            let pk_cols = collect_primary_keys(&mapped_meta);
            if mode == TransferMode::Upsert && pk_cols.is_empty() {
                return Err(OxiError::Validation(format!(
                    "Upsert 模式需要目标表 {target_table} 具有主键（当前未识别到主键列），请改用 append / replace 或为目标表补充主键"
                )));
            }
            let will_clear = mode == TransferMode::Replace && !created;
            let create_risk = (!create_statements.is_empty()).then(|| {
                create_statements.join(
                    "
",
                )
            });
            let risk_sql = build_risk_command(&RiskCommandSpec {
                kind: target_kind,
                database: target_db.as_deref(),
                table: target_table,
                insert_cols: &target_cols,
                pk_cols: &pk_cols,
                mode,
                will_clear,
                create_sql: create_risk.as_deref(),
            })?;
            plans.push(TablePlan {
                source_table: source_table.clone(),
                target_table: target_table.clone(),
                source_cols,
                mappings,
                target_cols,
                target_metas,
                pk_cols,
                created,
                create_statements,
                will_clear,
                risk_sql,
            });
            prior_batch_targets.insert(table_basename(target_table).to_ascii_lowercase());
        }

        // 一次性服务端风控评估：覆盖全部表的建表 / 清空 / 写入语句（只读连接在此被拒）
        let combined_risk = plans
            .iter()
            .map(|plan| plan.risk_sql.clone())
            .collect::<Vec<_>>()
            .join("\n");
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &combined_risk,
            target_conn.env,
            &target_conn.name,
            Some(&target_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;

        // 同一目标连接同一时刻只允许一个数据传输或批量事务写入
        {
            let mut active = self
                .active_batch_tx
                .lock()
                .map_err(|_| OxiError::Execution("批量事务并发锁异常".to_string()))?;
            if !active.insert(target_conn.id.clone()) {
                return Err(OxiError::Validation(
                    "当前连接已有正在提交的批量事务或数据传输，请稍候完成再操作".to_string(),
                ));
            }
        }
        let _tx_guard = ActiveBatchTxGuard {
            set: Arc::clone(&self.active_batch_tx),
            conn_id: target_conn.id.clone(),
        };

        let mut table_results: Vec<TransferTableResult> = Vec::with_capacity(table_total);
        let mut total_rows: u64 = 0;
        let mut total_batches: usize = 0;

        for (idx, plan) in plans.iter().enumerate() {
            let table_index = idx + 1;
            let base_percent = if table_total == 0 {
                100
            } else {
                (((table_index - 1) as f64 / table_total as f64) * 100.0).round() as u32
            };
            if cancel.load(Ordering::SeqCst) {
                ProgressEmitter {
                    on_progress: &mut *on_progress,
                    task_id,
                    table_total,
                }
                .emit(
                    "cancelled",
                    Some(&plan.target_table),
                    table_index,
                    total_rows,
                    base_percent,
                    "数据传输已取消".into(),
                );
                return Err(cancelled_error(idx, table_total, total_rows));
            }

            // 1) 自动建表（仅新建表时执行）
            if !plan.create_statements.is_empty() {
                ProgressEmitter {
                    on_progress: &mut *on_progress,
                    task_id,
                    table_total,
                }
                .emit(
                    "create_table",
                    Some(&plan.target_table),
                    table_index,
                    total_rows,
                    base_percent,
                    format!("正在自动创建目标表 {} ...", plan.target_table),
                );
                oxihelm_db::execute_sql_batch_tx(
                    &target_conn,
                    target_secret.as_deref(),
                    target_db.as_deref(),
                    &plan.create_statements,
                )
                .await
                .map_err(|e| {
                    OxiError::Execution(format!("自动创建目标表 {} 失败：{e}", plan.target_table))
                })?;
            }

            // 2) replace 模式前置清空（独立步骤、不可回滚；仅目标表原本存在时执行）
            if plan.will_clear {
                ProgressEmitter {
                    on_progress: &mut *on_progress,
                    task_id,
                    table_total,
                }
                .emit(
                    "truncate",
                    Some(&plan.target_table),
                    table_index,
                    total_rows,
                    base_percent,
                    format!("正在清空目标表 {}（不可回滚）...", plan.target_table),
                );
                let clear_sql =
                    build_clear_target_sql(target_kind, target_db.as_deref(), &plan.target_table);
                oxihelm_db::execute_sql_batch_tx(
                    &target_conn,
                    target_secret.as_deref(),
                    target_db.as_deref(),
                    &[clear_sql],
                )
                .await
                .map_err(|e| {
                    OxiError::Execution(format!(
                        "清空目标表 {} 失败（清空不可回滚，已终止传输）：{e}",
                        plan.target_table
                    ))
                })?;
            }

            // 3) 流式读取源表并批量事务写入目标表
            let copied = stream_table_copy(StreamTableArgs {
                task_id,
                table_index,
                table_total,
                base_rows: total_rows,
                base_percent,
                source_conn: &source_conn,
                source_secret: source_secret.as_deref(),
                source_kind,
                source_db: source_db.as_deref(),
                target_conn: &target_conn,
                target_secret: target_secret.as_deref(),
                target_kind,
                target_db: target_db.as_deref(),
                plan,
                mode,
                batch_size,
                cancel,
                on_progress,
            })
            .await;

            match copied {
                Ok(copied) => {
                    total_rows += copied.rows;
                    total_batches += copied.batches;
                    let done_percent = if table_total == 0 {
                        100
                    } else {
                        ((table_index as f64 / table_total as f64) * 100.0).round() as u32
                    };
                    ProgressEmitter {
                        on_progress: &mut *on_progress,
                        task_id,
                        table_total,
                    }
                    .emit(
                        "table_done",
                        Some(&plan.target_table),
                        table_index,
                        total_rows,
                        done_percent,
                        format!(
                            "表 {table_index}/{table_total}（{} → {}）完成：写入 {} 行",
                            plan.source_table, plan.target_table, copied.rows
                        ),
                    );
                    table_results.push(TransferTableResult {
                        source_table: plan.source_table.clone(),
                        target_table: plan.target_table.clone(),
                        rows_copied: copied.rows,
                        batches: copied.batches,
                        created: plan.created,
                    });
                }
                Err(err) => {
                    if cancel.load(Ordering::SeqCst) {
                        ProgressEmitter {
                            on_progress: &mut *on_progress,
                            task_id,
                            table_total,
                        }
                        .emit(
                            "cancelled",
                            Some(&plan.target_table),
                            table_index,
                            total_rows,
                            base_percent,
                            "数据传输已取消".into(),
                        );
                        return Err(cancelled_error(idx, table_total, total_rows));
                    }
                    return Err(err);
                }
            }
        }

        let elapsed_ms = started.elapsed().as_millis() as u64;
        let message = format!(
            "传输完成：共写入 {total_rows} 行（{table_total} 张表，{total_batches} 个事务批次，耗时 {elapsed_ms} ms）"
        );
        ProgressEmitter {
            on_progress: &mut *on_progress,
            task_id,
            table_total,
        }
        .emit("done", None, table_total, total_rows, 100, message.clone());
        Ok(TransferResult {
            tables: table_results,
            total_rows,
            total_batches,
            elapsed_ms,
            message,
        })
    }
}

#[cfg(test)]
mod tests;
