//! SQL 转储 / 导入与批量事务的核心编排（独立模块，避免根 `lib.rs` 膨胀）。
//!
//! 安全要点：
//! - `db_import_sql` 在扣动扳机前流式扫描 `.sql` 文件内容并按最高风险语句定级；
//! - `db_import_data_file` 的 `Replace` 覆写模式按 `TRUNCATE TABLE` 升格为 L2；
//! - 批量事务与所有写操作统一经服务端 `enforce_risk_guard`（含驱动方言）。

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use oxihelm_types::{
    ActionDomain, DbBatchTxInput, DbBatchTxResult, DbDataImportConflictMode, DbDataPreviewInput,
    DbDataPreviewResult, DbDumpSqlInput, DbDumpSqlResult, DbImportDataInput, DbImportDataResult,
    DbImportSqlInput, DbImportSqlResult, DbSqlIoProgress, DbTriggerMeta, OxiError, OxiResult,
};

use crate::{ActiveBatchTxGuard, OxiHelmCore};

impl OxiHelmCore {
    /// 流式原子转储单表或整库为 `.sql` 文件（只读操作，支持实时进度与取消）。
    pub async fn db_dump_sql<F>(
        &self,
        input: DbDumpSqlInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<DbDumpSqlResult>
    where
        F: FnMut(DbSqlIoProgress),
    {
        let (conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_id.clone(), Arc::clone(&cancel_flag));
        }
        let res = oxihelm_db::sql_io::dump_sql_file(
            &conn,
            secret.as_deref(),
            &input,
            &task_id,
            cancel_flag,
            on_progress,
        )
        .await;
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(&task_id);
        }
        res
    }

    /// 流式导入 `.sql` 脚本文件（强制经 Rust 服务端风控复核，支持遇错继续与实时取消）。
    ///
    /// 风险定级不再依赖伪命令 `IMPORT SQL FILE ...`，而是流式扫描文件内的真实语句，
    /// 任一 `DROP` / `UPDATE` 无 WHERE / 高危函数等都会按原始级别命中并触发确认/口令校验。
    pub async fn db_import_sql<F>(
        &self,
        input: DbImportSqlInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<DbImportSqlResult>
    where
        F: FnMut(DbSqlIoProgress),
    {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let (assessment, worst_snippet) =
            self.assess_sql_file_risk(&raw_conn, input.file_path.trim())?;
        let audit_cmd = if worst_snippet.is_empty() {
            format!("IMPORT SQL FILE {}", input.file_path.trim())
        } else {
            format!(
                "IMPORT SQL FILE {} :: {}",
                input.file_path.trim(),
                worst_snippet.replace('\n', " ")
            )
        };
        self.enforce_risk_assessment(
            ActionDomain::Sql,
            &audit_cmd,
            &raw_conn.name,
            Some(&raw_conn.id),
            assessment,
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        // 若调用方已用同一 task_id 预注册取消标志（如按表恢复的两阶段筛选+导入），
        // 复用同一 Arc<AtomicBool>：前端只需用原 task_id 即可在筛选与导入阶段一致取消，
        // 且入口条目由外层调用方负责清理。
        let existing = self
            .sql_io_cancels
            .lock()
            .ok()
            .and_then(|guard| guard.get(&task_id).cloned());
        let (cancel_flag, owned_registration) = match existing {
            Some(flag) => (flag, false),
            None => (Arc::new(AtomicBool::new(false)), true),
        };
        if owned_registration {
            if let Ok(mut guard) = self.sql_io_cancels.lock() {
                guard.insert(task_id.clone(), Arc::clone(&cancel_flag));
            }
        }
        let res = oxihelm_db::sql_io::import_sql_file(
            &conn,
            secret.as_deref(),
            &input,
            &task_id,
            cancel_flag,
            on_progress,
        )
        .await;
        if owned_registration {
            if let Ok(mut guard) = self.sql_io_cancels.lock() {
                guard.remove(&task_id);
            }
        }
        res
    }

    /// 预览本地 CSV / JSON / NDJSON 文件结构、前 N 行与推断列类型（纯本地只读操作）。
    pub fn db_preview_data_file(
        &self,
        input: DbDataPreviewInput,
    ) -> OxiResult<DbDataPreviewResult> {
        oxihelm_db::data_import::preview_data_file(&input)
    }

    /// 向导式分批事务导入 CSV / JSON / NDJSON 数据到目标表（强制经服务端风控复核，支持进度与取消）。
    pub async fn db_import_data_file<F>(
        &self,
        input: DbImportDataInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<DbImportDataResult>
    where
        F: FnMut(DbSqlIoProgress),
    {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let table_trimmed = input.table.trim();
        let table_display = if table_trimmed.is_empty() {
            "unknown_table"
        } else {
            table_trimmed
        };
        // Replace 覆写模式会删除/替换冲突键的既有行，必须按 TRUNCATE/DELETE 口径升格 L2
        let pseudo_cmd = if input.conflict_mode == DbDataImportConflictMode::Replace {
            format!(
                "TRUNCATE TABLE {} /* REPLACE IMPORT DATA FILE {} */",
                table_display,
                input.file_path.trim()
            )
        } else {
            format!(
                "INSERT INTO {} /* IMPORT DATA FILE {} */",
                table_display,
                input.file_path.trim()
            )
        };
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &pseudo_cmd,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_id.clone(), Arc::clone(&cancel_flag));
        }
        let res = oxihelm_db::data_import::import_data_file(
            &conn,
            secret.as_deref(),
            &input,
            &task_id,
            cancel_flag,
            on_progress,
        )
        .await;
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(&task_id);
        }
        res
    }

    /// 读取指定表的触发器列表（表设计器「触发器」页签）。
    pub async fn db_list_triggers(
        &self,
        connection_id: &str,
        database: Option<&str>,
        table: &str,
    ) -> OxiResult<Vec<DbTriggerMeta>> {
        let (conn, secret) = self.load_db_conn_with_secret(connection_id).await?;
        oxihelm_db::triggers::list_table_triggers(&conn, secret.as_deref(), database, table).await
    }

    /// 取消正在进行的 SQL 导入或转储任务。
    pub fn db_cancel_sql_io(&self, task_id: &str) -> bool {
        if let Ok(guard) = self.sql_io_cancels.lock() {
            if let Some(flag) = guard.get(task_id.trim()) {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    /// 在单个数据库事务内原子执行多条写 SQL（整批经服务端风控校验 + 防重入保护）。
    pub async fn db_execute_batch_tx(&self, input: DbBatchTxInput) -> OxiResult<DbBatchTxResult> {
        let cleaned: Vec<String> = input
            .statements
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if cleaned.is_empty() {
            return Err(OxiError::Validation(
                "待提交的 SQL 语句不能为空".to_string(),
            ));
        }
        if cleaned.len() > 500 {
            return Err(OxiError::Validation(
                "单次原子事务最多支持 500 条语句，请分批提交".to_string(),
            ));
        }

        let (conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let combined = cleaned.join("\n");
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &combined,
            conn.env,
            &conn.name,
            Some(&conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;

        {
            let mut active = self
                .active_batch_tx
                .lock()
                .map_err(|_| OxiError::Execution("批量事务并发锁异常".to_string()))?;
            if !active.insert(conn.id.clone()) {
                return Err(OxiError::Validation(
                    "当前连接已有正在提交的批量事务，请稍候完成再操作".to_string(),
                ));
            }
        }
        let _guard = ActiveBatchTxGuard {
            set: Arc::clone(&self.active_batch_tx),
            conn_id: conn.id.clone(),
        };

        let effective = self.resolve_tunneled_db_conn(conn).await?;
        oxihelm_db::execute_sql_batch_tx(
            &effective,
            secret.as_deref(),
            input.database.as_deref(),
            &cleaned,
        )
        .await
    }
}
