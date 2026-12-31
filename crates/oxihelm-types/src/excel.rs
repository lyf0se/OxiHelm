//! Excel 导出输入输出类型。

use serde::{Deserialize, Serialize};

/// 导出查询结果到本地 `.xlsx` 文件的输入参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbExportExcelInput {
    pub connection_id: String,
    pub database: Option<String>,
    /// 自定义 SQL（与 `table` 二选一，优先级高）。
    pub sql: Option<String>,
    /// 直接导出整张表（自动拼接安全 `SELECT *`）。
    pub table: Option<String>,
    pub file_path: String,
    pub max_rows: Option<u64>,
}

/// 导出结果摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbExportExcelResult {
    pub file_path: String,
    pub row_count: u64,
    /// 达到 max_rows 上限时是否存在未导出的后续行（截断标记）。
    pub truncated: bool,
    pub elapsed_ms: u64,
    pub message: String,
}
