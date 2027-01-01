//! OxiHelm 数据库与缓存真实驱动引擎（SQLite / MySQL / PostgreSQL / Redis）。
pub mod ch_export_stream;
pub mod clickhouse;
pub(crate) mod clickhouse_types;
pub mod data_import;
pub(crate) mod data_io_ext;
pub mod diagnostics;
pub mod engine_depth;
pub mod excel_io;
pub mod http_tls;
pub mod java_ser;
pub mod local_file_query;
pub(crate) mod managed_pools;
pub mod mongo_admin;
pub mod mongodb_driver;
pub mod multi_query;
#[cfg(test)]
mod multi_query_tests;
pub mod mysql;
pub(crate) mod mysql_import;
#[cfg(test)]
mod mysql_import_splitter_tests;
pub(crate) mod mysql_import_syntax;
#[cfg(test)]
mod mysql_import_tests;
pub mod oracle_driver;
pub(crate) mod oracle_export;
pub mod oracle_meta;
pub mod pg_tls;
pub mod pool;
#[cfg(test)]
mod pool_tests;
pub mod postgres;
pub mod query_cancel;
pub mod query_export;
#[cfg(test)]
mod query_export_tests;
pub mod redis_driver;
pub mod session_cleanup;
pub mod session_kill;
pub mod sql_dump;
pub(crate) mod sql_dump_conn;
#[cfg(test)]
mod sql_dump_tests;
pub mod sql_io;
pub mod sql_split;
pub mod sql_stream_splitter;
pub mod sqlite;
pub mod sqlserver;
pub(crate) mod sqlserver_batch;
pub(crate) mod sqlserver_lex;
pub(crate) mod sqlserver_result;
#[cfg(test)]
#[path = "tests/sqlserver_result_tests.rs"]
mod sqlserver_result_tests;
pub(crate) mod sqlserver_stream;
pub mod table_restore;
use futures_util::stream::{self, StreamExt};
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbBatchTxResult, DbColumnMeta, DbDatabaseNode,
    DbExplainResult, DbKillSessionResult, DbQueryResult, DbSchemaTree, DbSessionListResult,
    DbTableNode, DbTableStructure, DbTestResult, LocalDataQueryInput, LocalDataSessionInfo,
    MongoDeleteDocInput, MongoInsertDocInput, MongoMutationResult, MongoQueryInput,
    MongoQueryResult, MongoUpdateDocInput, OxiError, OxiResult, RedisCommandResult, RedisKeyDetail,
    RedisKeyEntry,
};
use std::collections::HashMap;
mod engine_registry;
pub use engine_registry::supported_engines;
/// 按连接类型统一测试连通性。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<DbTestResult> {
    match conn_info.kind {
        ConnectionKind::Sqlite => sqlite::test_connection(conn_info.host.clone()).await,
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::test_connection(conn_info, secret).await
        }
        ConnectionKind::Postgres => postgres::test_connection(conn_info, secret).await,
        ConnectionKind::Redis => redis_driver::test_connection(conn_info, secret).await,
        ConnectionKind::Mongodb => mongodb_driver::test_connection(conn_info, secret).await,
        ConnectionKind::Clickhouse => clickhouse::test_connection(conn_info, secret).await,
        ConnectionKind::Sqlserver => sqlserver::test_connection(conn_info, secret).await,
        ConnectionKind::Oracle => oracle_driver::test_connection(conn_info, secret).await,
        other => Err(OxiError::NotImplemented(format!(
            "当前版本暂未接入 {other:?} 实时驱动，规划于后续阶段"
        ))),
    }
}
/// 按连接类型获取数据库 Schema 对象树。
pub async fn fetch_schema_tree(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<DbSchemaTree> {
    match conn_info.kind {
        ConnectionKind::Sqlite => sqlite::fetch_schema_tree(conn_info.host.clone()).await,
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::fetch_schema_tree(conn_info, secret).await
        }
        ConnectionKind::Postgres => postgres::fetch_schema_tree(conn_info, secret).await,
        ConnectionKind::Mongodb => mongodb_driver::fetch_schema_tree(conn_info, secret).await,
        ConnectionKind::Clickhouse => clickhouse::fetch_schema_tree(conn_info, secret).await,
        ConnectionKind::Sqlserver => sqlserver::fetch_schema_tree(conn_info, secret).await,
        ConnectionKind::Oracle => oracle_driver::fetch_schema_tree(conn_info, secret).await,
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持数据库 Schema 对象树"
        ))),
    }
}

/// 按库懒加载指定数据库的表与视图列表。
pub async fn list_database_tables(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: &str,
) -> OxiResult<Vec<DbTableNode>> {
    match conn_info.kind {
        ConnectionKind::Sqlite => {
            sqlite::list_database_tables(conn_info.host.clone(), database.to_string()).await
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::list_database_tables(conn_info, secret, database).await
        }
        ConnectionKind::Postgres => {
            postgres::list_database_tables(conn_info, secret, database).await
        }
        ConnectionKind::Mongodb => {
            mongodb_driver::list_database_tables(conn_info, secret, database).await
        }
        ConnectionKind::Clickhouse => {
            clickhouse::list_database_tables(conn_info, secret, database).await
        }
        ConnectionKind::Sqlserver => {
            sqlserver::list_database_tables(conn_info, secret, database).await
        }
        ConnectionKind::Oracle => {
            oracle_driver::list_database_tables(conn_info, secret, database).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持按库读取表列表"
        ))),
    }
}

/// 按库懒加载指定数据库的表/视图与例程/触发器/序列/事件对象元数据。
pub async fn list_database_objects(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    match conn_info.kind {
        ConnectionKind::Sqlite => {
            sqlite::list_database_objects(conn_info.host.clone(), database.to_string()).await
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::list_database_objects(conn_info, secret, database).await
        }
        ConnectionKind::Postgres => {
            postgres::list_database_objects(conn_info, secret, database).await
        }
        ConnectionKind::Mongodb => {
            mongodb_driver::list_database_objects(conn_info, secret, database).await
        }
        ConnectionKind::Clickhouse => {
            clickhouse::list_database_objects(conn_info, secret, database).await
        }
        ConnectionKind::Sqlserver => {
            sqlserver::list_database_objects(conn_info, secret, database).await
        }
        ConnectionKind::Oracle => {
            oracle_driver::list_database_objects(conn_info, secret, database).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持按库读取对象元数据"
        ))),
    }
}

/// 读取指定表的字段结构与 DDL。
pub async fn fetch_table_structure(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    match conn_info.kind {
        ConnectionKind::Sqlite => {
            sqlite::fetch_table_structure(
                conn_info.host.clone(),
                database.map(str::to_string),
                table.to_string(),
            )
            .await
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::fetch_table_structure(conn_info, secret, database, table).await
        }
        ConnectionKind::Postgres => {
            postgres::fetch_table_structure(conn_info, secret, database, table).await
        }
        ConnectionKind::Mongodb => {
            mongodb_driver::fetch_table_structure(conn_info, secret, database, table).await
        }
        ConnectionKind::Clickhouse => {
            clickhouse::fetch_table_structure(conn_info, secret, database, table).await
        }
        ConnectionKind::Sqlserver => {
            sqlserver::fetch_table_structure(conn_info, secret, database, table).await
        }
        ConnectionKind::Oracle => {
            oracle_driver::fetch_table_structure(conn_info, secret, database, table).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持读取表结构"
        ))),
    }
}

/// 批量懒加载指定数据库全部表/视图的列目录（限并发 8，最多 200 张表；单表失败自动跳过）。
pub async fn fetch_database_columns_bulk(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: &str,
) -> OxiResult<HashMap<String, Vec<DbColumnMeta>>> {
    const MAX_CONCURRENCY: usize = 8;
    const MAX_TABLES: usize = 200;
    let tables = list_database_tables(conn_info, secret, database).await?;
    let fetched: Vec<Option<(String, Vec<DbColumnMeta>)>> =
        stream::iter(tables.into_iter().take(MAX_TABLES))
            .map(|table| async move {
                let structure =
                    fetch_table_structure(conn_info, secret, Some(database), &table.name)
                        .await
                        .ok()?;
                Some((table.name, structure.columns))
            })
            .buffer_unordered(MAX_CONCURRENCY)
            .collect()
            .await;
    let mut columns_by_table = HashMap::with_capacity(fetched.len());
    for entry in fetched.into_iter().flatten() {
        columns_by_table.insert(entry.0, entry.1);
    }
    Ok(columns_by_table)
}

/// 按连接类型执行 SQL 语句。
pub async fn execute_sql(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    execute_sql_cancellable(conn_info, secret, database, sql, None).await
}

/// 按连接类型执行支持取消令牌的 SQL 语句。
pub async fn execute_sql_cancellable(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    sql: &str,
    query_id: Option<&str>,
) -> OxiResult<DbQueryResult> {
    match conn_info.kind {
        ConnectionKind::Sqlite => {
            sqlite::execute_query_cancellable(
                conn_info.host.clone(),
                sql.to_string(),
                query_id.map(str::to_string),
            )
            .await
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::execute_query_cancellable(conn_info, secret, database, sql, query_id).await
        }
        ConnectionKind::Postgres => {
            postgres::execute_query_cancellable(conn_info, secret, database, sql, query_id).await
        }
        ConnectionKind::Clickhouse => {
            clickhouse::execute_query_cancellable(conn_info, secret, database, sql, query_id).await
        }
        ConnectionKind::Sqlserver => {
            sqlserver::execute_query_cancellable(conn_info, secret, database, sql, query_id).await
        }
        ConnectionKind::Oracle => oracle_driver::execute_query(conn_info, secret, sql).await,
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持 SQL 执行接口"
        ))),
    }
}

/// 在单个数据库事务内原子执行多条写 SQL（任一条失败整批自动回滚）。
pub async fn execute_sql_batch_tx(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    statements: &[String],
) -> OxiResult<DbBatchTxResult> {
    match conn_info.kind {
        ConnectionKind::Sqlite => {
            sqlite::execute_batch_tx(conn_info.host.clone(), statements.to_vec()).await
        }
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            mysql::execute_batch_tx(conn_info, secret, database, statements).await
        }
        ConnectionKind::Postgres => {
            postgres::execute_batch_tx(conn_info, secret, database, statements).await
        }
        ConnectionKind::Clickhouse => {
            clickhouse::execute_batch_tx(conn_info, secret, database, statements).await
        }
        ConnectionKind::Sqlserver => {
            sqlserver::execute_batch_tx(conn_info, secret, database, statements).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 暂不支持批量原子事务执行"
        ))),
    }
}

/// 执行只读 SQL 的 EXPLAIN 执行计划分析并输出统一树形节点。
pub async fn explain_sql(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbExplainResult> {
    diagnostics::explain_sql(conn_info, secret, database, sql).await
}

/// 读取当前数据库活跃会话列表（MySQL / PostgreSQL）。
pub async fn list_active_sessions(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
) -> OxiResult<DbSessionListResult> {
    diagnostics::list_active_sessions(conn_info, secret, database).await
}

/// 执行已过风控审核的数据库会话终止 / 查询中断操作。
pub async fn kill_session(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    session_id: &str,
    query_only: bool,
) -> OxiResult<DbKillSessionResult> {
    diagnostics::kill_session(conn_info, secret, session_id, query_only).await
}

/// 分页查询 MongoDB 集合文档（支持 Filter / Sort / Projection JSON）。
pub async fn mongo_query_documents(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &MongoQueryInput,
) -> OxiResult<MongoQueryResult> {
    if conn_info.kind != ConnectionKind::Mongodb {
        return Err(OxiError::Validation(
            "仅 MongoDB 连接支持文档集合查询".to_string(),
        ));
    }
    mongodb_driver::query_documents(conn_info, secret, input).await
}

/// 插入单条 MongoDB 文档。
pub async fn mongo_insert_document(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &MongoInsertDocInput,
) -> OxiResult<MongoMutationResult> {
    if conn_info.kind != ConnectionKind::Mongodb {
        return Err(OxiError::Validation(
            "仅 MongoDB 连接支持文档插入".to_string(),
        ));
    }
    mongodb_driver::insert_document(conn_info, secret, input).await
}

/// 更新或替换单条 MongoDB 文档。
pub async fn mongo_update_document(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &MongoUpdateDocInput,
) -> OxiResult<MongoMutationResult> {
    if conn_info.kind != ConnectionKind::Mongodb {
        return Err(OxiError::Validation(
            "仅 MongoDB 连接支持文档更新".to_string(),
        ));
    }
    mongodb_driver::update_document(conn_info, secret, input).await
}

/// 删除单条 MongoDB 文档。
pub async fn mongo_delete_document(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    input: &MongoDeleteDocInput,
) -> OxiResult<MongoMutationResult> {
    if conn_info.kind != ConnectionKind::Mongodb {
        return Err(OxiError::Validation(
            "仅 MongoDB 连接支持文档删除".to_string(),
        ));
    }
    mongodb_driver::delete_document(conn_info, secret, input).await
}

/// 打开本地数据文件（CSV / TSV / JSON / NDJSON / Parquet / SQLite）建立临时分析会话。
pub async fn open_local_data_file(file_path: String) -> OxiResult<LocalDataSessionInfo> {
    local_file_query::open_local_data_file(file_path).await
}

/// 对已打开的本地数据文件临时会话执行只读 SQL 聚合查询。
pub async fn query_local_data_file(input: LocalDataQueryInput) -> OxiResult<DbQueryResult> {
    local_file_query::query_local_data_file(input).await
}

/// 关闭并释放指定本地数据文件临时会话。
pub fn close_local_data_file(session_id: &str) -> bool {
    local_file_query::close_local_data_file(session_id)
}

/// 扫描 Redis 键空间。
pub async fn redis_scan_keys(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    pattern: &str,
    count: usize,
) -> OxiResult<Vec<RedisKeyEntry>> {
    if conn_info.kind != ConnectionKind::Redis {
        return Err(OxiError::Validation(
            "仅 Redis 连接支持键空间扫描".to_string(),
        ));
    }
    redis_driver::scan_keys(conn_info, secret, pattern, count).await
}

/// 读取 Redis 键详情。
pub async fn redis_get_key_detail(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    key: &str,
) -> OxiResult<RedisKeyDetail> {
    if conn_info.kind != ConnectionKind::Redis {
        return Err(OxiError::Validation(
            "仅 Redis 连接支持读取键详情".to_string(),
        ));
    }
    redis_driver::get_key_detail(conn_info, secret, key).await
}

/// 执行 Redis 原生命令。
pub async fn redis_execute_command(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    command: &str,
) -> OxiResult<RedisCommandResult> {
    if conn_info.kind != ConnectionKind::Redis {
        return Err(OxiError::Validation(
            "仅 Redis 连接支持执行 Redis 命令".to_string(),
        ));
    }
    redis_driver::execute_command(conn_info, secret, command).await
}

/// 图形化新增或更新 Redis 键（支持自动保留原 TTL）。
pub async fn redis_save_key(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    key: &str,
    key_type: &str,
    value: &serde_json::Value,
    ttl_secs: Option<i64>,
    preserve_ttl: bool,
) -> OxiResult<RedisKeyDetail> {
    if conn_info.kind != ConnectionKind::Redis {
        return Err(OxiError::Validation(
            "仅 Redis 连接支持保存键值".to_string(),
        ));
    }
    redis_driver::save_key(
        conn_info,
        secret,
        key,
        key_type,
        value,
        ttl_secs,
        preserve_ttl,
    )
    .await
}

/// 图形化删除单个 Redis 键。
pub async fn redis_delete_key(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    key: &str,
) -> OxiResult<u64> {
    if conn_info.kind != ConnectionKind::Redis {
        return Err(OxiError::Validation("仅 Redis 连接支持删除键".to_string()));
    }
    redis_driver::delete_key(conn_info, secret, key).await
}

#[cfg(test)]
mod tests {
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
}
