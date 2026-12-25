//! 跨数据库引擎活跃查询取消注册表（SQLite interrupt / PG CancelToken / MySQL KILL QUERY）。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

type CancelHook = Box<dyn FnOnce() + Send>;

static ACTIVE_QUERIES: OnceLock<Mutex<HashMap<String, CancelHook>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, CancelHook>> {
    ACTIVE_QUERIES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 活跃查询取消句柄的 RAII 守卫：查询结束或提前报错时自动注销，防止内存泄漏。
pub struct QueryCancelGuard {
    query_id: Option<String>,
}

impl QueryCancelGuard {
    /// 创建一个空守卫（当调用方未传入 `query_id` 时使用）。
    pub fn none() -> Self {
        Self { query_id: None }
    }

    /// 注册一条活跃查询的原生取消钩子并返回自动清理守卫。
    pub fn register(query_id: Option<&str>, hook: CancelHook) -> Self {
        let Some(id) = query_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::none();
        };
        if let Ok(mut guard) = registry().lock() {
            guard.insert(id.to_string(), hook);
        }
        Self {
            query_id: Some(id.to_string()),
        }
    }
}

impl Drop for QueryCancelGuard {
    fn drop(&mut self) {
        if let Some(id) = self.query_id.take() {
            if let Ok(mut guard) = registry().lock() {
                guard.remove(&id);
            }
        }
    }
}

/// 触发指定 `query_id` 的底层引擎中断操作；若该查询已结束返回 `false`。
pub fn cancel_query(query_id: &str) -> bool {
    let trimmed = query_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    let hook = registry()
        .lock()
        .ok()
        .and_then(|mut guard| guard.remove(trimmed));
    if let Some(cb) = hook {
        cb();
        true
    } else {
        false
    }
}

/// 应用退出或保险库锁定时取消全部正在执行的查询。
pub fn cancel_all_queries() {
    let hooks: Vec<CancelHook> = registry()
        .lock()
        .ok()
        .map(|mut guard| guard.drain().map(|(_, cb)| cb).collect())
        .unwrap_or_default();
    for cb in hooks {
        cb();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    #[test]
    fn test_query_cancel_guard_triggers_and_auto_cleans() {
        let fired = Arc::new(AtomicBool::new(false));
        let f_clone = Arc::clone(&fired);
        let _guard = QueryCancelGuard::register(
            Some("q-test-cancel-1"),
            Box::new(move || f_clone.store(true, Ordering::SeqCst)),
        );
        assert!(cancel_query("q-test-cancel-1"));
        assert!(fired.load(Ordering::SeqCst));
        assert!(!cancel_query("q-test-cancel-1"));

        let fired2 = Arc::new(AtomicBool::new(false));
        let f2 = Arc::clone(&fired2);
        {
            let _g2 = QueryCancelGuard::register(
                Some("q-test-cancel-2"),
                Box::new(move || f2.store(true, Ordering::SeqCst)),
            );
        }
        // 超出作用域后守卫自动注销
        assert!(!cancel_query("q-test-cancel-2"));
        assert!(!fired2.load(Ordering::SeqCst));
    }
}
