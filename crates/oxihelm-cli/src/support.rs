//! `oxh` CLI 公共辅助（错误退出码映射、内核打开/解锁、EXPLAIN 文本输出与全局超时参数）。

use std::path::PathBuf;

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{DbExplainNode, OxiError};

/// 将领域错误映射为 `(退出码, 中文错误消息)`，风控拦截固定返回退出码 `2`。
pub(crate) fn map_err(err: OxiError) -> (i32, String) {
    match err {
        OxiError::RiskBlocked(_) => (2, err.to_string()),
        other => (1, other.to_string()),
    }
}

/// 按全局 `--data-dir` 打开共享内核实例。
pub(crate) fn open_core(data_dir: Option<&PathBuf>) -> Result<OxiHelmCore, (i32, String)> {
    match data_dir {
        Some(dir) => OxiHelmCore::open_at(dir).map_err(map_err),
        None => OxiHelmCore::open_default().map_err(map_err),
    }
}

/// 确保保险库已初始化且已解锁（仅访问加密凭证的命令调用）。
pub(crate) fn unlock_if_needed(
    core: &OxiHelmCore,
    password: Option<&str>,
) -> Result<(), (i32, String)> {
    let status = core.vault_status().map_err(map_err)?;
    if !status.initialized {
        return Err((
            1,
            "安全保险库尚未初始化，请先通过 `oxh vault init`（配合 --password 或 OXIHELM_VAULT_PASSWORD）初始化"
                .to_string(),
        ));
    }
    if status.unlocked {
        return Ok(());
    }
    let Some(pw) = password.filter(|s| !s.is_empty()) else {
        return Err((
            1,
            "安全保险库当前已锁定，请通过 --password 或环境变量 OXIHELM_VAULT_PASSWORD 提供主密码"
                .to_string(),
        ));
    };
    core.vault_unlock(pw).map_err(map_err)?;
    Ok(())
}

/// 递归打印 EXPLAIN 计划树（CLI 可读文本输出）。
pub(crate) fn print_explain_nodes(nodes: &[DbExplainNode], depth: usize) {
    for node in nodes {
        let indent = "  ".repeat(depth);
        let rows = node
            .estimated_rows
            .map(|r| format!(" rows={r}"))
            .unwrap_or_default();
        let cost = node
            .estimated_cost
            .map(|c| format!(" cost={c:.2}"))
            .unwrap_or_default();
        println!(
            "{indent}- {} [{}{}{}]",
            node.title, node.operation, rows, cost
        );
        for warning in &node.warnings {
            println!("{indent}  ⚠ {warning}");
        }
        print_explain_nodes(&node.children, depth + 1);
    }
}

/// 全局语句超时参数（`--read-timeout-ms` / `--write-timeout-ms`，与 MCP 同名参数同语义）。
#[derive(Debug, Clone, Copy, Default, clap::Args)]
pub(crate) struct TimeoutArgs {
    /// 只读查询超时（毫秒；0 表示不设限，默认 60000；超时后向服务端发送取消请求）。
    #[arg(long, global = true, env = "OXIHELM_READ_TIMEOUT_MS")]
    pub(crate) read_timeout_ms: Option<u64>,

    /// 写操作超时（毫秒；0 表示不设限，默认 0；设限时超时仅停止等待、不取消服务端执行）。
    #[arg(long, global = true, env = "OXIHELM_WRITE_TIMEOUT_MS")]
    pub(crate) write_timeout_ms: Option<u64>,
}
