//! OxiHelm 数据库与缓存引擎统一契约（Phase 1 接入 MySQL / SQLite / Redis 驱动）。

use oxihelm_types::ConnectionKind;
use serde::{Deserialize, Serialize};

/// 单次 SQL / Redis 查询结果的结构化描述。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryExecutionResult {
    /// 列名列表。
    pub columns: Vec<String>,
    /// 行数据（JSON 值二维数组，便于精确表达 NULL、数字与字符串）。
    pub rows: Vec<Vec<serde_json::Value>>,
    /// 影响行数（DML 写入时有效）。
    pub affected_rows: u64,
    /// 执行耗时（毫秒）。
    pub elapsed_ms: u64,
}

/// Phase 1 首期支持的数据库引擎清单。
pub fn supported_engines() -> &'static [ConnectionKind] {
    &[
        ConnectionKind::Mysql,
        ConnectionKind::Sqlite,
        ConnectionKind::Redis,
    ]
}
