//! 锁库 / 应用退出时的会话资源回收（本地数据文件分析会话 + 手动事务会话）。

/// 清空全部本地数据文件临时分析会话，返回被回收的会话数量。
pub fn clear_all_local_file_sessions() -> usize {
    let Some(store) = crate::local_file_query::SESSION_STORE.get() else {
        return 0;
    };
    match store.lock() {
        Ok(mut guard) => {
            let n = guard.len();
            guard.clear();
            n
        }
        Err(_) => 0,
    }
}

/// 回收全部本地数据文件会话并回滚全部手动事务会话（供 `vault_lock` / `shutdown_all` 调用）。
pub fn reclaim_all_db_sessions() -> usize {
    let local = clear_all_local_file_sessions();
    let tx = crate::multi_query::clear_all_sessions();
    local + tx
}

/// 当前本地数据文件分析会话数量（用于泄漏防护与单测断言）。
pub fn active_local_file_session_count() -> usize {
    crate::local_file_query::SESSION_STORE
        .get()
        .and_then(|s| s.lock().ok().map(|g| g.len()))
        .unwrap_or(0)
}
