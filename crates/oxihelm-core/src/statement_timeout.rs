//! 语句超时模型（迭代 C P1-1）：对标 DBX `StatementTimeout::{Cancel, Detach, Unlimited}`。
//!
//! - 读（`StatementScope::Read`）：默认 60 秒，超时后向服务端发送取消请求（`Cancel`）；
//! - 写（`StatementScope::Write`）：默认 0（不设限）；一旦配置正数时限，超时仅停止等待（`Detach`），
//!   不向服务端发送取消，由目标库继续完成并在错误中提示用户核对最终状态；
//! - DDL 与其它管理语句（`StatementScope::Ddl`）：始终不限时（`Unlimited`）。
//!
//! 覆盖范围（与实现保持同步）：
//! - **已覆盖**：`OxiHelmCore::db_execute_query`（单语句，经 `sql_scope` 分类套用 Cancel/Detach/Unlimited）、
//!   `db_explain_query` 与 MongoDB 查询/聚合/索引读取（`run_read_with_policy`，超时停止等待并明确报错）；
//! - **不覆盖**：原生多结果集 `db_execute_multi_result` 与手动事务会话 `db_execute_in_transaction`
//!   （`oxihelm-db::multi_query`，面向交互式会话，当前沿用驱动自身超时/无语句级超时），
//!   以及数据导入、数据传输、SQL 转储等长任务（分别由取消标志 / 批事务边界控制）。
//!   上述不覆盖路径如需语句级超时须在后续迭代单独接线。

use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use oxihelm_ai::sql_scope::StatementScope;
use oxihelm_types::{OxiError, OxiResult};

/// 读查询默认超时（毫秒）：60 秒后主动取消服务端执行。
pub const DEFAULT_READ_TIMEOUT_MS: u64 = 60_000;
/// 写操作默认超时（毫秒）：0 表示不设限。
pub const DEFAULT_WRITE_TIMEOUT_MS: u64 = 0;
/// 可配置超时上限（毫秒）：24 小时，防止误填超大数值导致超时保护形同虚设。
pub const MAX_TIMEOUT_MS: u64 = 24 * 60 * 60 * 1000;
/// 取消请求发出后等待驱动收尾（回滚本地状态/归还连接）的宽限时间。
const CANCEL_GRACE_PERIOD: Duration = Duration::from_millis(750);

/// 单条语句的超时语义。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatementTimeout {
    /// 超过 `Duration` 后主动取消服务端执行（读默认策略）。
    Cancel(Duration),
    /// 超过 `Duration` 后仅停止等待、不强杀服务端（写操作设限时的策略）。
    Detach(Duration),
    /// 不设超时。
    Unlimited,
}

impl StatementTimeout {
    /// 超时后是否应主动取消服务端执行。
    #[cfg(test)]
    pub fn cancels_server(self) -> bool {
        matches!(self, StatementTimeout::Cancel(_))
    }
}

/// 连接/全局可配置的超时策略（毫秒；0 表示不设限）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatementTimeoutPolicy {
    pub read_timeout_ms: u64,
    pub write_timeout_ms: u64,
}

impl Default for StatementTimeoutPolicy {
    fn default() -> Self {
        Self {
            read_timeout_ms: DEFAULT_READ_TIMEOUT_MS,
            write_timeout_ms: DEFAULT_WRITE_TIMEOUT_MS,
        }
    }
}

impl StatementTimeoutPolicy {
    /// 校验读写超时范围（0–`MAX_TIMEOUT_MS` 毫秒；0 表示不设限）。
    pub fn validated(self) -> OxiResult<Self> {
        if self.read_timeout_ms > MAX_TIMEOUT_MS {
            return Err(OxiError::Validation(format!(
                "读超时必须在 0–{MAX_TIMEOUT_MS} 毫秒之间（当前 {} 毫秒；0 表示不设限）",
                self.read_timeout_ms
            )));
        }
        if self.write_timeout_ms > MAX_TIMEOUT_MS {
            return Err(OxiError::Validation(format!(
                "写超时必须在 0–{MAX_TIMEOUT_MS} 毫秒之间（当前 {} 毫秒；0 表示不设限）",
                self.write_timeout_ms
            )));
        }
        Ok(self)
    }

    /// 按语句范围解析实际超时语义：读 → Cancel，写 → Detach（设限时），DDL → Unlimited。
    pub fn resolve(&self, scope: StatementScope) -> StatementTimeout {
        match scope {
            StatementScope::Read => {
                if self.read_timeout_ms == 0 {
                    StatementTimeout::Unlimited
                } else {
                    StatementTimeout::Cancel(Duration::from_millis(self.read_timeout_ms))
                }
            }
            StatementScope::Write => {
                if self.write_timeout_ms == 0 {
                    StatementTimeout::Unlimited
                } else {
                    StatementTimeout::Detach(Duration::from_millis(self.write_timeout_ms))
                }
            }
            StatementScope::Ddl => StatementTimeout::Unlimited,
        }
    }
}

static POLICY: OnceLock<Mutex<StatementTimeoutPolicy>> = OnceLock::new();
static INTERNAL_QUERY_SEQ: AtomicU64 = AtomicU64::new(1);

fn policy_cell() -> &'static Mutex<StatementTimeoutPolicy> {
    POLICY.get_or_init(|| Mutex::new(StatementTimeoutPolicy::default()))
}

/// 当前生效的全局超时策略（默认：读 60s 取消 / 写不设限）。
pub fn current_policy() -> StatementTimeoutPolicy {
    policy_cell().lock().map(|g| *g).unwrap_or_default()
}

/// 更新全局超时策略（供设置/测试使用；默认策略之外的可选配置入口）。
pub fn set_policy(policy: StatementTimeoutPolicy) {
    if let Ok(mut guard) = policy_cell().lock() {
        *guard = policy;
    }
}

/// 校验后更新全局超时策略（设置页 / IPC / CLI / MCP 统一入口；非法范围返回校验错误且不修改当前策略）。
pub fn try_set_policy(policy: StatementTimeoutPolicy) -> OxiResult<()> {
    let policy = policy.validated()?;
    let mut guard = policy_cell()
        .lock()
        .map_err(|_| OxiError::Execution("超时策略状态锁异常".into()))?;
    *guard = policy;
    Ok(())
}

/// 按可选覆盖值应用全局超时策略（CLI `--read-timeout-ms` / `--write-timeout-ms` 与 MCP 同名参数共用）：
/// 未提供任何覆盖值时保持当前策略；超出范围返回校验错误且不修改当前策略。
pub fn apply_overrides(
    read_timeout_ms: Option<u64>,
    write_timeout_ms: Option<u64>,
) -> OxiResult<Option<StatementTimeoutPolicy>> {
    if read_timeout_ms.is_none() && write_timeout_ms.is_none() {
        return Ok(None);
    }
    let current = current_policy();
    let policy = StatementTimeoutPolicy {
        read_timeout_ms: read_timeout_ms.unwrap_or(current.read_timeout_ms),
        write_timeout_ms: write_timeout_ms.unwrap_or(current.write_timeout_ms),
    };
    try_set_policy(policy)?;
    Ok(Some(policy))
}

/// 为未显式传入 `query_id` 的读查询生成内部取消注册 ID。
pub fn next_internal_query_id() -> String {
    format!(
        "oxi-timeout-{}",
        INTERNAL_QUERY_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// 将超时时长格式化为可读文本（小于 1 秒用毫秒，否则用秒并去掉多余的 `.0`）。
pub fn format_timeout(duration: Duration) -> String {
    let ms = duration.as_millis();
    if ms < 1000 {
        format!("{ms} 毫秒")
    } else {
        let secs = duration.as_secs_f64();
        if (secs.fract()).abs() < f64::EPSILON {
            format!("{} 秒", duration.as_secs())
        } else {
            format!("{secs:.2} 秒")
        }
    }
}

/// `run_with_statement_timeout` 的执行结果。
#[derive(Debug)]
pub enum StatementRunOutcome<T> {
    /// 语句在超时前完成（含业务错误）。
    Completed(OxiResult<T>),
    /// 读查询超时，已调用取消钩子向服务端发送取消请求。
    Canceled { after: Duration, cancel_sent: bool },
    /// 写操作超时，仅停止等待、未向服务端发送取消。
    Detached { after: Duration },
}

/// 在给定超时策略下驱动一个语句 Future。
///
/// `Cancel` 路径在超时分支里**先**调用 `on_cancel`（此时 Future 仍存活，驱动的取消钩子尚未注销），
/// 再给驱动最多 750ms 收尾窗口，确保服务端取消报文发送完毕且连接状态可回收。
/// `Detach` 路径直接丢弃 Future（不强杀服务端）。
pub async fn run_with_statement_timeout<T, Fut>(
    timeout: StatementTimeout,
    fut: Fut,
    on_cancel: impl FnOnce() -> bool,
) -> StatementRunOutcome<T>
where
    Fut: Future<Output = OxiResult<T>>,
{
    match timeout {
        StatementTimeout::Unlimited => StatementRunOutcome::Completed(fut.await),
        StatementTimeout::Cancel(dur) => {
            let mut fut = std::pin::pin!(fut);
            tokio::select! {
                res = &mut fut => StatementRunOutcome::Completed(res),
                _ = tokio::time::sleep(dur) => {
                    let cancel_sent = on_cancel();
                    let _ = tokio::time::timeout(CANCEL_GRACE_PERIOD, &mut fut).await;
                    StatementRunOutcome::Canceled { after: dur, cancel_sent }
                }
            }
        }
        StatementTimeout::Detach(dur) => match tokio::time::timeout(dur, fut).await {
            Ok(res) => StatementRunOutcome::Completed(res),
            Err(_) => StatementRunOutcome::Detached { after: dur },
        },
    }
}

/// 对未注册服务端取消钩子的只读操作（EXPLAIN、MongoDB 查询/聚合等）套用读超时策略：
/// 超时后停止等待并返回明确错误（不谎称已取消服务端）。
pub async fn run_read_with_policy<T, Fut>(fut: Fut) -> OxiResult<T>
where
    Fut: Future<Output = OxiResult<T>>,
{
    let timeout = current_policy().resolve(StatementScope::Read);
    match run_with_statement_timeout(timeout, fut, || false).await {
        StatementRunOutcome::Completed(result) => result,
        StatementRunOutcome::Canceled { after, cancel_sent } => Err(OxiError::Execution(format!(
            "只读操作超过 {}，已{}：请缩小查询范围或补充过滤条件后重试",
            format_timeout(after),
            if cancel_sent {
                "向服务端发送取消请求"
            } else {
                "停止等待（当前操作未注册服务端取消钩子）"
            }
        ))),
        StatementRunOutcome::Detached { after } => Err(OxiError::Execution(format!(
            "只读操作等待超过 {} 已停止等待",
            format_timeout(after)
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ConnectionKind, ConnectionSummary, OxiError};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    #[test]
    fn default_policy_maps_read_cancel_write_detach_when_limited_and_ddl_unlimited() {
        let policy = StatementTimeoutPolicy::default();
        assert_eq!(
            policy.resolve(StatementScope::Read),
            StatementTimeout::Cancel(Duration::from_secs(60))
        );
        assert_eq!(
            policy.resolve(StatementScope::Write),
            StatementTimeout::Unlimited
        );
        assert_eq!(
            policy.resolve(StatementScope::Ddl),
            StatementTimeout::Unlimited
        );

        let limited = StatementTimeoutPolicy {
            read_timeout_ms: 1_500,
            write_timeout_ms: 2_000,
        };
        assert_eq!(
            limited.resolve(StatementScope::Read),
            StatementTimeout::Cancel(Duration::from_millis(1_500))
        );
        assert_eq!(
            limited.resolve(StatementScope::Write),
            StatementTimeout::Detach(Duration::from_millis(2_000))
        );
        assert_eq!(
            limited.resolve(StatementScope::Ddl),
            StatementTimeout::Unlimited
        );

        let disabled = StatementTimeoutPolicy {
            read_timeout_ms: 0,
            write_timeout_ms: 0,
        };
        assert_eq!(
            disabled.resolve(StatementScope::Read),
            StatementTimeout::Unlimited
        );
        assert_eq!(
            disabled.resolve(StatementScope::Write),
            StatementTimeout::Unlimited
        );
        assert!(!StatementTimeout::Detach(Duration::from_secs(1)).cancels_server());
        assert!(StatementTimeout::Cancel(Duration::from_secs(1)).cancels_server());
        assert_eq!(format_timeout(Duration::from_millis(250)), "250 毫秒");
        assert_eq!(format_timeout(Duration::from_secs(60)), "60 秒");
        assert_eq!(format_timeout(Duration::from_millis(1500)), "1.50 秒");
    }

    struct DropProbe(Arc<AtomicBool>);
    impl Drop for DropProbe {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn cancel_calls_hook_before_dropping_future() {
        let dropped = Arc::new(AtomicBool::new(false));
        let probe = DropProbe(dropped.clone());
        let dropped_at_cancel = Arc::new(AtomicBool::new(true));
        let dropped_at_cancel_clone = dropped_at_cancel.clone();
        let dropped_for_hook = dropped.clone();

        let outcome: StatementRunOutcome<()> = run_with_statement_timeout(
            StatementTimeout::Cancel(Duration::from_millis(20)),
            async move {
                let _probe = probe;
                std::future::pending::<OxiResult<()>>().await
            },
            move || {
                dropped_at_cancel_clone
                    .store(dropped_for_hook.load(Ordering::SeqCst), Ordering::SeqCst);
                true
            },
        )
        .await;

        match outcome {
            StatementRunOutcome::Canceled { cancel_sent, .. } => assert!(cancel_sent),
            other => panic!("expected Canceled, got {other:?}"),
        }
        // 取消钩子触发时 Future 仍存活（驱动的 QueryCancelGuard 尚未注销）
        assert!(!dropped_at_cancel.load(Ordering::SeqCst));
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn detach_stops_waiting_without_invoking_cancel() {
        let dropped = Arc::new(AtomicBool::new(false));
        let probe = DropProbe(dropped.clone());
        let cancel_called = Arc::new(AtomicBool::new(false));
        let cancel_flag = cancel_called.clone();

        let outcome: StatementRunOutcome<()> = run_with_statement_timeout(
            StatementTimeout::Detach(Duration::from_millis(20)),
            async move {
                let _probe = probe;
                std::future::pending::<OxiResult<()>>().await
            },
            move || {
                cancel_flag.store(true, Ordering::SeqCst);
                true
            },
        )
        .await;

        assert!(matches!(outcome, StatementRunOutcome::Detached { .. }));
        assert!(!cancel_called.load(Ordering::SeqCst));
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn completed_and_unlimited_paths_return_driver_result() {
        let outcome: StatementRunOutcome<u32> = run_with_statement_timeout(
            StatementTimeout::Cancel(Duration::from_secs(5)),
            async { Ok(7) },
            || false,
        )
        .await;
        assert!(matches!(outcome, StatementRunOutcome::Completed(Ok(7))));

        let err_outcome: StatementRunOutcome<u32> = run_with_statement_timeout(
            StatementTimeout::Unlimited,
            async { Err(OxiError::Execution("boom".into())) },
            || false,
        )
        .await;
        assert!(matches!(
            err_outcome,
            StatementRunOutcome::Completed(Err(_))
        ));
    }

    #[tokio::test]
    async fn sqlite_read_query_is_cancelled_on_timeout_via_query_registry() {
        let dir = std::env::temp_dir().join(format!(
            "oxi_stmt_timeout_{}_{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let db_path = dir.join("timeout.db");
        let conn = ConnectionSummary {
            id: "timeout-sqlite".into(),
            name: "timeout-sqlite".into(),
            kind: ConnectionKind::Sqlite,
            env: oxihelm_types::EnvironmentTag::Dev,
            host: db_path.to_string_lossy().to_string(),
            port: 0,
            username: None,
            database: None,
            color: None,
            notes: None,
            ssh_tunnel_connection_id: None,
            ssl_mode: None,
            read_only: false,
            ssl_ca_pem: None,
            ssl_cert_pem: None,
            ssl_key_pem: None,
            has_secret: false,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let sql = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000) SELECT sum(x) FROM c";
        let internal_id = next_internal_query_id();
        let cancel_id = internal_id.clone();
        let outcome = run_with_statement_timeout(
            StatementTimeout::Cancel(Duration::from_millis(60)),
            oxihelm_db::execute_sql_cancellable(&conn, None, None, sql, Some(&internal_id)),
            move || oxihelm_db::query_cancel::cancel_query(&cancel_id),
        )
        .await;

        match outcome {
            StatementRunOutcome::Canceled { cancel_sent, .. } => {
                assert!(cancel_sent, "SQLite 读查询应已注册可触发的取消钩子");
            }
            other => panic!("expected SQLite read to be canceled, got {other:?}"),
        }
        // 取消后连接注册表应已清空，不会残留内部 query_id
        assert!(!oxihelm_db::query_cancel::cancel_query(&internal_id));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validated_bounds_and_try_set_policy_reject_out_of_range_without_mutation() {
        let ok = StatementTimeoutPolicy {
            read_timeout_ms: MAX_TIMEOUT_MS,
            write_timeout_ms: 0,
        };
        assert_eq!(ok.validated().unwrap(), ok);

        let bad_read = StatementTimeoutPolicy {
            read_timeout_ms: MAX_TIMEOUT_MS + 1,
            write_timeout_ms: 0,
        };
        assert!(bad_read
            .validated()
            .unwrap_err()
            .to_string()
            .contains("读超时"));
        let bad_write = StatementTimeoutPolicy {
            read_timeout_ms: 0,
            write_timeout_ms: MAX_TIMEOUT_MS + 1,
        };
        assert!(bad_write
            .validated()
            .unwrap_err()
            .to_string()
            .contains("写超时"));

        let before = current_policy();
        assert!(try_set_policy(bad_read).is_err());
        assert_eq!(current_policy(), before, "非法策略不得修改当前生效策略");

        let custom = StatementTimeoutPolicy {
            read_timeout_ms: 1_500,
            write_timeout_ms: 3_000,
        };
        try_set_policy(custom).unwrap();
        assert_eq!(current_policy(), custom);

        // apply_overrides：缺省不修改；单侧覆盖只改对应项；越界拒绝且保持当前策略
        assert_eq!(apply_overrides(None, None).unwrap(), None);
        assert_eq!(current_policy(), custom);
        let applied = apply_overrides(Some(2_500), None).unwrap().unwrap();
        assert_eq!(applied.read_timeout_ms, 2_500);
        assert_eq!(applied.write_timeout_ms, 3_000);
        assert!(apply_overrides(None, Some(MAX_TIMEOUT_MS + 1)).is_err());
        assert_eq!(
            current_policy(),
            StatementTimeoutPolicy {
                read_timeout_ms: 2_500,
                write_timeout_ms: 3_000
            }
        );

        try_set_policy(StatementTimeoutPolicy::default()).unwrap();
        assert_eq!(current_policy(), StatementTimeoutPolicy::default());
    }
}
