use std::collections::HashMap;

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

/// 数据库对象树中的例程/触发器/序列/事件节点（只读浏览）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbObjectNode {
    pub name: String,
    /// `FUNCTION` | `PROCEDURE` | `TRIGGER` | `SEQUENCE` | `EVENT`
    pub object_type: String,
    #[serde(default)]
    pub definition: Option<String>,
    #[serde(default)]
    pub comment: Option<String>,
    /// 触发器所属表名（仅触发器节点填充，便于在表结构中关联展示）。
    #[serde(default)]
    pub parent_table: Option<String>,
}

/// 数据库对象树中的库节点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDatabaseNode {
    /// 库名（SQLite 固定为 `main`）。
    pub name: String,
    /// 该库下的表和视图列表。
    pub tables: Vec<DbTableNode>,
    /// 该库下的例程/触发器/序列/事件列表（按需填充，向后兼容默认空）。
    #[serde(default)]
    pub objects: Vec<DbObjectNode>,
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
/// 全库表/视图列目录批量结果（供 SQL 编辑器补全 Schema 懒加载）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbBulkColumnsResult {
    /// 目标数据库名。
    pub database: String,
    /// 表名到字段元数据列表的映射（结构读取失败的表自动跳过）。
    #[serde(default)]
    pub columns_by_table: HashMap<String, Vec<DbColumnMeta>>,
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
    /// `"dump"`、`"import"` 或 `"data_import"`。
    pub phase: String,
    pub current: u64,
    pub total: u64,
    pub current_item: String,
    pub message: String,
}

// ===========================================================================
// CSV / JSON 向导式数据导入模型（M2.3）
// ===========================================================================

/// 待导入数据文件格式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DbDataFileFormat {
    Csv,
    Json,
    Ndjson,
    Xlsx,
    Xls,
    Ods,
}

/// 批量导入主键或唯一键冲突时的处理策略。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DbDataImportConflictMode {
    /// 正常执行 `INSERT`，遇冲突按报错处理。
    #[default]
    Abort,
    /// 忽略冲突行（`INSERT IGNORE` / `INSERT OR IGNORE` / `ON CONFLICT DO NOTHING`）。
    Skip,
    /// 覆盖冲突行（`REPLACE INTO` / `INSERT OR REPLACE` / `ON CONFLICT (pk) DO UPDATE`）。
    Replace,
}

/// 预览本地 CSV / JSON 文件前 N 行与推断列类型的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDataPreviewInput {
    pub file_path: String,
    /// 可选显式格式；为空时按文件扩展名与首字节自动识别。
    #[serde(default)]
    pub format: Option<DbDataFileFormat>,
    /// CSV 分隔符（单字符或 `\\t`）；为空时自动探测 `,` / `\t` / `;` / `|`。
    #[serde(default)]
    pub delimiter: Option<String>,
    /// CSV 首行是否为列名表头；为空时默认 `true`。
    #[serde(default)]
    pub has_header: Option<bool>,
    /// 最大预览行数（默认 20，最大 100）。
    #[serde(default)]
    pub max_rows: Option<usize>,
}

/// 预览阶段推断出的源列信息。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDataPreviewColumn {
    pub name: String,
    /// 推断类型：`integer` / `float` / `boolean` / `json` / `text` / `null`。
    pub inferred_type: String,
    /// 最多 3 条非空样例字符串。
    #[serde(default)]
    pub sample_values: Vec<String>,
}

/// 本地 CSV / JSON 文件预览结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbDataPreviewResult {
    pub file_path: String,
    pub format: DbDataFileFormat,
    pub delimiter: String,
    pub has_header: bool,
    pub file_size_bytes: u64,
    pub encoding: String,
    pub columns: Vec<DbDataPreviewColumn>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub estimated_total_rows: Option<u64>,
}

/// 源列到目标表列的单列映射规则。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbColumnMapping {
    pub source_column: String,
    pub target_column: String,
    /// 是否将源文件中的空字符串 `""` 转换为 SQL `NULL`（默认 `true`）。
    #[serde(default = "default_empty_as_null")]
    pub empty_as_null: bool,
}

fn default_empty_as_null() -> bool {
    true
}

/// 向导式 CSV / JSON 数据导入目标表输入参数（强制经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbImportDataInput {
    pub connection_id: String,
    pub database: Option<String>,
    pub table: String,
    pub file_path: String,
    #[serde(default)]
    pub format: Option<DbDataFileFormat>,
    #[serde(default)]
    pub delimiter: Option<String>,
    #[serde(default)]
    pub has_header: Option<bool>,
    pub mappings: Vec<DbColumnMapping>,
    /// 单事务批次行数（默认 200，钳制在 1..=500）。
    #[serde(default)]
    pub batch_size: Option<usize>,
    #[serde(default)]
    pub conflict_mode: DbDataImportConflictMode,
    /// 遇单行或单批错误时是否降级逐行跳过并记录失败行报告。
    #[serde(default)]
    pub continue_on_error: bool,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

/// CSV / JSON 数据导入执行结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbImportDataResult {
    pub imported_rows: u64,
    pub skipped_rows: u64,
    pub failed_rows: u64,
    pub batches_executed: usize,
    pub elapsed_ms: u64,
    pub errors: Vec<String>,
    pub message: String,
}

// ===========================================================================
// 查询性能诊断：EXPLAIN 执行计划与活跃会话监控（M2.4）
// ===========================================================================

/// 执行计划（EXPLAIN）分析输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbExplainInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名（可选，覆盖连接默认库）。
    pub database: Option<String>,
    /// 待分析的只读查询 SQL（系统会自动包装为各引擎对应的 EXPLAIN 语句）。
    pub sql: String,
}

/// 跨引擎统一的执行计划树节点（MySQL / PostgreSQL / SQLite）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbExplainNode {
    /// 节点唯一标识（前端渲染与折叠键）。
    pub id: String,
    /// 节点展示标题（如 `全表扫描 users` / `Index Scan on orders`）。
    pub title: String,
    /// 核心操作类型（如 `ALL`、`ref`、`Seq Scan`、`Index Scan`、`SCAN`、`SEARCH`）。
    pub operation: String,
    /// 涉及表名（可选）。
    pub table_name: Option<String>,
    /// 访问方式 / 扫描类型（可选）。
    pub access_type: Option<String>,
    /// 命中的索引名称（可选）。
    pub index_name: Option<String>,
    /// 候选索引列表（MySQL 等支持时填充）。
    #[serde(default)]
    pub possible_keys: Vec<String>,
    /// 估算扫描行数。
    pub estimated_rows: Option<u64>,
    /// 估算执行代价。
    pub estimated_cost: Option<f64>,
    /// 过滤比例百分比（MySQL `filtered`）。
    pub filtered_pct: Option<f64>,
    /// 过滤 / 索引条件表达式。
    pub filter_condition: Option<String>,
    /// 附加执行标记（如 `Using filesort`、`Using temporary`、`Using index`）。
    #[serde(default)]
    pub extra: Vec<String>,
    /// 是否触发全表扫描（高风险标红）。
    pub is_full_table_scan: bool,
    /// 是否估算行数过高（高风险标红）。
    pub is_high_rows: bool,
    /// 本节点触发的性能诊断告警。
    #[serde(default)]
    pub warnings: Vec<String>,
    /// 子计划节点列表。
    #[serde(default)]
    pub children: Vec<DbExplainNode>,
}

/// 执行计划（EXPLAIN）分析结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbExplainResult {
    /// 数据库引擎标识（`mysql` / `postgres` / `sqlite`）。
    pub engine: String,
    /// 实际发送到数据库执行的 EXPLAIN 语句。
    pub executed_sql: String,
    /// 分析耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 顶层总估算代价（支持时填充）。
    pub total_cost: Option<f64>,
    /// 计划树中最大估算扫描行数。
    pub estimated_rows: Option<u64>,
    /// 是否存在任意全表扫描节点。
    pub has_full_table_scan: bool,
    /// 是否存在任意高估行数节点。
    pub has_high_rows: bool,
    /// 汇总后的性能风险告警列表。
    #[serde(default)]
    pub warnings: Vec<String>,
    /// 计划中涉及的去重表名列表（便于前端联动读取索引结构交由 AI 优化）。
    #[serde(default)]
    pub involved_tables: Vec<String>,
    /// 顶层执行计划节点列表。
    #[serde(default)]
    pub nodes: Vec<DbExplainNode>,
    /// 原始 EXPLAIN JSON 或文本输出。
    pub raw_plan: String,
}

/// 活跃数据库会话条目（MySQL `SHOW FULL PROCESSLIST` / PG `pg_stat_activity`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbActiveSession {
    /// 服务端会话 / 进程 ID（MySQL Thread ID / PG PID）。
    pub session_id: String,
    /// 登录用户名。
    pub user: String,
    /// 客户端来源主机与端口。
    pub host: String,
    /// 当前所在数据库名（可选）。
    pub database: Option<String>,
    /// 命令或后台类型（如 `Query` / `Sleep` / `client backend`）。
    pub command: String,
    /// 当前状态或等待事件描述。
    pub state: String,
    /// 已持续运行时长（秒）。
    pub duration_secs: u64,
    /// 当前正在执行或最近执行的 SQL 文本（可选）。
    pub query: Option<String>,
    /// 是否为当前监控查询自身对应的会话。
    pub is_current: bool,
    /// 是否为慢查询会话（活跃执行且耗时达到慢查询阈值）。
    pub is_slow: bool,
}

/// 活跃会话列表查询结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSessionListResult {
    /// 数据库引擎标识（`mysql` / `postgres`）。
    pub engine: String,
    /// 会话列表。
    #[serde(default)]
    pub sessions: Vec<DbActiveSession>,
    /// 查询耗时（毫秒）。
    pub elapsed_ms: u64,
    /// 结果摘要。
    pub message: String,
}

/// 终止活跃查询或断开数据库会话的输入参数（强制经服务端 L1/L2 风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbKillSessionInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 待终止的会话 ID（纯正整数字符串）。
    pub session_id: String,
    /// `true` 表示仅中止当前查询（`KILL QUERY` / `pg_cancel_backend`）；`false` 表示断开整个连接会话（`KILL` / `pg_terminate_backend`）。
    #[serde(default)]
    pub query_only: bool,
    /// 用户是否已完成 L1/L2 风控确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
}

/// 终止活跃查询或会话的执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbKillSessionResult {
    pub session_id: String,
    pub query_only: bool,
    pub executed_sql: String,
    pub elapsed_ms: u64,
    pub message: String,
}

// ===========================================================================
// MongoDB 原生文档查询与风控 CRUD 模型（M3.1）
// ===========================================================================

/// MongoDB 集合文档分页查询输入参数（只读 L0）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoQueryInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标数据库名。
    pub database: String,
    /// 目标集合名。
    pub collection: String,
    /// Filter JSON 字符串（为空时等效 `{}`）。
    #[serde(default)]
    pub filter_json: Option<String>,
    /// Sort JSON 字符串（如 `{"_id": -1}`，可选）。
    #[serde(default)]
    pub sort_json: Option<String>,
    /// Projection JSON 字符串（可选）。
    #[serde(default)]
    pub projection_json: Option<String>,
    /// 页码（从 1 开始，默认 1）。
    #[serde(default)]
    pub page: Option<u64>,
    /// 每页条数（默认 25，最大 200）。
    #[serde(default)]
    pub page_size: Option<u64>,
}

/// MongoDB 集合文档分页查询结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoQueryResult {
    pub database: String,
    pub collection: String,
    /// 文档 JSON 列表（保留 `_id` 字段，Extended JSON 与友好展示兼容）。
    #[serde(default)]
    pub documents: Vec<serde_json::Value>,
    /// 从当前页文档自动推断的顶层字段列表（`_id` 置顶）。
    #[serde(default)]
    pub inferred_fields: Vec<String>,
    /// 符合筛选条件的总文档数。
    pub total_count: u64,
    pub page: u64,
    pub page_size: u64,
    pub elapsed_ms: u64,
    pub message: String,
}

/// MongoDB 新增单条文档输入参数（强制经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoInsertDocInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    /// 待插入的 JSON 对象字符串。
    pub document_json: String,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

/// MongoDB 更新单条文档输入参数（强制经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoUpdateDocInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    /// 目标文档定位 Filter JSON（例如 `{"_id": {"$oid": "..."}}` 或 `{"_id": "..."}`）。
    pub filter_json: String,
    /// 完整替换文档 JSON（自动保留原 `_id`）或含 `$set` 等操作符的更新文档 JSON。
    pub update_json: String,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

/// MongoDB 删除文档输入参数（强制经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoDeleteDocInput {
    pub connection_id: String,
    pub database: String,
    pub collection: String,
    /// 目标文档定位 Filter JSON（不可为空对象 `{}`，除非明确全清走 L2）。
    pub filter_json: String,
    pub confirmed: bool,
    pub confirm_phrase: Option<String>,
}

/// MongoDB 文档写入 / 更新 / 删除执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoMutationResult {
    pub matched_count: u64,
    pub modified_count: u64,
    pub deleted_count: u64,
    pub inserted_id: Option<String>,
    pub elapsed_ms: u64,
    pub message: String,
}

// ===========================================================================
// 本地数据文件即拖即查（CSV / TSV / JSON / NDJSON / Parquet / SQLite，M3.3）
// ===========================================================================

/// 支持即拖即查的本地数据文件格式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalDataFileFormat {
    Csv,
    Tsv,
    Json,
    Ndjson,
    Parquet,
    Sqlite,
}

/// 本地数据文件推断或读取到的列定义。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDataFileColumn {
    pub name: String,
    pub sql_type: String,
}

/// 打开本地数据文件后返回的临时查询会话与首屏预览数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDataSessionInfo {
    /// 后端内存查询会话 ID（关闭标签时调用释放）。
    pub session_id: String,
    pub file_path: String,
    pub file_name: String,
    pub format: LocalDataFileFormat,
    pub file_size_bytes: u64,
    /// 当前默认主表名（CSV/JSON/Parquet 同时创建通用别名视图 `data`）。
    pub table_name: String,
    /// 可供查询的表与视图列表。
    #[serde(default)]
    pub available_tables: Vec<String>,
    #[serde(default)]
    pub columns: Vec<LocalDataFileColumn>,
    pub row_count: u64,
    /// 超大文件是否仅载入了前 N 行。
    pub truncated: bool,
    pub default_sql: String,
    pub preview: DbQueryResult,
    pub elapsed_ms: u64,
    pub message: String,
}

/// 对已打开的本地数据文件会话执行 SQL 聚合分析查询的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDataQueryInput {
    pub session_id: String,
    pub sql: String,
}
