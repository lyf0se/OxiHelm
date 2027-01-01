//! 字段血缘分析共享模型（桌面端 / `oxh` CLI / `oxihelm-mcp` 三端同源）。
//!
//! 关系置信度严格区分四档（由高到低）：
//! 1. `foreignKey`：数据库外键约束元数据（确定关系）；
//! 2. `viewAst`：视图定义经 `sqlparser` AST 解析得到的列映射；
//! 3. `historyHint`：本地 SQL 查询历史中 `a.col = b.col` 连接/过滤谓词推测；
//! 4. `sameName`：不同表同名且类型兼容列的潜在关联。

use serde::{Deserialize, Serialize};

use crate::{DbColumnMeta, DbObjectNode, DbTableStructure};

/// 字段血缘分析输入参数。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DbFieldLineageInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，缺省取连接默认库；SQLite 固定 `main`）。
    #[serde(default)]
    pub database: Option<String>,
    /// 本地查询历史 SQL 列表（仅采纳可解析的 `SELECT` 语句，上限 200 条）。
    #[serde(default)]
    pub history_sql: Vec<String>,
}

/// 血缘图节点：一张表或视图及其字段清单。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbFieldLineageNode {
    /// 表或视图名称（与元数据原始名称一致）。
    pub table: String,
    /// 所属数据库名。
    pub database: String,
    /// 节点类型：`table` | `view`。
    pub kind: String,
    /// 字段元数据列表。
    pub columns: Vec<DbColumnMeta>,
}

/// 字段级血缘关系：`source`（引用方 / 视图列 / 谓词左列）→ `target`（被引用方列）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbFieldLineageRelation {
    /// 关系稳定唯一标识。
    pub id: String,
    pub source_table: String,
    pub source_column: String,
    pub source_data_type: String,
    pub target_table: String,
    pub target_column: String,
    pub target_data_type: String,
    /// 置信度：`foreignKey` | `viewAst` | `historyHint` | `sameName`。
    pub confidence: String,
    /// 证据来源：`foreignKeys` | `viewAst` | `historyHint` | `sameName`。
    pub evidence_source: String,
    /// 外键约束名（仅 `foreignKey` 关系存在）。
    #[serde(default)]
    pub constraint_name: Option<String>,
    #[serde(default)]
    pub on_delete: Option<String>,
    #[serde(default)]
    pub on_update: Option<String>,
    /// 面向用户的证据说明。
    pub evidence: String,
}

/// 字段血缘分析结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbFieldLineageResult {
    /// 参与分析的节点（表 + 视图）。
    pub nodes: Vec<DbFieldLineageNode>,
    /// 字段级血缘关系列表。
    pub relations: Vec<DbFieldLineageRelation>,
    /// 纳入分析的视图数量。
    #[serde(default)]
    pub view_count: usize,
    /// 成功解析的视图定义数量。
    #[serde(default)]
    pub view_ast_parsed: usize,
    /// 成功解析的历史查询数量。
    #[serde(default)]
    pub history_queries_parsed: usize,
    /// 未能解析的视图/历史 SQL 提示（不阻断分析）。
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// 数据库文档结构化数据输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDatabaseDocsInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，缺省取连接默认库；SQLite 固定 `main`）。
    #[serde(default)]
    pub database: Option<String>,
    /// 是否包含例程/触发器/序列/事件对象元数据（默认 `true`）。
    #[serde(default = "default_include_objects")]
    pub include_objects: bool,
}

fn default_include_objects() -> bool {
    true
}

impl Default for DbDatabaseDocsInput {
    fn default() -> Self {
        Self {
            connection_id: String::new(),
            database: None,
            include_objects: true,
        }
    }
}

/// 单个对象结构读取失败明细（不阻断整库文档生成，显式上报）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDocsLoadFailure {
    /// 表 / 视图名称。
    pub name: String,
    /// 失败原因。
    pub error: String,
}

/// 数据库文档结构化数据结果（表/视图结构 + 对象元数据 + 失败项）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDatabaseDocsResult {
    /// 实际分析的数据库名。
    pub database: String,
    /// 表与视图结构（含列、索引、外键与 DDL，按对象树顺序）。
    pub tables: Vec<DbTableStructure>,
    /// 例程 / 触发器 / 序列 / 事件对象元数据。
    #[serde(default)]
    pub objects: Vec<DbObjectNode>,
    /// 视图名称清单（来自对象树 `table_type` 判定，即使视图缺少 DDL 定义也能准确区分表/视图）。
    #[serde(default)]
    pub views: Vec<String>,
    /// 结构读取失败的对象明细。
    #[serde(default)]
    pub failed: Vec<DbDocsLoadFailure>,
}
