//! Excel 导出核心编排（独立模块，避免根 lib.rs 膨胀）。

use std::time::Instant;

use oxihelm_types::{DbExportExcelInput, DbExportExcelResult, DbQueryInput};

use crate::{OxiHelmCore, OxiResult};

impl OxiHelmCore {
    /// 导出查询结果或整表到本地 `.xlsx` 文件（SQL 仍走服务端风险守卫）。
    pub async fn db_export_excel(
        &self,
        input: DbExportExcelInput,
    ) -> OxiResult<DbExportExcelResult> {
        let path = input.file_path.trim();
        if path.is_empty() {
            return Err(oxihelm_types::OxiError::Validation(
                "导出文件路径不能为空".into(),
            ));
        }
        let sql = if let Some(custom) = input
            .sql
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            custom.to_string()
        } else if let Some(tbl) = input
            .table
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let clean: String = tbl
                .chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '.' || *c == '`' || *c == '"')
                .collect();
            if clean.is_empty() {
                return Err(oxihelm_types::OxiError::Validation("非法表名".into()));
            }
            format!("SELECT * FROM {clean}")
        } else {
            return Err(oxihelm_types::OxiError::Validation(
                "必须提供导出 SQL 或表名".into(),
            ));
        };
        let start = Instant::now();
        let result = self
            .db_execute_query(DbQueryInput {
                connection_id: input.connection_id.clone(),
                database: input.database.clone(),
                sql,
                confirmed: false,
                confirm_phrase: None,
            })
            .await?;
        let exported_rows: Vec<Vec<serde_json::Value>> = result
            .rows
            .into_iter()
            .take(input.max_rows.unwrap_or(100_000).clamp(1, 1_048_000) as usize)
            .collect();
        let row_count = exported_rows.len() as u64;
        let out_path = std::path::PathBuf::from(path);
        let final_path = if out_path.extension().and_then(|s| s.to_str()) == Some("xlsx") {
            out_path
        } else {
            out_path.with_extension("xlsx")
        };
        let sheet = input
            .table
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("QueryResult")
            .to_string();
        let cols = result.columns;
        let fp = format!("{}", final_path.display());
        tokio::task::spawn_blocking(move || {
            oxihelm_db::excel_io::write_query_result_xlsx(
                &cols,
                &exported_rows,
                &final_path,
                &sheet,
            )
        })
        .await
        .map_err(|e| oxihelm_types::OxiError::Execution(format!("导出任务异常: {e}")))??;
        let elapsed_ms = start.elapsed().as_millis() as u64;
        Ok(DbExportExcelResult {
            file_path: fp,
            row_count,
            elapsed_ms,
            message: format!("已导出 {row_count} 行到 Excel（{elapsed_ms} ms）"),
        })
    }
}
