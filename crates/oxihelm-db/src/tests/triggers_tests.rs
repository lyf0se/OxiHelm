use super::*;

#[test]
fn parse_trigger_timing_event_covers_pg_sqlite_variants() {
    assert_eq!(
        parse_trigger_timing_event(
            "CREATE TRIGGER trg BEFORE INSERT OR UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION f()"
        ),
        ("BEFORE".to_string(), "INSERT OR UPDATE".to_string())
    );
    assert_eq!(
        parse_trigger_timing_event("CREATE TRIGGER trg AFTER DELETE ON orders BEGIN SELECT 1; END"),
        ("AFTER".to_string(), "DELETE".to_string())
    );
    assert_eq!(
        parse_trigger_timing_event(
            "CREATE TRIGGER trg INSTEAD OF UPDATE ON v FOR EACH ROW BEGIN SELECT 1; END"
        ),
        ("INSTEAD OF".to_string(), "UPDATE".to_string())
    );
    assert_eq!(
        parse_trigger_timing_event("CREATE TRIGGER odd ON t BEGIN SELECT 1; END"),
        (String::new(), String::new())
    );
}

#[test]
fn identifier_validation_accepts_unicode_hyphen_and_rejects_only_unsafe_shapes() {
    assert_eq!(
        validate_ident_path(" HR.EMPLOYEES ", "表名").unwrap(),
        "HR.EMPLOYEES"
    );
    // 连字符 / 中文等合法标识符不得误杀（SQL 均经引用 / 字面量 / 绑定参数下发）
    assert_eq!(
        validate_ident_path("order-items", "表名").unwrap(),
        "order-items"
    );
    assert_eq!(validate_ident_path("订单明细", "表名").unwrap(), "订单明细");
    assert!(validate_ident_path(".orders", "表名").is_err());
    assert!(validate_ident_path("orders.", "表名").is_err());
    assert!(validate_ident_path("a\0b", "表名").is_err());
    assert!(validate_ident_path("a\nb", "表名").is_err());
    assert!(validate_ident_path("", "表名").is_err());
    assert_eq!(sql_string_literal("O'Brien"), "'O''Brien'");
    assert_eq!(split_schema_table("HR.EMP", "dbo"), ("HR", "EMP"));
    assert_eq!(split_schema_table("EMP", "dbo"), ("dbo", "EMP"));
}

#[test]
fn oracle_trigger_timing_parses_trigger_type_without_invalid_ddl() {
    assert_eq!(
        oracle_trigger_timing("BEFORE EACH ROW"),
        ("BEFORE".to_owned(), true)
    );
    assert_eq!(
        oracle_trigger_timing("AFTER STATEMENT"),
        ("AFTER".to_owned(), false)
    );
    assert_eq!(
        oracle_trigger_timing("INSTEAD OF EACH ROW"),
        ("INSTEAD OF".to_owned(), true)
    );
    assert_eq!(
        oracle_trigger_timing("BEFORE"),
        ("BEFORE".to_owned(), false)
    );
}

#[tokio::test]
async fn lists_sqlite_triggers_and_partial_index_filter_for_real_database() {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_triggers_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("trg.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT);
             CREATE INDEX idx_orders_pending ON orders(status) WHERE status = 'pending';
             CREATE TRIGGER trg_orders_ins AFTER INSERT ON orders BEGIN UPDATE orders SET status = 'new' WHERE id = NEW.id; END;
             CREATE TRIGGER trg_orders_del BEFORE DELETE ON orders WHEN OLD.status = 'locked' BEGIN SELECT RAISE(ABORT, 'locked'); END;",
        )
        .unwrap();
    }
    let conn_info = oxihelm_types::ConnectionSummary {
        id: "sqlite-trg".into(),
        name: "sqlite-trg".into(),
        kind: ConnectionKind::Sqlite,
        env: oxihelm_types::EnvironmentTag::Dev,
        host: db_path.to_string_lossy().into_owned(),
        port: 0,
        username: None,
        database: Some("main".into()),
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
    let triggers = list_table_triggers(&conn_info, None, Some("main"), "orders")
        .await
        .unwrap();
    assert_eq!(triggers.len(), 2, "{triggers:?}");
    let ins = triggers
        .iter()
        .find(|t| t.name == "trg_orders_ins")
        .unwrap();
    assert_eq!(ins.timing, "AFTER");
    assert_eq!(ins.event, "INSERT");
    assert!(ins.definition.contains("CREATE TRIGGER trg_orders_ins"));
    let del = triggers
        .iter()
        .find(|t| t.name == "trg_orders_del")
        .unwrap();
    assert_eq!(del.timing, "BEFORE");
    assert_eq!(del.event, "DELETE");

    let structure = crate::sqlite::fetch_table_structure(
        db_path.to_string_lossy().into_owned(),
        Some("main".into()),
        "orders".into(),
    )
    .await
    .unwrap();
    let partial = structure
        .indexes
        .iter()
        .find(|i| i.name == "idx_orders_pending")
        .unwrap();
    assert_eq!(partial.filter.as_deref(), Some("status = 'pending'"));
    let _ = std::fs::remove_dir_all(&dir);
}
