//! 单一方言配置文件（`ident_quote` + `dialect_profile`）。
//!
//! 全仓库所有 SQL 标识符引用与表名限定统一走本模块，禁止在驱动/导入/导出/本地查询模块内
//! 再各自维护 `quote_*_ident` 副本；方言能力画像直接派生自 [`oxihelm_types::driver_capability`]
//! 共享清单，确保桌面端 / CLI / MCP / 驱动层语义一致。

use oxihelm_types::{driver_capability, ConnectionKind};

/// 标识符引用风格。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuoteStyle {
    /// 反引号（MySQL / MariaDB / ClickHouse），内部反引号翻倍。
    Backtick,
    /// 方括号（SQL Server），内部 `]` 翻倍。
    Bracket,
    /// 标准双引号（PostgreSQL / SQLite / Oracle 等），内部双引号翻倍。
    DoubleQuote,
}

/// 单个引擎的方言画像（由驱动能力清单派生，不重复维护第二份真值）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DialectProfile {
    /// 标识符引用风格。
    pub quote_style: QuoteStyle,
    /// 是否支持 EXPLAIN 执行计划分析。
    pub supports_explain: bool,
    /// 是否读取自定义 CA PEM。
    pub supports_ssl_ca_pem: bool,
    /// 是否读取 mTLS 客户端证书 / 私钥。
    pub supports_ssl_client_cert_pem: bool,
    /// 是否支持原生多结果集。
    pub supports_multi_result: bool,
    /// 表设计器是否具备专属方言分支。
    pub supports_table_designer_alter: bool,
    /// 是否支持 SQL 转储 / 导入备份。
    pub supports_backup: bool,
    /// 是否支持按表恢复 SQL 备份。
    pub supports_table_restore: bool,
}

/// 返回指定连接类型的方言画像。
pub fn dialect_profile(kind: ConnectionKind) -> DialectProfile {
    let quote_style = match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb | ConnectionKind::Clickhouse => {
            QuoteStyle::Backtick
        }
        ConnectionKind::Sqlserver => QuoteStyle::Bracket,
        _ => QuoteStyle::DoubleQuote,
    };
    match driver_capability(kind) {
        Some(cap) => DialectProfile {
            quote_style,
            supports_explain: cap.explain,
            supports_ssl_ca_pem: cap.ssl_ca_pem,
            supports_ssl_client_cert_pem: cap.ssl_client_cert_pem,
            supports_multi_result: cap.multi_result,
            supports_table_designer_alter: cap.table_designer_alter,
            supports_backup: cap.backup,
            supports_table_restore: cap.table_restore,
        },
        None => DialectProfile {
            quote_style,
            supports_explain: false,
            supports_ssl_ca_pem: false,
            supports_ssl_client_cert_pem: false,
            supports_multi_result: false,
            supports_table_designer_alter: false,
            supports_backup: false,
            supports_table_restore: false,
        },
    }
}

/// 按方言安全引用单个标识符（列名 / 表名 / 库名 / 索引名）。
pub fn quote_ident(kind: ConnectionKind, ident: &str) -> String {
    quote_ident_with_style(dialect_profile(kind).quote_style, ident)
}

/// 按指定引用风格安全包裹单个标识符（供重写既有 SQL 中不同引号风格的片段复用）。
pub fn quote_ident_with_style(style: QuoteStyle, ident: &str) -> String {
    match style {
        QuoteStyle::Backtick => format!("`{}`", ident.replace('`', "``")),
        QuoteStyle::Bracket => format!("[{}]", ident.replace(']', "]]")),
        QuoteStyle::DoubleQuote => format!("\"{}\"", ident.replace('"', "\"\"")),
    }
}

/// 按原片段首字符的引号风格（反引号 / 双引号 / 方括号）改写标识符最后一段的值；
/// 无引号片段原样返回。
pub fn quote_ident_like(raw_seg: &str, new_name: &str) -> String {
    match raw_seg.chars().next() {
        Some('`') => quote_ident_with_style(QuoteStyle::Backtick, new_name),
        Some('"') => quote_ident_with_style(QuoteStyle::DoubleQuote, new_name),
        Some('[') => quote_ident_with_style(QuoteStyle::Bracket, new_name),
        _ => new_name.to_string(),
    }
}

/// 按方言构造带库 / schema 限定的表名：
/// - MySQL / MariaDB：`database.table`（database 非空时）；
/// - PostgreSQL / SQL Server / Oracle：对 `schema.table` 逐段引用；
/// - 其余引擎：仅引用表名自身（库名由连接 / 会话上下文决定）。
pub fn quote_table(kind: ConnectionKind, database: Option<&str>, table: &str) -> String {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            if let Some(db) = database.map(str::trim).filter(|s| !s.is_empty()) {
                format!("{}.{}", quote_ident(kind, db), quote_ident(kind, table))
            } else {
                quote_ident(kind, table)
            }
        }
        ConnectionKind::Postgres | ConnectionKind::Sqlserver | ConnectionKind::Oracle => table
            .split('.')
            .map(|seg| quote_ident(kind, seg.trim()))
            .collect::<Vec<_>>()
            .join("."),
        _ => quote_ident(kind, table),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_ident_per_dialect_escapes_embedded_quote_chars() {
        assert_eq!(quote_ident(ConnectionKind::Mysql, "a`b"), "`a``b`");
        assert_eq!(quote_ident(ConnectionKind::Mariadb, "a`b"), "`a``b`");
        assert_eq!(quote_ident(ConnectionKind::Clickhouse, "a`b"), "`a``b`");
        assert_eq!(quote_ident(ConnectionKind::Sqlserver, "a]b"), "[a]]b]");
        assert_eq!(quote_ident(ConnectionKind::Postgres, "a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_ident(ConnectionKind::Sqlite, "a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_ident(ConnectionKind::Oracle, "a\"b"), "\"a\"\"b\"");
    }

    #[test]
    fn quote_table_qualifies_by_dialect() {
        assert_eq!(
            quote_table(ConnectionKind::Mysql, Some("shop"), "orders"),
            "`shop`.`orders`"
        );
        assert_eq!(
            quote_table(ConnectionKind::Mariadb, Some("  "), "orders"),
            "`orders`"
        );
        assert_eq!(
            quote_table(ConnectionKind::Sqlserver, None, "dbo.orders"),
            "[dbo].[orders]"
        );
        assert_eq!(
            quote_table(ConnectionKind::Postgres, None, "public.orders"),
            "\"public\".\"orders\""
        );
        assert_eq!(
            quote_table(ConnectionKind::Oracle, None, "ORDERS"),
            "\"ORDERS\""
        );
        assert_eq!(
            quote_table(ConnectionKind::Clickhouse, Some("analytics"), "events"),
            "`events`"
        );
        assert_eq!(
            quote_table(ConnectionKind::Sqlite, Some("main"), "users"),
            "\"users\""
        );
    }

    #[test]
    fn dialect_profile_matches_capability_manifest() {
        let mysql = dialect_profile(ConnectionKind::Mysql);
        assert_eq!(mysql.quote_style, QuoteStyle::Backtick);
        assert!(mysql.supports_explain && mysql.supports_backup && mysql.supports_table_restore);
        assert!(mysql.supports_ssl_ca_pem && !mysql.supports_ssl_client_cert_pem);
        assert!(mysql.supports_multi_result && mysql.supports_table_designer_alter);

        let pg = dialect_profile(ConnectionKind::Postgres);
        assert_eq!(pg.quote_style, QuoteStyle::DoubleQuote);
        assert!(pg.supports_ssl_client_cert_pem);

        let mssql = dialect_profile(ConnectionKind::Sqlserver);
        assert_eq!(mssql.quote_style, QuoteStyle::Bracket);
        assert!(
            mssql.supports_explain && mssql.supports_multi_result && mssql.supports_table_restore
        );
        assert!(mssql.supports_ssl_ca_pem && mssql.supports_ssl_client_cert_pem);

        let oracle = dialect_profile(ConnectionKind::Oracle);
        assert_eq!(oracle.quote_style, QuoteStyle::DoubleQuote);
        assert!(oracle.supports_backup);
        assert!(oracle.supports_explain && oracle.supports_multi_result);
        assert!(!oracle.supports_table_designer_alter);

        let redis = dialect_profile(ConnectionKind::Redis);
        assert!(!redis.supports_explain && !redis.supports_backup && !redis.supports_multi_result);
    }
}
