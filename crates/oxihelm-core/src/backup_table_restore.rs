//! 按表恢复 SQL 备份（迭代 C P1-6）：仅把备份文件中属于所选表的 DDL/数据语句送入流式导入通道。
//!
//! - 支持 MySQL / MariaDB / PostgreSQL / SQLite（优先 MySQL/PG），其余引擎返回明确不支持错误；
//! - 通过 `oxihelm_db::table_restore::extract_table_restore_sql` 流式筛选语句（自动编码识别），
//!   写入临时文件后复用既有 `db_import_sql`（预扫描风控 + 事务导入 + 行号错误定位），结束后清理临时文件；
//! - 所选表在备份文件中不存在时直接报错，不执行任何写入。

use std::fs;
use std::path::PathBuf;

use oxihelm_types::{
    ConnectionKind, DbImportSqlInput, DbImportSqlResult, DbTableRestoreInput, OxiError, OxiResult,
};

use crate::OxiHelmCore;

/// 临时过滤 SQL 文件的 RAII 清理守卫。
struct TempSqlFile(PathBuf);

impl Drop for TempSqlFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

impl OxiHelmCore {
    /// 按表恢复 SQL 备份：仅导入备份文件中属于 `input.tables` 的表结构/索引/数据语句。
    pub async fn restore_sql_backup_tables(
        &self,
        input: DbTableRestoreInput,
    ) -> OxiResult<DbImportSqlResult> {
        let raw_path = input.file_path.trim();
        if raw_path.is_empty() {
            return Err(OxiError::Validation("备份 SQL 文件路径不能为空".into()));
        }
        let file = PathBuf::from(raw_path);
        if !file.is_file() {
            return Err(OxiError::Validation(format!(
                "备份 SQL 文件不存在：{}",
                file.display()
            )));
        }
        let (raw_conn, _secret) = self.load_conn_with_secret(&input.connection_id)?;
        if !matches!(
            raw_conn.kind,
            ConnectionKind::Mysql
                | ConnectionKind::Mariadb
                | ConnectionKind::Postgres
                | ConnectionKind::Sqlite
        ) {
            return Err(OxiError::NotImplemented(
                "按表恢复暂仅支持 MySQL / MariaDB / PostgreSQL / SQLite".into(),
            ));
        }
        let canonical = fs::canonicalize(&file).map_err(|e| {
            OxiError::Validation(format!(
                "解析备份 SQL 文件路径失败（{}）: {e}",
                file.display()
            ))
        })?;
        let canonical_text = canonical
            .to_string_lossy()
            .trim_start_matches("\\\\?\\")
            .trim()
            .to_string();
        let extract = oxihelm_db::table_restore::extract_table_restore_sql(
            &canonical_text,
            raw_conn.kind,
            &input.tables,
        )?;
        let missing: Vec<String> = input
            .tables
            .iter()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .filter(|t| {
                let short = t
                    .rsplit('.')
                    .next()
                    .unwrap_or(t)
                    .trim_matches(|c| c == '"' || c == '`' || c == '[' || c == ']');
                !extract.found_tables.iter().any(|found| {
                    let found_short = found
                        .rsplit('.')
                        .next()
                        .unwrap_or(found)
                        .trim_matches(|c| c == '"' || c == '`' || c == '[' || c == ']');
                    found.eq_ignore_ascii_case(t) || found_short.eq_ignore_ascii_case(short)
                })
            })
            .collect();
        if !missing.is_empty() {
            return Err(OxiError::Validation(format!(
                "备份文件中未找到所选表的语句：{}（未执行任何恢复）",
                missing.join("、")
            )));
        }
        if extract.sql.trim().is_empty() {
            return Err(OxiError::Validation(
                "备份文件中没有可恢复的语句（未执行任何恢复）".into(),
            ));
        }

        let temp_path = std::env::temp_dir().join(format!(
            "oxihelm_table_restore_{}_{}.sql",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::write(&temp_path, extract.sql.as_bytes()).map_err(|e| {
            OxiError::Execution(format!(
                "写入按表恢复临时文件失败（{}）: {e}",
                temp_path.display()
            ))
        })?;
        let _guard = TempSqlFile(temp_path.clone());
        let task_id = format!("table_restore_{}", chrono::Utc::now().timestamp_millis());
        let result = self
            .db_import_sql(
                DbImportSqlInput {
                    connection_id: input.connection_id,
                    database: input.database,
                    file_path: temp_path.to_string_lossy().into_owned(),
                    continue_on_error: false,
                    confirmed: input.confirmed,
                    confirm_phrase: input.confirm_phrase,
                },
                task_id,
                |_| {},
            )
            .await?;
        Ok(DbImportSqlResult {
            message: format!(
                "已按表恢复 {} 张表（{} 条语句，跳过其它表语句 {} 条）：{}",
                extract.found_tables.len(),
                extract.statement_count,
                extract.skipped_statements,
                result.message
            ),
            ..result
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{DbQueryInput, EnvironmentTag, SaveConnectionInput};

    fn unique_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "oxi_tbl_restore_{tag}_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ))
    }

    #[tokio::test]
    async fn restore_selected_table_only_and_reject_missing_table() {
        let dir = unique_dir("core");
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("target.sqlite");
        let db_path_str = db_path.to_str().unwrap().to_owned();

        let core = OxiHelmCore::open_at(&dir).unwrap();
        core.vault_initialize("RestorePass#2026").unwrap();
        let conn = core
            .save_connection(SaveConnectionInput {
                id: None,
                name: "sqlite-restore".into(),
                kind: ConnectionKind::Sqlite,
                env: EnvironmentTag::Dev,
                host: db_path_str,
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
                secret_payload: None,
            })
            .unwrap();
        let backup_path = dir.join("backup.sql");
        fs::write(
            &backup_path,
            "CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO orders (id, note) VALUES (1, 'a;b'), (2, 'c');\nCREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);\nINSERT INTO users (id, name) VALUES (9, 'z');\n",
        )
        .unwrap();
        let backup_path_str = backup_path.to_str().unwrap().to_owned();

        // 所选表不存在于备份文件 → 直接报错且不写入任何对象
        let missing = core
            .restore_sql_backup_tables(DbTableRestoreInput {
                connection_id: conn.id.clone(),
                database: None,
                file_path: backup_path_str.clone(),
                tables: vec!["ghost".into()],
                confirmed: true,
                confirm_phrase: None,
            })
            .await;
        assert!(missing.is_err());
        assert!(missing.unwrap_err().to_string().contains("未找到"));

        // 仅恢复 orders：users 的语句被跳过
        let res = core
            .restore_sql_backup_tables(DbTableRestoreInput {
                connection_id: conn.id.clone(),
                database: None,
                file_path: backup_path_str,
                tables: vec!["orders".into()],
                confirmed: true,
                confirm_phrase: None,
            })
            .await
            .unwrap();
        assert!(res.message.contains("已按表恢复 1 张表"), "{}", res.message);
        assert!(res.message.contains("跳过其它表语句"), "{}", res.message);

        let query = |sql: &str| {
            let core = &core;
            let connection_id = conn.id.clone();
            let sql = sql.to_owned();
            async move {
                core.db_execute_query(DbQueryInput {
                    connection_id,
                    database: None,
                    sql,
                    confirmed: true,
                    confirm_phrase: None,
                })
                .await
            }
        };
        let orders = query("SELECT id, note FROM orders ORDER BY id")
            .await
            .unwrap();
        assert_eq!(orders.rows.len(), 2);
        assert_eq!(orders.rows[0][1], serde_json::json!("a;b"));
        assert_eq!(orders.rows[1][1], serde_json::json!("c"));
        let users = query("SELECT name FROM users").await;
        assert!(users.is_err(), "未选中的 users 表不应被恢复");

        let _ = fs::remove_dir_all(&dir);
    }
}
