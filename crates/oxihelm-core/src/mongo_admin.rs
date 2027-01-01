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
        crate::statement_timeout::run_read_with_policy(oxihelm_db::mongo_admin::mongo_aggregate(
            &conn,
            secret.as_deref(),
            &input.database,
            &input.collection,
            &input.pipeline_json,
            input.limit,
        ))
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
        crate::statement_timeout::run_read_with_policy(oxihelm_db::mongo_admin::mongo_list_indexes(
            &conn,
            secret.as_deref(),
            database,
            collection,
        ))
        .await
    }

    /// 创建 MongoDB 索引（强制经服务端 L1/L2 风控确认）。
    pub async fn mongo_create_index(
        &self,
        input: MongoCreateIndexInput,
    ) -> OxiResult<serde_json::Value> {
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
        let keys = oxihelm_db::mongo_admin::validate_index_keys(&input.keys_json)?;
        let key_dirs = oxihelm_db::mongo_admin::index_key_directions(&keys);
        let target = format!("{}.{}", input.database.trim(), input.collection.trim());
        let risk_sql = build_mongo_create_index_risk_sql(
            &key_dirs,
            input.unique,
            input.index_name.as_deref(),
            &target,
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

/// 构造 MongoDB 创建索引的伪 SQL（用于 L1/L2 风控评估与审计）：
/// 包含全部复合键及其方向、UNIQUE 标记与索引名，避免仅凭首字段被误判为低风险。
pub(crate) fn build_mongo_create_index_risk_sql(
    keys: &[(String, String)],
    unique: bool,
    index_name: Option<&str>,
    target: &str,
) -> String {
    let name = index_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("mongo_idx");
    let columns = keys
        .iter()
        .map(|(field, direction)| format!("{field} {direction}"))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "CREATE {}INDEX {name} ON {target} ({columns})",
        if unique { "UNIQUE " } else { "" }
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxihelm_types::{ActionDomain, EnvironmentTag, RiskAssessInput, RiskLevel};

    #[test]
    fn test_build_mongo_create_index_risk_sql_includes_all_keys_and_unique() {
        let keys = vec![
            ("email".to_string(), "ASC".to_string()),
            ("createdAt".to_string(), "DESC".to_string()),
        ];
        assert_eq!(
            build_mongo_create_index_risk_sql(&keys, true, Some("uniq_email_age"), "app.users"),
            "CREATE UNIQUE INDEX uniq_email_age ON app.users (email ASC, createdAt DESC)"
        );
        assert_eq!(
            build_mongo_create_index_risk_sql(&keys, false, None, "app.users"),
            "CREATE INDEX mongo_idx ON app.users (email ASC, createdAt DESC)"
        );
        assert_eq!(
            build_mongo_create_index_risk_sql(&keys[..1], false, Some("  "), "app.users"),
            "CREATE INDEX mongo_idx ON app.users (email ASC)"
        );
        assert_eq!(
            build_mongo_create_index_risk_sql(&keys[..1], true, Some("loc_2d"), "app.users"),
            "CREATE UNIQUE INDEX loc_2d ON app.users (email ASC)"
        );
    }

    #[test]
    fn test_mongo_create_index_risk_sql_never_below_l1() {
        let keys = vec![
            ("email".to_string(), "ASC".to_string()),
            ("createdAt".to_string(), "DESC".to_string()),
        ];
        let single = keys[..1].to_vec();
        for key_set in [&single, &keys] {
            for unique in [false, true] {
                let sql = build_mongo_create_index_risk_sql(
                    key_set,
                    unique,
                    Some("idx_mongo"),
                    "app.users",
                );
                for dialect in [
                    None,
                    Some("mongodb".to_string()),
                    Some("postgres".to_string()),
                ] {
                    let mut input = RiskAssessInput::new(
                        ActionDomain::Sql,
                        sql.clone(),
                        EnvironmentTag::Dev,
                        "mongo-dev",
                    );
                    input.dialect = dialect.map(|hint| hint.to_string());
                    let dev = oxihelm_ai::assess_command_risk(&input);
                    assert!(
                        dev.level >= RiskLevel::L1WriteChange,
                        "伪 SQL 在 Dev 环境被降级: {sql} -> {:?}",
                        dev.level
                    );
                    let prod_input = RiskAssessInput::new(
                        ActionDomain::Sql,
                        sql.clone(),
                        EnvironmentTag::Prod,
                        "mongo-prod",
                    );
                    let prod = oxihelm_ai::assess_command_risk(&prod_input);
                    assert_eq!(
                        prod.level,
                        RiskLevel::L2Destructive,
                        "生产环境应为 L2: {sql}"
                    );
                }
            }
        }
    }
}
