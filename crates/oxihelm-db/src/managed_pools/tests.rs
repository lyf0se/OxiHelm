use super::*;
use oxihelm_types::{ConnectionKind, DbSslMode, EnvironmentTag};
use std::sync::atomic::{AtomicBool, AtomicUsize};

fn sample_conn(id: &str) -> ConnectionSummary {
    ConnectionSummary {
        id: id.to_owned(),
        name: id.to_owned(),
        kind: ConnectionKind::Postgres,
        env: EnvironmentTag::Dev,
        host: "127.0.0.1".into(),
        port: 5432,
        username: Some("u".into()),
        database: Some("app".into()),
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: Some(DbSslMode::Preferred),
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: true,
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    }
}

#[derive(Debug, PartialEq, Eq)]
struct FakeSession {
    id: u32,
}

/// 并发借出必须拿到不同后端会话（不再共享单一连接）。
#[tokio::test]
async fn concurrent_leases_get_distinct_sessions() {
    let pool = LeasePool::<FakeSession>::new();
    let counter = Arc::new(AtomicUsize::new(0));
    let connect = || {
        let counter = counter.clone();
        async move {
            let id = counter.fetch_add(1, Ordering::SeqCst) as u32 + 1;
            Ok(FakeSession { id })
        }
    };
    let first = checkout_lease(
        &pool,
        "k",
        "c1",
        "fp",
        connect,
        |s| async move { (s, true) },
    )
    .await
    .unwrap();
    let second = checkout_lease(
        &pool,
        "k",
        "c1",
        "fp",
        connect,
        |s| async move { (s, true) },
    )
    .await
    .unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(counter.load(Ordering::SeqCst), 2);
    drop(first);
    drop(second);
}

#[tokio::test]
async fn returned_lease_is_reset_on_next_checkout_and_reused() {
    let pool = LeasePool::<FakeSession>::new();
    let connects = Arc::new(AtomicUsize::new(0));
    let resets = Arc::new(AtomicUsize::new(0));
    let connect = || {
        let connects = connects.clone();
        async move {
            let id = connects.fetch_add(1, Ordering::SeqCst) as u32 + 1;
            Ok(FakeSession { id })
        }
    };
    let reset = |session: FakeSession| {
        let resets = resets.clone();
        async move {
            resets.fetch_add(1, Ordering::SeqCst);
            (session, true)
        }
    };
    {
        let lease = checkout_lease(&pool, "k", "c1", "fp", connect, reset)
            .await
            .unwrap();
        assert_eq!(lease.id, 1);
    }
    let reused = checkout_lease(&pool, "k", "c1", "fp", connect, reset)
        .await
        .unwrap();
    assert_eq!(reused.id, 1, "归还后应复用同一闲置连接");
    assert_eq!(connects.load(Ordering::SeqCst), 1);
    assert_eq!(resets.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn failed_reset_discards_session_and_reconnects_fresh() {
    let pool = LeasePool::<FakeSession>::new();
    let connects = Arc::new(AtomicUsize::new(0));
    let connect = || {
        let connects = connects.clone();
        async move {
            let id = connects.fetch_add(1, Ordering::SeqCst) as u32 + 1;
            Ok(FakeSession { id })
        }
    };
    {
        let _lease = checkout_lease(
            &pool,
            "k",
            "c1",
            "fp",
            connect,
            |s| async move { (s, true) },
        )
        .await
        .unwrap();
    }
    // 下次借出时重置失败（如上一会话处于失败事务/连接已断）→ 丢弃并新建
    let fresh = checkout_lease(
        &pool,
        "k",
        "c1",
        "fp",
        connect,
        |s| async move { (s, false) },
    )
    .await
    .unwrap();
    assert_eq!(fresh.id, 2);
    assert_eq!(connects.load(Ordering::SeqCst), 2);
    assert_eq!(pool.idle.lock().unwrap().len(), 0);
}

#[tokio::test]
async fn fingerprint_change_and_invalidation_reject_stale_leases() {
    let pool = LeasePool::<FakeSession>::new();
    let connects = Arc::new(AtomicUsize::new(0));
    let connect = || {
        let connects = connects.clone();
        async move {
            let id = connects.fetch_add(1, Ordering::SeqCst) as u32 + 1;
            Ok(FakeSession { id })
        }
    };
    {
        let lease = checkout_lease(
            &pool,
            "k",
            "c1",
            "fp-1",
            connect,
            |s| async move { (s, true) },
        )
        .await
        .unwrap();
        assert_eq!(lease.id, 1);
    }
    // 指纹变化（凭证/配置变更）不复用旧连接
    {
        let changed = checkout_lease(
            &pool,
            "k",
            "c1",
            "fp-2",
            connect,
            |s| async move { (s, true) },
        )
        .await
        .unwrap();
        assert_eq!(changed.id, 2);
    }
    // 在途租借遇到 invalidate：归还时丢弃，不进入复用
    let in_flight = checkout_lease(
        &pool,
        "k",
        "c1",
        "fp-2",
        connect,
        |s| async move { (s, true) },
    )
    .await
    .unwrap();
    assert_eq!(in_flight.id, 2);
    pool.invalidate_conn("c1");
    drop(in_flight);
    assert_eq!(pool.idle.lock().unwrap().len(), 0);
    let rebuilt = checkout_lease(
        &pool,
        "k",
        "c1",
        "fp-2",
        connect,
        |s| async move { (s, true) },
    )
    .await
    .unwrap();
    assert_eq!(rebuilt.id, 3, "失效后的在途连接不得复用，应建立新会话");
    drop(rebuilt);
    // 其他连接 ID 失效不会清掉 c1 的闲置连接，c1 仍可复用
    pool.invalidate_conn("other");
    let reused = checkout_lease(
        &pool,
        "k",
        "c1",
        "fp-2",
        connect,
        |s| async move { (s, true) },
    )
    .await
    .unwrap();
    assert_eq!(reused.id, 3);
    assert_eq!(connects.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn idle_pool_evicts_oldest_beyond_capacity() {
    let pool = LeasePool::<u32>::new();
    for idx in 0..(MAX_IDLE_PER_ENGINE + 1) {
        pool.put_back(
            pool.generation.load(Ordering::SeqCst),
            format!("k-{idx}"),
            "c1".to_owned(),
            "fp".to_owned(),
            idx as u32,
        );
    }
    let idle = pool.idle.lock().unwrap();
    assert_eq!(idle.len(), MAX_IDLE_PER_ENGINE);
    assert!(!idle.iter().any(|entry| entry.key == "k-0"));
    assert!(idle.iter().any(|entry| entry.key == "k-1"));
}

#[tokio::test]
async fn reset_runs_only_for_reused_idle_sessions() {
    let pool = LeasePool::<FakeSession>::new();
    let reset_called = Arc::new(AtomicBool::new(false));
    let flag = reset_called.clone();
    let lease = checkout_lease(
        &pool,
        "k",
        "c1",
        "fp",
        || async { Ok(FakeSession { id: 9 }) },
        move |session: FakeSession| {
            let flag = flag.clone();
            async move {
                flag.store(true, Ordering::SeqCst);
                (session, true)
            }
        },
    )
    .await
    .unwrap();
    assert_eq!(lease.id, 9);
    assert!(!reset_called.load(Ordering::SeqCst));
}

#[test]
fn fingerprint_changes_when_credentials_or_tls_change() {
    let base = sample_conn("conn-1");
    let fp = compute_conn_fingerprint(&base, Some("pw"), "pg::app");
    assert_ne!(fp, compute_conn_fingerprint(&base, Some("pw2"), "pg::app"));
    assert_ne!(fp, compute_conn_fingerprint(&base, Some("pw"), "pg::other"));
    let mut other_tls = base.clone();
    other_tls.ssl_mode = Some(DbSslMode::VerifyCa);
    assert_ne!(
        fp,
        compute_conn_fingerprint(&other_tls, Some("pw"), "pg::app")
    );
    let mut other_host = base.clone();
    other_host.host = "10.0.0.2".into();
    assert_ne!(
        fp,
        compute_conn_fingerprint(&other_host, Some("pw"), "pg::app")
    );
    assert_eq!(fp, compute_conn_fingerprint(&base, Some("pw"), "pg::app"));
}
