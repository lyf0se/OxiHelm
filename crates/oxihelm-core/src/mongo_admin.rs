//! MongoDB 聚合与索引管理的核心编排（独立模块，避免核心根文件膨胀）。

use oxihelm_types::{
    ActionDomain, MongoAggregateInput, MongoCreateIndexInput, MongoDropIndexInput,
};

use crate::{OxiHelmCore, OxiResult};

impl OxiHelmCore {
    /// 执行 MongoDB 只读聚合管道（禁止 `$out`/`$merge` 写阶段）。
    pub async fn mongo_aggregate(
        &self,
        input: MongoAggregateInput,
    ) -> OxiResult<serde_json::Value> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_admin::mongo_aggregate(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.pipeline_json,
            input.limit,
        )
        .await
    }

    /// 列出 MongoDB 集合索引（只读）。
    pub async fn mongo_list_indexes(
        &self,
        connection_id: &str,
        database: &str,
        collection: &str,
    ) -> OxiResult<serde_json::Value> {
        let (raw_conn, secret) = self.load_conn_with_secret(connection_id)?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        oxihelm_db::mongo_admin::mongo_list_indexes(&conn, secret.as_deref(), database, collection)
            .await
    }

    /// 创建 MongoDB 索引（强制经服务端 L1/L2 风控确认）。
    pub async fn mongo_create_index(
        &self,
        input: MongoCreateIndexInput,
    ) -> OxiResult<serde_json::Value> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let keys = oxihelm_db::mongo_admin::validate_index_keys(&input.keys_json)?;
        let first_field = keys
            .iter()
            .next()
            .map(|(k, _)| k.clone())
            .unwrap_or_default();
        let target = format!("{}.{}", input.database.trim(), input.collection.trim());
        let risk_sql = format!("CREATE INDEX mongo_idx ON {target} ({first_field})");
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
        oxihelm_db::mongo_admin::mongo_create_index(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.keys_json,
            input.unique,
            input.index_name.as_deref(),
        )
        .await
    }

    /// 删除 MongoDB 索引（强制经服务端 L2 风控确认，禁止删除 `_id_`）。
    pub async fn mongo_drop_index(
        &self,
        input: MongoDropIndexInput,
    ) -> OxiResult<serde_json::Value> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let target = format!("{}.{}", input.database.trim(), input.collection.trim());
        let risk_sql = format!("DROP INDEX {} ON {target}", input.index_name.trim());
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
        oxihelm_db::mongo_admin::mongo_drop_index(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.index_name,
        )
        .await
    }
}
