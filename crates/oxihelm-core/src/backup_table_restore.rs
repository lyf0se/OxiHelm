//! 按表恢复 SQL 备份（迭代 C P1-6 + 审查修复 #5/#7/#8）。
//!
//! - 支持 MySQL / MariaDB / PostgreSQL / SQLite，其余引擎返回明确不支持错误；
//! - 通过 `oxihelm_db::table_restore::stream_table_restore_sql` **流式**筛选所选表语句并逐条写入
//!   随机命名、0600 权限的临时文件（`create_new` 防抢占，RAII 清理），保留原文件行号；
//! - 复用既有 `db_import_sql`（预扫描风控 + 事务导入 + 行号定位），错误行号按行映射还原为原备份行号；
//! - **MySQL/MariaDB 原子换表**：先把所选表导入到暂存表（`<表>__oxi_restore_<token>`），全部成功后用
//!   单条 `RENAME TABLE` 原子换表并清理旧表备份；任一步失败只清理暂存表，原表保持零变更；
//! - PostgreSQL / SQLite 在事务内导入（DDL 可回滚），失败原表保持不变；
//! - 支持进度回调与 `db_cancel_sql_io(task_id)` 取消；所选表在备份文件中不存在时直接报错且零写入。

use std::fs::{self, File, OpenOptions};
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use oxihelm_types::{
    ActionDomain, ConnectionKind, ConnectionSummary, DbImportSqlInput, DbImportSqlResult,
    DbSqlIoProgress, DbTableRestoreInput, OxiError, OxiResult,
};

mod mysql_staging;

use crate::OxiHelmCore;
use mysql_staging::build_mysql_swap_plan;

/// 临时过滤 SQL 文件的 RAII 清理守卫。
struct TempSqlFile(PathBuf);

impl Drop for TempSqlFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// 取消注册的 RAII 守卫：任务结束/失败/取消后自动从 `sql_io_cancels` 移除。
struct CancelRegistration<'a> {
    core: &'a OxiHelmCore,
    task_id: String,
}

impl Drop for CancelRegistration<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.core.sql_io_cancels.lock() {
            guard.remove(&self.task_id);
        }
    }
}

/// 生成不可预测的任务/暂存表令牌（OS 随机种子的 `RandomState` + 时间 + pid + 序号混合）。
pub(crate) fn random_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::AtomicU64;
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(SEQ.fetch_add(1, Ordering::Relaxed));
    hasher.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    hasher.write_u32(std::process::id());
    format!("{:016x}", hasher.finish())
}

/// 以随机文件名 + `create_new`（Unix 0600）安全创建临时 SQL 文件。
fn create_secure_temp_sql() -> OxiResult<(PathBuf, File)> {
    let mut last_err: Option<String> = None;
    for _ in 0..8 {
        let path = std::env::temp_dir().join(format!(
            "oxihelm_restore_{}_{}.sql",
            std::process::id(),
            random_token()
        ));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                last_err = Some(err.to_string());
            }
            Err(err) => {
                return Err(OxiError::Execution(format!(
                    "创建按表恢复临时文件失败（{}）: {err}",
                    path.display()
                )))
            }
        }
    }
    Err(OxiError::Execution(format!(
        "创建按表恢复临时文件失败（多次重名）: {}",
        last_err.unwrap_or_default()
    )))
}

fn remap_oxi_error(err: OxiError, line_map: &[oxihelm_db::table_restore::LineRemap]) -> OxiError {
    match err {
        OxiError::Execution(message) => OxiError::Execution(
            oxihelm_db::table_restore::remap_import_error_lines(&message, line_map),
        ),
        other => other,
    }
}

impl OxiHelmCore {
    /// 按表恢复 SQL 备份：仅导入备份文件中属于 `input.tables` 的表结构/索引/数据语句。
    pub async fn restore_sql_backup_tables(
        &self,
        input: DbTableRestoreInput,
    ) -> OxiResult<DbImportSqlResult> {
        let task_id = input.task_id.clone();
        self.restore_sql_backup_tables_with_progress(input, task_id, |_| {})
            .await
    }

    /// 按表恢复（带进度回调与可取消任务 ID）：`task_id` 可通过 `db_cancel_sql_io` 取消筛选阶段。
    pub async fn restore_sql_backup_tables_with_progress<F>(
        &self,
        input: DbTableRestoreInput,
        task_id: Option<String>,
        mut on_progress: F,
    ) -> OxiResult<DbImportSqlResult>
    where
        F: FnMut(DbSqlIoProgress),
    {
        let raw_path = input.file_path.trim();
        if raw_path.is_empty() {
            return Err(OxiError::Validation("备份 SQL 文件路径不能为空".into()));
        }
        let file = PathBuf::from(raw_path);
        if !file.is_file() {
            return Err(OxiError::Validation(format!(
                "备份 SQL 文件不存在：{}",
                file.display()
            )));
        }
        let (raw_conn, _secret) = self.load_conn_with_secret(&input.connection_id)?;
        let kind = raw_conn.kind;
        if !matches!(
            kind,
            ConnectionKind::Mysql
                | ConnectionKind::Mariadb
                | ConnectionKind::Postgres
                | ConnectionKind::Sqlite
        ) {
            return Err(OxiError::NotImplemented(
                "按表恢复暂仅支持 MySQL / MariaDB / PostgreSQL / SQLite".into(),
            ));
        }
        let canonical = fs::canonicalize(&file).map_err(|e| {
            OxiError::Validation(format!(
                "解析备份 SQL 文件路径失败（{}）: {e}",
                file.display()
            ))
        })?;
        // 保留 UNC 路径（`\\?\UNC\server\share` → `\\server\share`），不误伤网络共享前缀
        let canonical_path = crate::backup_paths::strip_verbatim_prefix(canonical);
        let canonical_text = canonical_path.to_string_lossy().into_owned();
        let selected = oxihelm_db::table_restore::parse_selected_tables(&input.tables)?;

        let effective_task_id = task_id
            .or_else(|| input.task_id.clone())
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| format!("table_restore_{}", random_token()));
        let cancel_flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(effective_task_id.clone(), Arc::clone(&cancel_flag));
        }
        let _cancel_registration = CancelRegistration {
            core: self,
            task_id: effective_task_id.clone(),
        };

        // MySQL/MariaDB 的 DDL 会隐式提交，无法靠事务回滚：走暂存表 + 原子换表
        let use_staging = matches!(kind, ConnectionKind::Mysql | ConnectionKind::Mariadb);
        let staging = if use_staging {
            Some(oxihelm_db::table_restore::plan_mysql_staging_tables(
                &input.tables,
                &random_token(),
            )?)
        } else {
            None
        };

        let (temp_path, temp_file) = create_secure_temp_sql()?;
        let _temp_guard = TempSqlFile(temp_path.clone());
        let mut writer = BufWriter::with_capacity(64 * 1024, temp_file);
        let progress_task_id = effective_task_id.clone();
        let summary = oxihelm_db::table_restore::stream_table_restore_sql(
            &canonical_text,
            &oxihelm_db::table_restore::TableRestoreOptions {
                kind,
                tables: &input.tables,
                renames: staging.as_deref(),
                cancel: &cancel_flag,
            },
            &mut writer,
            &mut |p| {
                on_progress(DbSqlIoProgress {
                    task_id: progress_task_id.clone(),
                    phase: "table_restore".into(),
                    current: p.bytes_read,
                    total: p.total_bytes.max(1),
                    current_item: format!("筛选第 {} 行", p.line_no),
                    message: format!(
                        "正在筛选按表恢复语句（第 {} 行，已保留 {} 条，跳过 {} 条）",
                        p.line_no, p.statements_kept, p.skipped_statements
                    ),
                });
            },
        )?;
        drop(writer);

        let missing: Vec<String> = selected
            .iter()
            .filter(|sel| {
                !summary
                    .found_tables
                    .iter()
                    .any(|found| found.eq_ignore_ascii_case(&sel.display))
            })
            .map(|sel| sel.display.clone())
            .collect();
        if !missing.is_empty() {
            return Err(OxiError::Validation(format!(
                "备份文件中未找到所选表的语句：{}（未执行任何恢复）",
                missing.join("、")
            )));
        }
        if summary.statement_count == 0 {
            return Err(OxiError::Validation(
                "备份文件中没有可恢复的语句（未执行任何恢复）".into(),
            ));
        }

        let db_override = input
            .database
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        // 导入阶段沿用同一任务 ID：前端进度订阅与 db_cancel_sql_io 取消在筛选/导入两阶段一致生效
        let import_task_id = effective_task_id.clone();
        let import_result = self
            .db_import_sql(
                DbImportSqlInput {
                    connection_id: input.connection_id.clone(),
                    database: db_override.clone(),
                    file_path: temp_path.to_string_lossy().into_owned(),
                    continue_on_error: false,
                    confirmed: input.confirmed,
                    confirm_phrase: input.confirm_phrase.clone(),
                },
                import_task_id,
                &mut on_progress,
            )
            .await;

        let mut swap_note = String::new();
        match import_result {
            Err(err) => {
                if let Some(staging_tables) = staging.as_deref() {
                    self.cleanup_mysql_staging(
                        &input.connection_id,
                        db_override.as_deref(),
                        staging_tables,
                    )
                    .await;
                }
                Err(remap_oxi_error(err, &summary.line_map))
            }
            Ok(res) if res.failed_count > 0 => {
                if let Some(staging_tables) = staging.as_deref() {
                    self.cleanup_mysql_staging(
                        &input.connection_id,
                        db_override.as_deref(),
                        staging_tables,
                    )
                    .await;
                }
                let mapped = remap_oxi_error(OxiError::Execution(res.message), &summary.line_map);
                Err(mapped)
            }
            Ok(res) => {
                if let Some(staging_tables) = staging.as_deref() {
                    // 仅 MySQL/MariaDB 暂存表路径需要换表前取消检查（换表前原表保持不变，提示属实）；
                    // PG/SQLite 等事务型引擎的取消由导入层在提交前检查并回滚，提交成功即已生效。
                    if cancel_flag.load(Ordering::SeqCst) {
                        self.cleanup_mysql_staging(
                            &input.connection_id,
                            db_override.as_deref(),
                            staging_tables,
                        )
                        .await;
                        return Err(OxiError::Execution(
                            "已取消按表恢复（换表前中止，原表保持不变）".into(),
                        ));
                    }
                    self.swap_mysql_staging(
                        &raw_conn,
                        db_override.as_deref(),
                        staging_tables,
                        input.confirmed,
                        input.confirm_phrase.as_deref(),
                    )
                    .await?;
                    swap_note = "（MySQL 暂存表原子换表完成）".to_string();
                }
                let rewrite_note = if summary.rewritten_statements > 0 {
                    format!("，改写语句 {} 条", summary.rewritten_statements)
                } else {
                    String::new()
                };
                let line_note = if summary.line_map.is_empty() {
                    String::new()
                } else {
                    format!("，行号映射 {} 条", summary.line_map.len())
                };
                Ok(DbImportSqlResult {
                    message: format!(
                        "已按表恢复 {} 张表（{} 条语句，跳过其它表语句 {} 条{rewrite_note}{line_note}）：{}{}",
                        summary.found_tables.len(),
                        summary.statement_count,
                        summary.skipped_statements,
                        res.message,
                        swap_note
                    ),
                    ..res
                })
            }
        }
    }

    /// 失败路径清理 MySQL 暂存表（best-effort，不覆盖原始错误）。
    async fn cleanup_mysql_staging(
        &self,
        connection_id: &str,
        db_override: Option<&str>,
        staging: &[oxihelm_db::table_restore::StagingTable],
    ) {
        let Ok((raw_conn, secret)) = self.load_conn_with_secret(connection_id) else {
            return;
        };
        let kind = raw_conn.kind;
        let Ok(conn) = self.resolve_tunneled_db_conn(raw_conn).await else {
            return;
        };
        let plan = build_mysql_swap_plan(kind, db_override, staging, &[]);
        for stmt in &plan.cleanup_staging_sqls {
            let _ = oxihelm_db::execute_sql_cancellable(
                &conn,
                secret.as_deref(),
                db_override,
                stmt,
                None,
            )
            .await;
        }
    }

    /// MySQL/MariaDB 换表：单条原子 `RENAME TABLE` 成功后清理旧表备份；失败则清理暂存表并报错，
    /// 原表保持不变。
    async fn swap_mysql_staging(
        &self,
        raw_conn: &ConnectionSummary,
        db_override: Option<&str>,
        staging: &[oxihelm_db::table_restore::StagingTable],
        confirmed: bool,
        confirm_phrase: Option<&str>,
    ) -> OxiResult<()> {
        let (raw_conn, secret) = self.load_conn_with_secret(&raw_conn.id)?;
        let kind = raw_conn.kind;
        let env = raw_conn.env;
        let name = raw_conn.name.clone();
        let id = raw_conn.id.clone();
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let db_for_list = db_override
            .map(str::to_string)
            .or_else(|| {
                conn.database
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_default();
        let existing: Vec<String> =
            oxihelm_db::list_database_tables(&conn, secret.as_deref(), &db_for_list)
                .await
                .map(|tables| tables.into_iter().map(|t| t.name).collect())
                .unwrap_or_default();
        let plan = build_mysql_swap_plan(kind, db_override, staging, &existing);
        if plan.rename_sql.is_empty() {
            return Ok(());
        }
        let fail = |msg: String| OxiError::Execution(msg);
        if let Err(err) = self.enforce_risk_guard(
            ActionDomain::Sql,
            &plan.risk_preview(),
            env,
            &name,
            Some(&id),
            confirmed,
            confirm_phrase,
        ) {
            for stmt in &plan.cleanup_staging_sqls {
                let _ = oxihelm_db::execute_sql_cancellable(
                    &conn,
                    secret.as_deref(),
                    db_override,
                    stmt,
                    None,
                )
                .await;
            }
            return Err(err);
        }
        if let Err(err) = oxihelm_db::execute_sql_cancellable(
            &conn,
            secret.as_deref(),
            db_override,
            &plan.rename_sql,
            None,
        )
        .await
        {
            for stmt in &plan.cleanup_staging_sqls {
                let _ = oxihelm_db::execute_sql_cancellable(
                    &conn,
                    secret.as_deref(),
                    db_override,
                    stmt,
                    None,
                )
                .await;
            }
            return Err(fail(format!("按表恢复换表失败（原表保持不变）：{err}")));
        }
        for stmt in &plan.drop_backup_sqls {
            let _ = oxihelm_db::execute_sql_cancellable(
                &conn,
                secret.as_deref(),
                db_override,
                stmt,
                None,
            )
            .await;
        }
        Ok(())
    }
}
