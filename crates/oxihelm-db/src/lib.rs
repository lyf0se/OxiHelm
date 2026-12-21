//! OxiHelm 数据库与缓存真实驱动引擎（SQLite / MySQL / PostgreSQL / Redis）。

pub mod mysql;
pub mod postgres;
pub mod redis_driver;
pub mod sqlite;

use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbQueryResult, DbSchemaTree, DbTableNode, DbTableStructure,
    DbTestResult, OxiError, OxiResult, RedisCommandResult, RedisKeyDetail, RedisKeyEntry,
};

/// 当前已支持的数据库与缓存引擎清单。
pub fn supported_engines() -> &'static [ConnectionKind] {
    &[
        ConnectionKind::Mysql,
        ConnectionKind::Postgres,
        ConnectionKind::Sqlite,
        ConnectionKind::Redis,
    ]
}

/// 按连接类型统一测试连通性。
pub async fn test_connection(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<DbTestResult> {
    match conn_info.kind {
        ConnectionKind::Sqlite => sqlite::test_connection(conn_info.host.clone()).await,
        ConnectionKind::Mysql => mysql::test_connection(conn_info, secret).await,
        ConnectionKind::Postgres => postgres::test_connection(conn_info, secret).await,
        ConnectionKind::Redis => redis_driver::test_connection(conn_info, secret).await,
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
        ConnectionKind::Mysql => mysql::fetch_schema_tree(conn_info, secret).await,
        ConnectionKind::Postgres => postgres::fetch_schema_tree(conn_info, secret).await,
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持关系型 Schema 对象树"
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
        ConnectionKind::Mysql => mysql::list_database_tables(conn_info, secret, database).await,
        ConnectionKind::Postgres => {
            postgres::list_database_tables(conn_info, secret, database).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持按库读取表列表"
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
        ConnectionKind::Mysql => {
            mysql::fetch_table_structure(conn_info, secret, database, table).await
        }
        ConnectionKind::Postgres => {
            postgres::fetch_table_structure(conn_info, secret, database, table).await
        }
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持读取表结构"
        ))),
    }
}

/// 按连接类型执行 SQL 语句。
pub async fn execute_sql(
    conn_info: &ConnectionSummary,
    secret: Option<&str>,
    database: Option<&str>,
    sql: &str,
) -> OxiResult<DbQueryResult> {
    match conn_info.kind {
        ConnectionKind::Sqlite => {
            sqlite::execute_query(conn_info.host.clone(), sql.to_string()).await
        }
        ConnectionKind::Mysql => mysql::execute_query(conn_info, secret, database, sql).await,
        ConnectionKind::Postgres => postgres::execute_query(conn_info, secret, database, sql).await,
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 不支持 SQL 执行接口"
        ))),
    }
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
