//! `oxihelm-db` 顶层公开通道回归测试（覆盖连通性 / Schema 树 / 对象元数据 / 批量列 / SQLite 读写）。

use super::*;
#[tokio::test]
async fn test_sqlite_real_crud_and_schema_tree() {
    let db_path = std::env::temp_dir().join(format!(
        "oxihelm_sqlite_driver_{}_{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let path_str = db_path.to_string_lossy().to_string();
    let ping = sqlite::test_connection(path_str.clone()).await.unwrap();
    assert!(ping.ok);
    assert!(!ping.server_version.is_empty());

    let create = sqlite::execute_query(
        path_str.clone(),
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, score REAL, bio TEXT);
         INSERT INTO users (name, score, bio) VALUES ('mars', 99.5, NULL), ('oxi', 100.0, 'rust');"
            .to_string(),
    )
    .await
    .unwrap();
    assert_eq!(create.affected_rows, 2);

    let tree = sqlite::fetch_schema_tree(path_str.clone()).await.unwrap();
    assert_eq!(tree.databases.len(), 1);
    assert_eq!(tree.databases[0].tables[0].name, "users");

    let lazy_tables = sqlite::list_database_tables(path_str.clone(), "main".to_string())
        .await
        .unwrap();
    assert_eq!(lazy_tables.len(), 1);
    assert_eq!(lazy_tables[0].name, "users");

    let structure = sqlite::fetch_table_structure(
        path_str.clone(),
        Some("main".to_string()),
        "users".to_string(),
    )
    .await
    .unwrap();
    assert_eq!(structure.columns.len(), 4);
    assert!(structure.columns[0].is_primary_key);
    assert_eq!(structure.columns[0].name, "id");
    assert!(structure
        .ddl
        .as_deref()
        .is_some_and(|s| s.contains("CREATE TABLE users")));

    let res = sqlite::execute_query(
        path_str.clone(),
        "SELECT id, name, score, bio FROM users ORDER BY id ASC".to_string(),
    )
    .await
    .unwrap();
    assert_eq!(res.columns, vec!["id", "name", "score", "bio"]);
    assert_eq!(res.rows.len(), 2);
    assert_eq!(res.rows[0][1], serde_json::json!("mars"));
    assert!(res.rows[0][3].is_null());

    // 验证单事务原子提交成功
    let tx_ok = sqlite::execute_batch_tx(
        path_str.clone(),
        vec![
            "UPDATE users SET score = 95.0 WHERE id = 1;".to_string(),
            "INSERT INTO users (id, name, score, bio) VALUES (3, 'helm', 88.0, 'tx');"
                .to_string(),
        ],
    )
    .await
    .unwrap();
    assert_eq!(tx_ok.executed_count, 2);
    assert_eq!(tx_ok.total_affected_rows, 2);

    // 验证任一条主键冲突时整批自动回滚（第 1 条修改绝不残留）
    let tx_fail = sqlite::execute_batch_tx(
        path_str.clone(),
        vec![
            "UPDATE users SET name = 'should_rollback' WHERE id = 1;".to_string(),
            "INSERT INTO users (id, name, score, bio) VALUES (1, 'dup', 1.0, NULL);"
                .to_string(),
        ],
    )
    .await;
    assert!(tx_fail.is_err());
    let after = sqlite::execute_query(
        path_str.clone(),
        "SELECT name FROM users WHERE id = 1".to_string(),
    )
    .await
    .unwrap();
    assert_eq!(after.rows[0][0], serde_json::json!("mars"));

    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test]
async fn test_sqlite_list_database_objects_trigger() {
    let db_path = std::env::temp_dir().join(format!(
        "oxihelm_sqlite_objects_{}_{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let path_str = db_path.to_string_lossy().to_string();

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
             CREATE TRIGGER trg_users_audit AFTER INSERT ON users
             BEGIN
                 INSERT INTO users (id, name) VALUES (NEW.id, NEW.name);
             END;",
        )
        .unwrap();
    }

    let conn_info = ConnectionSummary {
        id: "sqlite-objects".into(),
        name: "SQLite Objects".into(),
        kind: ConnectionKind::Sqlite,
        env: oxihelm_types::EnvironmentTag::Dev,
        host: path_str.clone(),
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

    let node = list_database_objects(&conn_info, None, "main")
        .await
        .unwrap();
    assert_eq!(node.name, "main");
    assert_eq!(node.tables.len(), 1);
    assert_eq!(node.tables[0].name, "users");
    assert_eq!(node.objects.len(), 1);
    let trigger = &node.objects[0];
    assert_eq!(trigger.name, "trg_users_audit");
    assert_eq!(trigger.object_type, "TRIGGER");
    assert!(trigger
        .definition
        .as_deref()
        .is_some_and(|sql| sql.contains("CREATE TRIGGER trg_users_audit")));

    let tree = fetch_schema_tree(&conn_info, None).await.unwrap();
    assert_eq!(tree.databases[0].objects.len(), 1);
    assert_eq!(tree.databases[0].objects[0].name, "trg_users_audit");

    let _ = std::fs::remove_file(&db_path);
}

#[tokio::test]
async fn test_sqlite_fetch_database_columns_bulk() {
    let db_path = std::env::temp_dir().join(format!(
        "oxihelm_sqlite_bulk_cols_{}_{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let path_str = db_path.to_string_lossy().to_string();

    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL);
             CREATE TABLE orders (order_id INTEGER PRIMARY KEY, user_id INTEGER, amount DECIMAL(10,2));",
        )
        .unwrap();
    }

    let conn_info = ConnectionSummary {
        id: "sqlite-bulk-cols".into(),
        name: "SQLite Bulk Columns".into(),
        kind: ConnectionKind::Sqlite,
        env: oxihelm_types::EnvironmentTag::Dev,
        host: path_str,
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

    let columns = fetch_database_columns_bulk(&conn_info, None, "main")
        .await
        .unwrap();
    assert_eq!(columns.len(), 2);
    let users = columns.get("users").expect("users 列目录应存在");
    assert_eq!(
        users.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        vec!["id", "name", "score"]
    );
    assert!(users[0].is_primary_key);
    assert_eq!(users[1].data_type, "TEXT");
    let orders = columns.get("orders").expect("orders 列目录应存在");
    assert_eq!(
        orders.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
        vec!["order_id", "user_id", "amount"]
    );
    assert!(orders[0].is_primary_key);
    let _ = std::fs::remove_file(&db_path);
}
#[test]
fn test_redis_command_tokenizer() {
    let tokens =
        redis_driver::tokenize_redis_command("SET \"user:1\" 'hello world' EX 60").unwrap();
    assert_eq!(tokens, vec!["SET", "user:1", "hello world", "EX", "60"]);
    assert!(redis_driver::tokenize_redis_command("SET k 'unclosed").is_err());
}
