//! 迭代 D P2-3：字段血缘 sqlparser AST 端到端回归测试（SQLite 真实库）。

use std::path::PathBuf;

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, DbFieldLineageInput, DbQueryInput, EnvironmentTag, SaveConnectionInput,
};

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_core_lineage_{tag}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn sqlite_field_lineage_distinguishes_fk_view_ast_history_hint_and_same_name() {
    let dir = temp_dir("e2e");
    let db_path = dir.join("lineage.sqlite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Lineage#2026pass").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "血缘回归库".into(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_path.to_string_lossy().to_string(),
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
            secret_payload: None,
        })
        .unwrap();

    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, name TEXT);
              CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT, price REAL);
              CREATE TABLE orders (
                  id INTEGER PRIMARY KEY,
                  user_id INTEGER NOT NULL REFERENCES users(id),
                  product_id INTEGER,
                  total REAL
              );
              CREATE VIEW v_order_summary AS
                  SELECT o.id AS order_id, u.email AS customer_email, o.total AS order_total
                  FROM orders o JOIN users u ON o.user_id = u.id;
              CREATE VIEW v_order_emails AS
                  WITH recent AS (SELECT o.id AS order_id, o.user_id FROM orders o WHERE o.total > 1)
                  SELECT r.order_id AS order_id, u.email AS customer_email
                  FROM recent r JOIN users u ON r.user_id = u.id;"
            .into(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    let result = core
        .db_field_lineage(DbFieldLineageInput {
            connection_id: conn.id.clone(),
            database: None,
            history_sql: vec![
                // 跨表等值谓词（orders.product_id = products.id，无外键约束）→ historyHint
                "SELECT o.id, p.sku FROM orders o JOIN products p ON o.product_id = p.id WHERE o.total > 10"
                    .into(),
                // CTE 查询历史：JOIN 谓词应穿透 CTE 解析到底层表列
                "WITH recent AS (SELECT id, product_id FROM orders) SELECT r.id, p.sku FROM recent r JOIN products p ON r.product_id = p.id"
                    .into(),
                // 非 SELECT 语句应被静默忽略
                "INSERT INTO users (email) VALUES ('x@example.com')".into(),
            ],
        })
        .await
        .unwrap();

    let node_names: Vec<&str> = result.nodes.iter().map(|n| n.table.as_str()).collect();
    assert!(node_names.contains(&"users"));
    assert!(node_names.contains(&"orders"));
    assert!(node_names.contains(&"v_order_summary"));
    let view_node = result
        .nodes
        .iter()
        .find(|n| n.table == "v_order_summary")
        .expect("视图节点应存在");
    assert_eq!(view_node.kind, "view");
    assert_eq!(result.view_count, 2);
    assert_eq!(result.view_ast_parsed, 2);
    assert_eq!(result.history_queries_parsed, 2);

    let find = |confidence: &str,
                source_table: &str,
                source_col: &str,
                target_table: &str,
                target_col: &str| {
        result.relations.iter().find(|r| {
            r.confidence == confidence
                && r.source_table == source_table
                && r.source_column == source_col
                && r.target_table == target_table
                && r.target_column == target_col
        })
    };

    // 1) 确定外键：orders.user_id → users.id
    let fk = find("foreignKey", "orders", "user_id", "users", "id")
        .unwrap_or_else(|| panic!("缺少外键血缘: {:?}", result.relations));
    assert_eq!(fk.evidence_source, "foreignKeys");
    assert!(fk.constraint_name.is_some(), "SQLite 外键约束应有名称");
    assert!(fk.evidence.contains("外键约束"));

    // 2) 视图 AST：v_order_summary.customer_email ← users.email
    let view_ast = find(
        "viewAst",
        "v_order_summary",
        "customer_email",
        "users",
        "email",
    )
    .unwrap_or_else(|| panic!("缺少视图 AST 血缘: {:?}", result.relations));
    assert_eq!(view_ast.evidence_source, "viewAst");
    assert!(view_ast
        .evidence
        .contains("视图 v_order_summary 定义 AST 解析"));
    assert!(find(
        "viewAst",
        "v_order_summary",
        "order_total",
        "orders",
        "total"
    )
    .is_some());

    // 2b) CTE 视图 AST：v_order_emails.customer_email ← users.email、order_id ← orders.id
    let cte_view = find(
        "viewAst",
        "v_order_emails",
        "customer_email",
        "users",
        "email",
    )
    .unwrap_or_else(|| panic!("缺少 CTE 视图 AST 血缘: {:?}", result.relations));
    assert!(cte_view.evidence.contains("v_order_emails"));
    assert!(find("viewAst", "v_order_emails", "order_id", "orders", "id").is_some());

    // 3) 历史推测：orders.product_id = products.id
    let hist = find("historyHint", "orders", "product_id", "products", "id")
        .unwrap_or_else(|| panic!("缺少历史推测血缘: {:?}", result.relations));
    assert_eq!(hist.evidence_source, "historyHint");
    assert!(hist.evidence.contains("本地查询历史等值谓词"));

    // 4) 同名推测：users.id ↔ products.id（存在问题：已被外键/history 覆盖的列对不得重复出现）
    assert!(
        find("sameName", "users", "email", "users", "email").is_none(),
        "同表列不应产生同名推测"
    );
    let same_count = result
        .relations
        .iter()
        .filter(|r| r.confidence == "sameName")
        .count();
    assert!(same_count > 0, "应存在同名兼容列推测关系");

    // 证据优先级：orders.user_id ↔ users.id 同时满足同名兼容，但只保留 foreignKey 一条
    let duplicate_pairs = result
        .relations
        .iter()
        .filter(|r| {
            let (st, sc, tt, tc) = (
                r.source_table.to_lowercase(),
                r.source_column.to_lowercase(),
                r.target_table.to_lowercase(),
                r.target_column.to_lowercase(),
            );
            (st == "orders" && sc == "user_id" && tt == "users" && tc == "id")
                || (st == "users" && sc == "id" && tt == "orders" && tc == "user_id")
        })
        .count();
    assert_eq!(duplicate_pairs, 1, "同一列对只应保留最高置信度证据");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn sqlite_database_docs_returns_tables_views_objects_concurrently() {
    let dir = temp_dir("docs");
    let db_path = dir.join("docs.sqlite");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("Docs#2026pass").unwrap();
    let conn = core
        .save_connection(SaveConnectionInput {
            id: None,
            name: "文档回归库".into(),
            kind: ConnectionKind::Sqlite,
            env: EnvironmentTag::Dev,
            host: db_path.to_string_lossy().to_string(),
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
            secret_payload: None,
        })
        .unwrap();
    core.db_execute_query(DbQueryInput {
        connection_id: conn.id.clone(),
        database: None,
        sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);
              CREATE VIEW v_users AS SELECT id, email FROM users;
              CREATE TRIGGER trg_users AFTER INSERT ON users BEGIN UPDATE users SET email = NEW.email WHERE id = NEW.id; END;"
            .into(),
        confirmed: true,
        confirm_phrase: None,
    })
    .await
    .unwrap();

    let docs = core
        .db_database_docs(oxihelm_types::DbDatabaseDocsInput {
            connection_id: conn.id.clone(),
            database: None,
            include_objects: true,
        })
        .await
        .unwrap();
    assert_eq!(docs.database, "main");
    assert!(docs.failed.is_empty());
    let names: Vec<&str> = docs.tables.iter().map(|t| t.table.as_str()).collect();
    assert_eq!(
        names,
        vec!["users", "v_users"],
        "应按对象树顺序返回表与视图"
    );
    let view = docs.tables.iter().find(|t| t.table == "v_users").unwrap();
    assert_eq!(docs.views, vec!["v_users".to_string()]);
    assert_eq!(view.columns.len(), 2);
    assert!(view
        .ddl
        .as_deref()
        .unwrap_or("")
        .contains("CREATE VIEW v_users"));
    assert!(docs
        .objects
        .iter()
        .any(|o| o.name == "trg_users" && o.object_type == "TRIGGER"));

    let without_objects = core
        .db_database_docs(oxihelm_types::DbDatabaseDocsInput {
            connection_id: conn.id.clone(),
            database: None,
            include_objects: false,
        })
        .await
        .unwrap();
    assert!(without_objects.objects.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}
