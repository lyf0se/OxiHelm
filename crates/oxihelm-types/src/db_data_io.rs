//! CSV / JSON / Excel 向导式数据导入模型（从 `db.rs` 抽取，避免主类型文件继续膨胀）。
//!
//! 迭代 C P1-5 新增可选字段（全部 `#[serde(default)]`，旧保险库/旧前端载荷保持兼容）：
//! - `DbDataPreviewInput::sheet` / `DbImportDataInput::sheet`：Excel 目标工作表名（为空取首个工作表）；
//! - `DbDataPreviewResult::sheets` / `selected_sheet`：工作簿内工作表清单与当前预览的工作表。

use serde::{Deserialize, Serialize};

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
    /// Excel 工作簿目标工作表名；为空时预览首个工作表（CSV/JSON 忽略此字段）。
    #[serde(default)]
    pub sheet: Option<String>,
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

/// 本地 CSV / JSON / Excel 文件预览结果。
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
    /// Excel 工作簿内全部工作表名称（非 Excel 格式为空数组）。
    #[serde(default)]
    pub sheets: Vec<String>,
    /// 当前预览所读取的工作表名称（非 Excel 格式为 `None`）。
    #[serde(default)]
    pub selected_sheet: Option<String>,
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
    /// Excel 工作簿目标工作表名；为空时读取首个工作表（CSV/JSON 忽略此字段）。
    #[serde(default)]
    pub sheet: Option<String>,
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
