//! MongoDB 集合管理、批量文档 CRUD 与流式 BSON 恢复的核心编排（独立模块，避免核心根文件膨胀）。
//!
//! 所有写操作统一经 `enforce_risk_guard` 服务端风控复核（只读连接一律拒绝），
//! 长任务（BSON 恢复）复用 `sql_io_cancels` 取消标志表并推送 `DbSqlIoProgress` 进度。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use oxihelm_types::{
    ActionDomain, ConnectionKind, ConnectionSummary, DbSqlIoProgress, MongoBulkDeleteInput,
    MongoBulkInsertInput, MongoBulkMutationResult, MongoBulkUpdateInput,
    MongoCreateCollectionInput, MongoDropCollectionInput, MongoRenameCollectionInput,
    MongoRestoreBsonInput, OxiError, OxiResult,
};

use crate::OxiHelmCore;

/// 构造 MongoDB 新建集合的风控伪 SQL（CREATE TABLE → L1）。
pub(crate) fn build_mongo_create_collection_risk_sql(database: &str, collection: &str) -> String {
    format!(
        "CREATE TABLE {}.{} (doc TEXT)",
        database.trim(),
        collection.trim()
    )
}

/// 构造 MongoDB 删除集合的风控伪 SQL（DROP TABLE → L2）。
pub(crate) fn build_mongo_drop_collection_risk_sql(database: &str, collection: &str) -> String {
    format!("DROP TABLE {}.{}", database.trim(), collection.trim())
}

/// 构造 MongoDB 重命名集合的风控伪 SQL；`drop_target=true` 时附带 DROP TABLE 升格 L2。
pub(crate) fn build_mongo_rename_collection_risk_sql(
    database: &str,
    collection: &str,
    new_name: &str,
    drop_target: bool,
) -> String {
    let db = database.trim();
    let old = collection.trim();
    let next = new_name.trim();
    if drop_target {
        format!("DROP TABLE {db}.{next}\nALTER TABLE {db}.{old} RENAME TO {db}.{next}")
    } else {
        format!("ALTER TABLE {db}.{old} RENAME TO {db}.{next}")
    }
}

/// 构造 MongoDB BSON 恢复的风控伪 SQL；`drop_before=true` 时先 DROP 再 INSERT（升格 L2）。
pub(crate) fn build_mongo_restore_risk_sql(
    database: &str,
    collection: &str,
    drop_before: bool,
) -> String {
    let target = format!("{}.{}", database.trim(), collection.trim());
    if drop_before {
        format!("DROP TABLE {target}\nINSERT INTO {target} (doc) VALUES ('mongo_document')")
    } else {
        format!("INSERT INTO {target} (doc) VALUES ('mongo_document')")
    }
}

impl OxiHelmCore {
    fn ensure_mongo_kind(conn: &ConnectionSummary) -> OxiResult<()> {
        if conn.kind == ConnectionKind::Mongodb {
            Ok(())
        } else {
            Err(OxiError::Validation(format!(
                "仅 MongoDB 连接支持该操作（当前类型：{:?}）",
                conn.kind
            )))
        }
    }

    fn validate_mongo_target(database: &str, collection: &str) -> OxiResult<()> {
        oxihelm_db::mongo_crud::validate_db_name(database)?;
        oxihelm_db::mongo_crud::validate_collection_name(collection)?;
        Ok(())
    }

    fn register_mongo_cancel(&self, task_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.insert(task_id.to_owned(), Arc::clone(&flag));
        }
        flag
    }

    fn clear_mongo_cancel(&self, task_id: &str) {
        if let Ok(mut guard) = self.sql_io_cancels.lock() {
            guard.remove(task_id);
        }
    }

    /// 取消正在运行的 MongoDB BSON 恢复任务。
    pub fn mongo_cancel_task(&self, task_id: &str) -> bool {
        let key = task_id.trim();
        if key.is_empty() {
            return false;
        }
        if let Ok(guard) = self.sql_io_cancels.lock() {
            if let Some(flag) = guard.get(key) {
                flag.store(true, Ordering::SeqCst);
                return true;
            }
        }
        false
    }

    /// 新建 MongoDB 集合（经 L1 风控复核）。
    pub async fn mongo_create_collection(
        &self,
        input: MongoCreateCollectionInput,
    ) -> OxiResult<MongoBulkMutationResult> {
        Self::validate_mongo_target(&input.database, &input.collection)?;
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_mongo_kind(&raw_conn)?;
        let risk_sql = build_mongo_create_collection_risk_sql(&input.database, &input.collection);
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_crud::create_collection(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
        )
        .await
    }

    /// 删除 MongoDB 集合（经 L2 风控确认）。
    pub async fn mongo_drop_collection(
        &self,
        input: MongoDropCollectionInput,
    ) -> OxiResult<MongoBulkMutationResult> {
        Self::validate_mongo_target(&input.database, &input.collection)?;
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_mongo_kind(&raw_conn)?;
        let risk_sql = build_mongo_drop_collection_risk_sql(&input.database, &input.collection);
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_crud::drop_collection(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
        )
        .await
    }

    /// 重命名 MongoDB 集合（`dropTarget=true` 时经 L2 风控确认）。
    pub async fn mongo_rename_collection(
        &self,
        input: MongoRenameCollectionInput,
    ) -> OxiResult<MongoBulkMutationResult> {
        Self::validate_mongo_target(&input.database, &input.collection)?;
        oxihelm_db::mongo_crud::validate_collection_name(&input.new_name)?;
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_mongo_kind(&raw_conn)?;
        let risk_sql = build_mongo_rename_collection_risk_sql(
            &input.database,
            &input.collection,
            &input.new_name,
            input.drop_target,
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_crud::rename_collection(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.new_name,
            input.drop_target,
        )
        .await
    }

    /// 批量插入 MongoDB 文档（JSON 数组，经 L1 风控复核）。
    pub async fn mongo_bulk_insert(
        &self,
        input: MongoBulkInsertInput,
    ) -> OxiResult<MongoBulkMutationResult> {
        Self::validate_mongo_target(&input.database, &input.collection)?;
        // 在风控前先校验文档数组形状与数量上限，避免无效请求进入审计
        oxihelm_db::mongo_crud::parse_json_array_to_bson_docs(&input.documents_json)?;
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_mongo_kind(&raw_conn)?;
        let risk_sql = oxihelm_db::mongodb_driver::build_mongo_risk_command(
            "insert",
            &input.database,
            &input.collection,
            None,
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_crud::bulk_insert_documents(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.documents_json,
            input.ordered,
        )
        .await
    }

    /// 批量更新 MongoDB 文档（`update_many`，必须带非空筛选与更新操作符）。
    pub async fn mongo_bulk_update(
        &self,
        input: MongoBulkUpdateInput,
    ) -> OxiResult<MongoBulkMutationResult> {
        Self::validate_mongo_target(&input.database, &input.collection)?;
        oxihelm_db::mongo_crud::parse_non_empty_filter(&input.filter_json)?;
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_mongo_kind(&raw_conn)?;
        let risk_sql = oxihelm_db::mongodb_driver::build_mongo_risk_command(
            "update",
            &input.database,
            &input.collection,
            Some(&input.filter_json),
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_crud::bulk_update_documents(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.filter_json,
            &input.update_json,
        )
        .await
    }

    /// 批量删除 MongoDB 文档（`delete_many`，必须带非空筛选条件）。
    pub async fn mongo_bulk_delete(
        &self,
        input: MongoBulkDeleteInput,
    ) -> OxiResult<MongoBulkMutationResult> {
        Self::validate_mongo_target(&input.database, &input.collection)?;
        oxihelm_db::mongo_crud::parse_non_empty_filter(&input.filter_json)?;
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_mongo_kind(&raw_conn)?;
        let risk_sql = oxihelm_db::mongodb_driver::build_mongo_risk_command(
            "delete",
            &input.database,
            &input.collection,
            Some(&input.filter_json),
        );
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_crud::bulk_delete_documents(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.filter_json,
        )
        .await
    }

    /// 流式恢复 `.bson` / `.bson.gz` 到目标集合（可选恢复前清空集合，支持进度与取消）。
    pub async fn mongo_restore_bson<F>(
        &self,
        input: MongoRestoreBsonInput,
        task_id: String,
        on_progress: F,
    ) -> OxiResult<MongoBulkMutationResult>
    where
        F: FnMut(DbSqlIoProgress) + Send,
    {
        Self::validate_mongo_target(&input.database, &input.collection)?;
        if input.file_path.trim().is_empty() {
            return Err(OxiError::Validation("BSON 文件路径不能为空".into()));
        }
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        Self::ensure_mongo_kind(&raw_conn)?;
        let risk_sql =
            build_mongo_restore_risk_sql(&input.database, &input.collection, input.drop_before);
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &risk_sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            input.confirmed,
            input.confirm_phrase.as_deref(),
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let cancel = self.register_mongo_cancel(&task_id);
        let result = oxihelm_db::mongo_crud::restore_bson_file(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.file_path,
            input.drop_before,
            input.batch_size,
            &task_id,
            cancel,
            on_progress,
        )
        .await;
        self.clear_mongo_cancel(&task_id);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{EnvironmentTag, RiskAssessInput, RiskLevel};

    fn assess(sql: &str, env: EnvironmentTag) -> RiskLevel {
        oxihelm_ai::assess_command_risk(&RiskAssessInput::new(
            ActionDomain::Sql,
            sql,
            env,
            "mongo-dev",
        ))
        .level
    }

    #[test]
    fn mongo_collection_and_bulk_risk_sql_levels_are_safe() {
        assert_eq!(
            build_mongo_create_collection_risk_sql("shop", "orders"),
            "CREATE TABLE shop.orders (doc TEXT)"
        );
        assert_eq!(
            build_mongo_drop_collection_risk_sql("shop", "orders"),
            "DROP TABLE shop.orders"
        );
        assert_eq!(
            build_mongo_rename_collection_risk_sql("shop", "orders", "orders_old", false),
            "ALTER TABLE shop.orders RENAME TO shop.orders_old"
        );
        let drop_rename =
            build_mongo_rename_collection_risk_sql("shop", "orders", "orders_old", true);
        assert!(drop_rename.starts_with("DROP TABLE shop.orders_old\n"));
        let restore_drop = build_mongo_restore_risk_sql("shop", "orders", true);
        assert!(restore_drop.starts_with("DROP TABLE shop.orders\n"));
        assert_eq!(
            build_mongo_restore_risk_sql("shop", "orders", false),
            "INSERT INTO shop.orders (doc) VALUES ('mongo_document')"
        );

        // Dev 环境：CREATE/ALTER/INSERT 至少 L1，DROP 必为 L2
        assert!(
            assess(
                &build_mongo_create_collection_risk_sql("shop", "orders"),
                EnvironmentTag::Dev
            ) >= RiskLevel::L1WriteChange
        );
        assert!(
            assess(
                &build_mongo_rename_collection_risk_sql("shop", "a", "b", false),
                EnvironmentTag::Dev
            ) >= RiskLevel::L1WriteChange
        );
        assert_eq!(
            assess(
                &build_mongo_drop_collection_risk_sql("shop", "orders"),
                EnvironmentTag::Dev
            ),
            RiskLevel::L2Destructive
        );
        assert_eq!(
            assess(&drop_rename, EnvironmentTag::Dev),
            RiskLevel::L2Destructive
        );
        assert_eq!(
            assess(&restore_drop, EnvironmentTag::Dev),
            RiskLevel::L2Destructive
        );
        assert!(
            assess(
                &build_mongo_restore_risk_sql("shop", "orders", false),
                EnvironmentTag::Dev
            ) >= RiskLevel::L1WriteChange
        );
    }

    #[test]
    fn mongo_kind_guard_rejects_non_mongodb_connections() {
        let conn = ConnectionSummary {
            id: "mysql-1".into(),
            name: "mysql".into(),
            kind: ConnectionKind::Mysql,
            env: EnvironmentTag::Dev,
            host: "127.0.0.1".into(),
            port: 3306,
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
        let err = OxiHelmCore::ensure_mongo_kind(&conn).unwrap_err();
        assert!(format!("{err}").contains("仅 MongoDB 连接"), "{err}");
        let mut ok = conn;
        ok.kind = ConnectionKind::Mongodb;
        assert!(OxiHelmCore::ensure_mongo_kind(&ok).is_ok());
    }
}
