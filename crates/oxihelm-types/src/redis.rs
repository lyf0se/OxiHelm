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
    ///
    /// 以十进制字符串序列化：Redis SCAN 游标是 64 位无符号整数，超过 JS `Number.MAX_SAFE_INTEGER`
    /// 的游标若按 JSON number 传输会在前端解析时丢精度，导致翻页错位/循环；反序列化同时兼容字符串与数字。
    #[serde(with = "redis_scan_cursor")]
    pub next_cursor: u64,
}

/// 将 64 位 SCAN 游标序列化为十进制字符串（反序列化兼容字符串与整数）。
mod redis_scan_cursor {
    use serde::de::{self, Visitor};
    use serde::{Deserializer, Serializer};
    use std::fmt;

    pub fn serialize<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&format!("{value}"))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        struct CursorVisitor;

        impl Visitor<'_> for CursorVisitor {
            type Value = u64;

            fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
                formatter.write_str("Redis 扫描游标（十进制字符串或整数）")
            }

            fn visit_str<E: de::Error>(self, value: &str) -> Result<u64, E> {
                value.trim().parse::<u64>().map_err(E::custom)
            }

            fn visit_u64<E: de::Error>(self, value: u64) -> Result<u64, E> {
                Ok(value)
            }

            fn visit_i64<E: de::Error>(self, value: i64) -> Result<u64, E> {
                u64::try_from(value).map_err(|_| E::custom("Redis 扫描游标不能为负数"))
            }
        }

        deserializer.deserialize_any(CursorVisitor)
    }
}

/// Redis 跨库 / 跨实例键迁移输入（`DUMP` + `RESTORE` 原样保真，含类型与剩余 TTL）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisTransferInput {
    /// 源连接 ID。
    pub source_connection_id: String,
    /// 源逻辑库索引（可选）。
    #[serde(default)]
    pub source_db: Option<i64>,
    /// 匹配模式（默认 `*`）。
    #[serde(default)]
    pub pattern: String,
    /// 目标连接 ID（可与源相同，但逻辑库必须不同）。
    pub target_connection_id: String,
    /// 目标逻辑库索引（可选）。
    #[serde(default)]
    pub target_db: Option<i64>,
    /// 目标键已存在时是否覆盖（`RESTORE ... REPLACE`）。
    #[serde(default)]
    pub replace: bool,
    /// 迁移成功后是否删除源键（跨库移动）。
    #[serde(default)]
    pub delete_source: bool,
    /// 用户是否已完成 L2 弹窗确认。
    #[serde(default)]
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// Redis 键备份到本地文件输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisBackupInput {
    /// 源连接 ID。
    pub connection_id: String,
    /// 逻辑库索引（可选）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 匹配模式（默认 `*`）。
    #[serde(default)]
    pub pattern: String,
    /// 备份输出文件路径（原子写入：先写 `.part` 再重命名）。
    pub output_path: String,
}

/// Redis 从本地备份文件还原输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisRestoreInput {
    /// 目标连接 ID。
    pub connection_id: String,
    /// 目标逻辑库索引（可选）。
    #[serde(default)]
    pub db: Option<i64>,
    /// 备份文件路径。
    pub file_path: String,
    /// 目标键已存在时是否覆盖（`RESTORE ... REPLACE`）。
    #[serde(default)]
    pub replace: bool,
    /// 用户是否已完成 L2 弹窗确认。
    #[serde(default)]
    pub confirmed: bool,
    /// L2 高危场景确认口令。
    #[serde(default)]
    pub confirm_phrase: Option<String>,
}

/// Redis 备份 / 还原 / 跨库迁移统一结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisDataIoResult {
    /// 已处理的键数量（备份=已写入文件；还原/迁移=成功 RESTORE）。
    pub processed_keys: u64,
    /// 跳过数量（目标已存在未开启覆盖、备份中已过期等）。
    pub skipped_keys: u64,
    pub elapsed_ms: u64,
    /// 备份输出文件路径（仅备份返回）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_page_cursor_serializes_as_string_without_precision_loss() {
        let page = RedisScanPage {
            entries: Vec::new(),
            next_cursor: u64::MAX,
        };
        let json = serde_json::to_value(&page).unwrap();
        assert_eq!(
            json["nextCursor"],
            serde_json::json!("18446744073709551615")
        );

        // 字符串与数字两种输入都能反序列化（兼容旧载荷与手写测试夹具）
        let back: RedisScanPage = serde_json::from_value(json).unwrap();
        assert_eq!(back.next_cursor, u64::MAX);
        let from_string: RedisScanPage =
            serde_json::from_value(serde_json::json!({"entries": [], "nextCursor": "42"})).unwrap();
        assert_eq!(from_string.next_cursor, 42);
        let from_number: RedisScanPage =
            serde_json::from_value(serde_json::json!({"entries": [], "nextCursor": 7})).unwrap();
        assert_eq!(from_number.next_cursor, 7);
    }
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
