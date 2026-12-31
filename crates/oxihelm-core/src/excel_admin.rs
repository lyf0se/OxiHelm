//! Excel 导出核心编排（独立模块，避免根 lib.rs 膨胀）。
//!
//! 导出走 `oxihelm_db::query_export::execute_query_export` 独立通道，不复用带 2000 行预览截断的
//! `db_execute_query`；SQL 仍经服务端 `enforce_risk_guard`（含驱动方言）强制校验。

use std::time::Instant;

use oxihelm_types::{
    ActionDomain, ConnectionKind, DbExportExcelInput, DbExportExcelResult, OxiError, OxiResult,
};

use crate::OxiHelmCore;

const DEFAULT_EXPORT_ROWS: usize = 1_048_000;

/// 解析并安全重建导出表名（保真 `[dbo].[users]` 方括号与 `"db"."t"` 引号写法，拦截注入载荷）。
pub(crate) fn sanitize_export_table(kind: ConnectionKind, raw: &str) -> OxiResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("非法表名".into()));
    }
    let mut segments: Vec<String> = Vec::new();
    let chars: Vec<char> = trimmed.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if c == '[' {
            // SQL Server 方括号标识符：允许内部空格与中文，禁止 `]` 注入
            let mut seg = String::from("[");
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                let ch = chars[i];
                if ch == ']' {
                    seg.push(']');
                    i += 1;
                    closed = true;
                    break;
                }
                if ch == ';' || ch == '\'' || ch == '"' || ch == '`' {
                    return Err(OxiError::Validation("非法表名".into()));
                }
                seg.push(ch);
                i += 1;
            }
            if !closed || seg.len() <= 2 {
                return Err(OxiError::Validation("非法表名".into()));
            }
            segments.push(seg);
        } else if c == '"' || c == '`' {
            if c == '"' && matches!(kind, ConnectionKind::Mysql | ConnectionKind::Mariadb) {
                return Err(OxiError::Validation("非法表名".into()));
            }
            let quote = c;
            let mut seg = String::from(quote);
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                let ch = chars[i];
                if ch == quote {
                    // 连续两个引号表示转义
                    if i + 1 < chars.len() && chars[i + 1] == quote {
                        seg.push(quote);
                        seg.push(quote);
                        i += 2;
                        continue;
                    }
                    seg.push(quote);
                    i += 1;
                    closed = true;
                    break;
                }
                if ch == ';' || ch == '\'' {
                    return Err(OxiError::Validation("非法表名".into()));
                }
                seg.push(ch);
                i += 1;
            }
            if !closed || seg.len() <= 2 {
                return Err(OxiError::Validation("非法表名".into()));
            }
            segments.push(seg);
        } else {
            let mut seg = String::new();
            while i < chars.len() {
                let ch = chars[i];
                if ch == '.' {
                    break;
                }
                if ch.is_alphanumeric() || matches!(ch, '_' | '$' | '#') {
                    seg.push(ch);
                    i += 1;
                } else {
                    return Err(OxiError::Validation("非法表名".into()));
                }
            }
            if seg.is_empty() {
                return Err(OxiError::Validation("非法表名".into()));
            }
            segments.push(seg);
        }
        // 段之间只允许以 `.` 分隔
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i < chars.len() {
            if chars[i] == '.' {
                i += 1;
                while i < chars.len() && chars[i].is_whitespace() {
                    i += 1;
                }
                if i >= chars.len() {
                    return Err(OxiError::Validation("非法表名".into()));
                }
            } else {
                return Err(OxiError::Validation("非法表名".into()));
            }
        }
    }
    if segments.is_empty() {
        return Err(OxiError::Validation("非法表名".into()));
    }
    Ok(segments.join("."))
}

impl OxiHelmCore {
    /// 导出查询结果或整表到本地 `.xlsx` 文件（SQL 仍走服务端风险守卫，全量行不走预览截断）。
    pub async fn db_export_excel(
        &self,
        input: DbExportExcelInput,
    ) -> OxiResult<DbExportExcelResult> {
        let path = input.file_path.trim();
        if path.is_empty() {
            return Err(OxiError::Validation("导出文件路径不能为空".into()));
        }
        let (raw_conn, secret) = self.load_conn_with_secret(&input.connection_id)?;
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
            let clean = sanitize_export_table(raw_conn.kind, tbl)?;
            format!("SELECT * FROM {clean}")
        } else {
            return Err(OxiError::Validation("必须提供导出 SQL 或表名".into()));
        };
        let start = Instant::now();
        self.enforce_risk_guard(
            ActionDomain::Sql,
            &sql,
            raw_conn.env,
            &raw_conn.name,
            Some(&raw_conn.id),
            false,
            None,
        )?;
        let conn = self.resolve_tunneled_db_conn(raw_conn).await?;
        let max_rows = input
            .max_rows
            .map(|n| n as usize)
            .unwrap_or(DEFAULT_EXPORT_ROWS)
            .clamp(1, DEFAULT_EXPORT_ROWS);
        let out_path = std::path::PathBuf::from(path);
        let has_xlsx_ext = out_path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("xlsx"));
        let final_path = if has_xlsx_ext {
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
        let mut sink = oxihelm_db::excel_io::XlsxExportSink::new(&sheet);
        let summary = oxihelm_db::query_export::stream_query_export(
            &conn,
            secret.as_deref(),
            input.database.as_deref(),
            &sql,
            max_rows,
            &mut sink,
        )
        .await?;
        let fp = format!("{}", final_path.display());
        tokio::task::spawn_blocking(move || sink.save(&final_path))
            .await
            .map_err(|e| OxiError::Execution(format!("导出任务异常: {e}")))??;
        let elapsed_ms = start.elapsed().as_millis() as u64;
        let message = if summary.truncated {
            format!(
                "已导出 {} 行到 Excel（达到上限 {max_rows} 行，后续行已截断；{elapsed_ms} ms）",
                summary.row_count
            )
        } else {
            format!("已导出 {} 行到 Excel（{elapsed_ms} ms）", summary.row_count)
        };
        Ok(DbExportExcelResult {
            file_path: fp,
            row_count: summary.row_count,
            truncated: summary.truncated,
            elapsed_ms,
            message,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_export_table_keeps_brackets_and_rejects_injection() {
        assert_eq!(
            sanitize_export_table(ConnectionKind::Sqlserver, "[dbo].[Order Items]").unwrap(),
            "[dbo].[Order Items]"
        );
        assert_eq!(
            sanitize_export_table(ConnectionKind::Postgres, "\"public\".\"orders\"").unwrap(),
            "\"public\".\"orders\""
        );
        assert_eq!(
            sanitize_export_table(ConnectionKind::Mysql, "`shop`.`orders`").unwrap(),
            "`shop`.`orders`"
        );
        assert_eq!(
            sanitize_export_table(ConnectionKind::Sqlite, "orders").unwrap(),
            "orders"
        );
        for bad in [
            "users'; DROP TABLE users--",
            "[dbo].[users]; DROP TABLE x",
            "users;",
            "a..b",
            "`orders`; DELETE FROM orders",
            "",
        ] {
            assert!(
                sanitize_export_table(ConnectionKind::Sqlserver, bad).is_err(),
                "恶意表名应被拦截: {bad}"
            );
        }
    }
}
