//! 数据库分析与建模领域服务（三端同源：桌面端 / `oxh` CLI / `oxihelm-mcp`）。
//!
//! 当前提供基于 `sqlparser` AST 的字段血缘分析（[`OxiHelmCore::db_field_lineage`]）：
//! - `foreignKey`：外键约束元数据（确定关系）；
//! - `viewAst`：视图定义 AST 解析得到的列映射；
//! - `historyHint`：本地查询历史 `a.col = b.col` 等值谓词推测；
//! - `sameName`：不同表同名且类型兼容列（最低置信度）。
//!
//! 该模块不依赖任何 UI 或 Tauri 类型，桌面端经 IPC、MCP 经 `oxihelm_field_lineage`、CLI 可直接复用。

use futures_util::stream::{self, StreamExt};
use oxihelm_types::{
    ConnectionKind, ConnectionSummary, DbDatabaseDocsInput, DbDatabaseDocsResult,
    DbDocsLoadFailure, DbFieldLineageInput, DbFieldLineageNode, DbFieldLineageResult, DbTableNode,
    DbTableStructure, OxiError, OxiResult,
};

use crate::OxiHelmCore;

/// 单次血缘分析最多记录的警告条数。
const MAX_WARNINGS: usize = 20;
/// 批量读取表结构的并发度。
const STRUCTURE_CONCURRENCY: usize = 8;

/// 解析有效数据库名：显式入参 > 连接默认库 > SQLite 固定 `main`。
pub(crate) fn resolve_analysis_database(
    kind: ConnectionKind,
    requested: Option<&str>,
    conn_default: Option<&str>,
) -> OxiResult<String> {
    if let Some(db) = requested.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(db.to_string());
    }
    if let Some(db) = conn_default.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(db.to_string());
    }
    if kind == ConnectionKind::Sqlite {
        return Ok("main".to_string());
    }
    Err(OxiError::Validation(
        "请指定目标数据库名（连接未配置默认库）".into(),
    ))
}

/// 单表结构并发读取结果（保留对象树原始下标用于排序）。
type StructureFetchItem = (
    usize,
    Result<(DbTableNode, DbTableStructure), DbDocsLoadFailure>,
);

/// 并发读取指定库全部表/视图结构（失败项跳过并记录警告）。
pub(crate) async fn load_database_structures(
    conn: &ConnectionSummary,
    secret: Option<&str>,
    database: &str,
    tables: Vec<DbTableNode>,
) -> (Vec<(DbTableNode, DbTableStructure)>, Vec<DbDocsLoadFailure>) {
    let fetched: Vec<StructureFetchItem> = stream::iter(tables.into_iter().enumerate())
        .map(|(idx, table)| async move {
            match oxihelm_db::fetch_table_structure(conn, secret, Some(database), &table.name).await
            {
                Ok(structure) => (idx, Ok((table, structure))),
                Err(err) => (
                    idx,
                    Err(DbDocsLoadFailure {
                        name: table.name,
                        error: err.to_string(),
                    }),
                ),
            }
        })
        .buffer_unordered(STRUCTURE_CONCURRENCY)
        .collect()
        .await;
    let mut fetched = fetched;
    fetched.sort_by_key(|(idx, _)| *idx);
    let mut ok = Vec::new();
    let mut failures = Vec::new();
    for (_, item) in fetched {
        match item {
            Ok(pair) => ok.push(pair),
            Err(failure) => failures.push(failure),
        }
    }
    (ok, failures)
}

impl OxiHelmCore {
    /// 读取指定数据库的表/视图结构（并发）与例程/触发器/序列/事件对象元数据（数据库文档数据源，三端同源）。
    pub async fn db_database_docs(
        &self,
        input: DbDatabaseDocsInput,
    ) -> OxiResult<DbDatabaseDocsResult> {
        let (conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        let database = resolve_analysis_database(
            conn.kind,
            input.database.as_deref(),
            conn.database.as_deref(),
        )?;
        let node = oxihelm_db::list_database_objects(&conn, secret.as_deref(), &database).await?;
        let views: Vec<String> = node
            .tables
            .iter()
            .filter(|t| t.table_type.to_uppercase().contains("VIEW"))
            .map(|t| t.name.clone())
            .collect();
        let (pairs, failed) =
            load_database_structures(&conn, secret.as_deref(), &database, node.tables).await;
        let tables: Vec<DbTableStructure> = pairs.into_iter().map(|(_, s)| s).collect();
        Ok(DbDatabaseDocsResult {
            database,
            tables,
            objects: if input.include_objects {
                node.objects
            } else {
                Vec::new()
            },
            views,
            failed,
        })
    }

    /// 分析指定数据库的字段血缘与表依赖影响（外键 + 视图 AST + 查询历史 + 同名推测）。
    pub async fn db_field_lineage(
        &self,
        input: DbFieldLineageInput,
    ) -> OxiResult<DbFieldLineageResult> {
        let (conn, secret) = self.load_db_conn_with_secret(&input.connection_id).await?;
        let database = resolve_analysis_database(
            conn.kind,
            input.database.as_deref(),
            conn.database.as_deref(),
        )?;
        let node = oxihelm_db::list_database_objects(&conn, secret.as_deref(), &database).await?;
        let (pairs, failures) =
            load_database_structures(&conn, secret.as_deref(), &database, node.tables).await;
        let warnings: Vec<String> = failures
            .into_iter()
            .take(MAX_WARNINGS)
            .map(|f| format!("结构读取失败 {}：{}", f.name, f.error))
            .collect();

        let mut nodes: Vec<DbFieldLineageNode> = Vec::new();
        let mut structures: Vec<Option<DbTableStructure>> = Vec::new();
        for (table, structure) in pairs {
            let is_view = table.table_type.to_uppercase().contains("VIEW");
            nodes.push(DbFieldLineageNode {
                table: table.name.clone(),
                database: database.clone(),
                kind: if is_view {
                    "view".to_string()
                } else {
                    "table".to_string()
                },
                columns: structure.columns.clone(),
            });
            structures.push(Some(structure));
        }
        let lineage = crate::db_lineage::build_lineage_graph(
            conn.kind,
            nodes,
            structures,
            &input.history_sql,
            warnings,
        );
        Ok(lineage)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_database_prefers_explicit_then_connection_then_sqlite_main() {
        assert_eq!(
            resolve_analysis_database(ConnectionKind::Postgres, Some(" shop "), Some("app"))
                .unwrap(),
            "shop"
        );
        assert_eq!(
            resolve_analysis_database(ConnectionKind::Postgres, None, Some("app")).unwrap(),
            "app"
        );
        assert_eq!(
            resolve_analysis_database(ConnectionKind::Sqlite, None, None).unwrap(),
            "main"
        );
        assert!(resolve_analysis_database(ConnectionKind::Mysql, None, None).is_err());
    }
}
