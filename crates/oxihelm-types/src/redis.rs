use serde::{Deserialize, Serialize};

// ===========================================================================
// Redis 共享模型
// ===========================================================================

/// Redis 键空间扫描输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 匹配模式（默认 `*`）。
    pub pattern: String,
    /// 单次扫描期望返回数量（上限 200）。
    pub count: usize,
    /// 可选逻辑库索引（`0`–`15`，未指定时沿用连接默认配置）。
    #[serde(default)]
    pub db: Option<i64>,
}

/// Redis 键列表项摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyEntry {
    /// 键名。
    pub key: String,
    /// 数据类型（`string` / `hash` / `list` / `set` / `zset` / `stream` 等）。
    pub key_type: String,
    /// 剩余生存时间（秒）：`-1` 永不过期，`-2` 已过期或不存在。
    pub ttl_secs: i64,
}

/// Redis 单个键的完整详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyDetail {
    /// 键名。
    pub key: String,
    /// 数据类型。
    pub key_type: String,
    /// 剩余 TTL（秒）。
    pub ttl_secs: i64,
    /// 键的值（按类型映射为字符串、数组或对象 JSON）。
    pub value: serde_json::Value,
    /// 自动识别的值编码格式（`text` / `json` / `java_serialized` / `binary`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_format: Option<String>,
    /// 按识别格式解码后的结构化内容（如 Java 序列化对象解包或美化 JSON）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decoded_value: Option<serde_json::Value>,
    /// 原始字节的十六进制转储视图（仅 `string` 原始载荷提供，上限 4096 字节）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hex_dump: Option<String>,
}

/// 执行 Redis 原生命令输入参数（带服务端强制风控确认字段）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 待执行命令文本（如 `GET user:1`）。
    pub command: String,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景下用户手动输入的确认口令。
    pub confirm_phrase: Option<String>,
    /// 可选逻辑库索引（`0`–`15`，未指定时沿用连接默认配置）。
    #[serde(default)]
    pub db: Option<i64>,
}

/// Redis 命令执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandResult {
    /// 命令返回值（递归转换为易读 JSON）。
    pub output: serde_json::Value,
    /// 执行耗时（毫秒）。
    pub elapsed_ms: u64,
}

fn default_preserve_ttl() -> bool {
    true
}

/// Redis 图形化新增/修改键输入参数（自动经服务端风控复核，支持保留原 TTL）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisSaveKeyInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 可选逻辑库索引（`0`–`15`）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 目标键名。
    pub key: String,
    /// 键数据类型：`string` / `hash` / `list` / `set` / `zset`。
    pub key_type: String,
    /// 键载荷：string 为字符串，hash 为对象，list/set 为数组，zset 为 `{member, score}` 数组。
    pub value: serde_json::Value,
    /// 可选新 TTL（秒）：`None` 按 `preserve_ttl` 决定，`<= 0` 设为永不过期（PERSIST），`> 0` 设为 EXPIRE。
    #[serde(default)]
    pub ttl_secs: Option<i64>,
    /// 未指定新 TTL 时是否自动保留原键剩余 TTL（默认 `true`）。
    #[serde(default = "default_preserve_ttl")]
    pub preserve_ttl: bool,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    pub confirm_phrase: Option<String>,
}

/// Redis 图形化删除键输入参数（自动经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisDeleteKeyInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 可选逻辑库索引（`0`–`15`）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 待删除键名。
    pub key: String,
    /// 用户是否已完成 L1/L2 弹窗确认。
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    pub confirm_phrase: Option<String>,
}

/// Redis 游标分页扫描结果（`next_cursor == 0` 表示已遍历完毕）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanPage {
    /// 本页键列表项。
    pub entries: Vec<RedisKeyEntry>,
    /// 下一页游标；`0` 表示扫描结束。
    pub next_cursor: u64,
}

/// Redis 批量删除键输入参数（自动经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisBatchDeleteInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 可选逻辑库索引（`0`–`15`）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 待删除键名列表。
    pub keys: Vec<String>,
    /// 用户是否已完成 L1/L2 弹窗确认。
    #[serde(default)]
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// Redis 直接修改键 TTL 输入参数（自动经服务端风控复核）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisSetTtlInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 可选逻辑库索引（`0`–`15`）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 目标键名。
    pub key: String,
    /// 正数表示过期秒数；`-1` 或留空表示永久（`PERSIST`）。
    #[serde(default)]
    pub expire_secs: Option<i64>,
    /// 用户是否已完成 L1/L2 弹窗确认。
    #[serde(default)]
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}
