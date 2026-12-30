use serde::{Deserialize, Serialize};

// ===========================================================================
// 数据库（SQLite / MySQL）共享模型
// ===========================================================================

/// 数据库或缓存连通性测试结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTestResult {
    /// 是否连通成功。
    pub ok: bool,
    /// 服务端版本号（如 `3.46.0` / `8.0.41` / `7.2.4`）。
    pub server_version: String,
    /// 探测耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 结果提示信息。
    pub message: String,
}

/// 数据库对象树中的表或视图节点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableNode {
    /// 表或视图名称。
    pub name: String,
    /// 类型标识（如 `TABLE`、`VIEW`）。
    pub table_type: String,
    /// 估算行数（不支持时为 None）。
    pub row_estimate: Option<u64>,
    /// 表注释（可选）。
    pub comment: Option<String>,
}

/// 数据库对象树中的库节点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDatabaseNode {
    /// 库名（SQLite 固定为 `main`）。
    pub name: String,
    /// 该库下的表和视图列表。
    pub tables: Vec<DbTableNode>,
}

/// 完整数据库 Schema 对象树。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSchemaTree {
    /// 可见数据库列表。
    pub databases: Vec<DbDatabaseNode>,
}

/// 数据库表的单个字段元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbColumnMeta {
    /// 字段名称。
    pub name: String,
    /// 数据库原生字段类型（如 `varchar(200)`、`int`、`bigint`）。
    pub data_type: String,
    /// 是否允许为 NULL。
    pub nullable: bool,
    /// 是否为主键列。
    pub is_primary_key: bool,
    /// 默认值表达式（可选）。
    pub default_value: Option<String>,
    /// 附加属性（如 `auto_increment`）。
    pub extra: Option<String>,
    /// 字段注释（可选）。
    pub comment: Option<String>,
}

/// 数据库表的索引元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbIndexMeta {
    /// 索引名称。
    pub name: String,
    /// 索引包含的有序列名列表。
    pub columns: Vec<String>,
    /// 是否唯一索引。
    pub is_unique: bool,
    /// 是否为主键索引。
    pub is_primary: bool,
    /// 索引类型（如 `BTREE`、`HASH`、`GIN` 等，可选）。
    pub index_type: Option<String>,
}

/// 数据库表的外键约束元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbForeignKeyMeta {
    /// 外键约束名称。
    pub name: String,
    /// 本表外键列名列表。
    pub columns: Vec<String>,
    /// 引用的目标表名。
    pub referenced_table: String,
    /// 引用的目标列名列表。
    pub referenced_columns: Vec<String>,
    /// 更新级联规则（如 `CASCADE`、`RESTRICT`、`SET NULL`）。
    pub on_update: Option<String>,
    /// 删除级联规则（如 `CASCADE`、`RESTRICT`、`SET NULL`）。
    pub on_delete: Option<String>,
}

/// 数据库表结构与建表 DDL 详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbTableStructure {
    /// 所属数据库名（SQLite 固定为 `main`）。
    pub database: String,
    /// 表或视图名称。
    pub table: String,
    /// 字段元数据列表。
    pub columns: Vec<DbColumnMeta>,
    /// 索引元数据列表（按需填充，向后兼容默认空）。
    #[serde(default)]
    pub indexes: Vec<DbIndexMeta>,
    /// 外键约束元数据列表（按需填充，向后兼容默认空）。
    #[serde(default)]
    pub foreign_keys: Vec<DbForeignKeyMeta>,
    /// 建表或建视图 DDL 文本（可选）。
    pub ddl: Option<String>,
}

/// 执行 SQL 查询输入参数（带服务端强制风控确认字段）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbQueryInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，覆盖连接默认库）。
    pub database: Option<String>,
    /// 待执行 SQL 语句。
    pub sql: String,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// SQL 查询或变更执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbQueryResult {
    /// 结果集列名列表（写操作无结果集时为空）。
    pub columns: Vec<String>,
    /// 结果集行数据（二维 JSON 值数组，精确保留 NULL、数字与布尔）。
    pub rows: Vec<Vec<serde_json::Value>>,
    /// 写操作影响行数。
    pub affected_rows: u64,
    /// 执行耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 是否超过单次 500 行预览上限被截断。
    pub truncated: bool,
    /// 附加说明信息。
    pub message: String,
}

/// 跨引擎单事务原子批量执行 SQL 输入参数（用于表查看器行内批量新增/修改/删除）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBatchTxInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，覆盖连接默认库）。
    pub database: Option<String>,
    /// 顺序在同一事务内执行的 SQL 语句列表。
    pub statements: Vec<String>,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 单事务原子批量执行 SQL 结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBatchTxResult {
    /// 成功执行的语句条数。
    pub executed_count: usize,
    /// 累计影响行数。
    pub total_affected_rows: u64,
    /// 事务总耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 中文执行结果摘要。
    pub message: String,
}

/// 单表或整库流式 SQL 转储导出输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDumpSqlInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，覆盖默认库）。
    pub database: Option<String>,
    /// 待导出表名列表（为空时自动导出当前库全部基础表）。
    #[serde(default)]
    pub tables: Vec<String>,
    /// 本地导出目标 `.sql` 文件路径。
    pub output_path: String,
    /// 是否导出建表 DDL 结构。
    pub include_schema: bool,
    /// 是否导出表行数据（200 行合并 `INSERT`）。
    pub include_data: bool,
    /// 是否在建表前写入 `DROP TABLE IF EXISTS`。
    pub drop_if_exists: bool,
}

/// SQL 转储导出结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDumpSqlResult {
    pub output_path: String,
    pub tables_exported: usize,
    pub rows_exported: u64,
    pub bytes_written: u64,
    pub elapsed_ms: u64,
    pub message: String,
}

/// 流式 SQL 脚本导入输入参数（强制经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbImportSqlInput {
    pub connection_id: String,
    pub database: Option<String>,
    pub file_path: String,
    /// 某条语句失败时是否跳过继续执行后续语句。
    #[serde(default)]
    pub continue_on_error: bool,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

/// 流式 SQL 导入结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbImportSqlResult {
    pub executed_count: usize,
    pub failed_count: usize,
    pub total_affected_rows: u64,
    pub elapsed_ms: u64,
    pub errors: Vec<String>,
    pub message: String,
}

/// SQL 导入 / 转储实时进度事件载荷。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSqlIoProgress {
    pub task_id: String,
    /// `"dump"` 或 `"import"`。
    pub phase: String,
    pub current: u64,
    pub total: u64,
    pub current_item: String,
    pub message: String,
}
