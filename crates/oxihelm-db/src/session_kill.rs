//! 会话终止 / 查询中断 SQL 生成（严格标识符校验，供 `diagnostics::kill_session` 与三端风控预检复用）。

use oxihelm_types::{ConnectionKind, OxiError, OxiResult};

/// ClickHouse `query_id` 最大长度限制。
pub const MAX_CLICKHOUSE_QUERY_ID_LEN: usize = 255;

/// 严格校验会话 ID 并生成对应方言的终止会话 / 查询 SQL（用于风控预检与服务端执行一致化）。
pub fn build_kill_session_sql(
    kind: ConnectionKind,
    session_id: &str,
    query_only: bool,
) -> OxiResult<String> {
    if kind == ConnectionKind::Clickhouse {
        // ClickHouse `system.processes.query_id` 仅允许安全字符集，严防引号/分号/空白/注释注入。
        if session_id.is_empty()
            || session_id.len() > MAX_CLICKHOUSE_QUERY_ID_LEN
            || !session_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(OxiError::Validation(format!(
                "非法 ClickHouse query_id：`{session_id}`，仅允许 1-255 位 ASCII 字母、数字、下划线与连字符"
            )));
        }
        return Ok(format!("KILL QUERY WHERE query_id = '{session_id}'"));
    }

    if kind == ConnectionKind::Oracle {
        if query_only {
            return Err(OxiError::Validation(
                "Oracle 不支持仅中断查询（KILL SESSION 会终止整个会话），请使用「断开会话」".into(),
            ));
        }
        let (sid, serial) = crate::oracle_objects::parse_kill_target(session_id)?;
        return Ok(format!(
            "ALTER SYSTEM KILL SESSION '{sid},{serial}' IMMEDIATE"
        ));
    }

    let cleaned = session_id.trim();
    if cleaned.is_empty() || !cleaned.chars().all(|c| c.is_ascii_digit()) {
        return Err(OxiError::Validation(format!(
            "非法会话 ID：`{session_id}`，必须为纯正整数"
        )));
    }

    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => {
            let id: u64 = cleaned
                .parse()
                .map_err(|_| OxiError::Validation(format!("会话 ID 超出范围：`{cleaned}`")))?;
            if id == 0 {
                return Err(OxiError::Validation("会话 ID 必须大于 0".to_string()));
            }
            if query_only {
                Ok(format!("KILL QUERY {id}"))
            } else {
                Ok(format!("KILL {id}"))
            }
        }
        ConnectionKind::Postgres => {
            let pid: i32 = cleaned.parse().map_err(|_| {
                OxiError::Validation(format!("PostgreSQL PID 超出范围：`{cleaned}`"))
            })?;
            if pid <= 0 {
                return Err(OxiError::Validation(
                    "PostgreSQL PID 必须大于 0".to_string(),
                ));
            }
            if query_only {
                Ok(format!("SELECT pg_cancel_backend({pid})"))
            } else {
                Ok(format!("SELECT pg_terminate_backend({pid})"))
            }
        }
        ConnectionKind::Sqlserver => {
            if query_only {
                return Err(OxiError::Validation(
                    "SQL Server 不支持仅中断查询（KILL 会终止整个会话），请使用「断开会话」"
                        .to_string(),
                ));
            }
            let spid: i32 = cleaned.parse().map_err(|_| {
                OxiError::Validation(format!("SQL Server SPID 超出范围：`{cleaned}`"))
            })?;
            if spid <= 0 {
                return Err(OxiError::Validation(
                    "SQL Server SPID 必须大于 0".to_string(),
                ));
            }
            Ok(format!("KILL {spid}"))
        }
        ConnectionKind::Sqlite => Err(OxiError::Validation(
            "SQLite 为本地文件数据库，不支持终止服务端会话".to_string(),
        )),
        other => Err(OxiError::NotImplemented(format!(
            "{other:?} 暂不支持终止会话"
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_kill_session_sql_strict_validation() {
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Mysql, "42", true).unwrap(),
            "KILL QUERY 42"
        );
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Mysql, "42", false).unwrap(),
            "KILL 42"
        );
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Postgres, "9876", true).unwrap(),
            "SELECT pg_cancel_backend(9876)"
        );
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Postgres, "9876", false).unwrap(),
            "SELECT pg_terminate_backend(9876)"
        );
        // SQL Server 的 KILL 会终止整个会话，必须拒绝 query_only=true（不得伪装成中断查询）
        assert!(build_kill_session_sql(ConnectionKind::Sqlserver, "52", true).is_err());
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Sqlserver, "52", false).unwrap(),
            "KILL 52"
        );
        // 严防 SQL 注入
        assert!(build_kill_session_sql(ConnectionKind::Mysql, "42; DROP TABLE a", false).is_err());
        assert!(build_kill_session_sql(ConnectionKind::Postgres, "-1", false).is_err());
        assert!(build_kill_session_sql(ConnectionKind::Sqlite, "1", false).is_err());
        // Oracle 使用 SID,SERIAL# 目标格式，且 KILL SESSION 只能断开整个会话
        assert_eq!(
            build_kill_session_sql(ConnectionKind::Oracle, "123,456", false).unwrap(),
            "ALTER SYSTEM KILL SESSION '123,456' IMMEDIATE"
        );
        assert!(build_kill_session_sql(ConnectionKind::Oracle, "123,456", true).is_err());
        for bad in ["123", "123,456; DROP", "0,1", "12a,45"] {
            assert!(build_kill_session_sql(ConnectionKind::Oracle, bad, false).is_err());
        }
    }

    #[test]
    fn test_build_kill_session_sql_clickhouse_query_id() {
        let valid_ids = [
            "oxihelm_1a2b3c4d",
            "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
            "QUERY_123-abc",
        ];
        for id in valid_ids {
            let expected = format!("KILL QUERY WHERE query_id = '{id}'");
            assert_eq!(
                build_kill_session_sql(ConnectionKind::Clickhouse, id, true).unwrap(),
                expected
            );
            assert_eq!(
                build_kill_session_sql(ConnectionKind::Clickhouse, id, false).unwrap(),
                expected
            );
        }

        let invalid_ids = [
            "",
            "   ",
            " oxihelm_1",
            "oxihelm_1 ",
            "oxihelm_1; DROP TABLE users",
            "oxihelm_1' OR '1' = '1",
            "oxihelm_1\\' OR 1=1",
            "oxihelm_1\nKILL QUERY WHERE 1=1",
            "oxihelm_1/* comment */",
            "oxihelm_1 --",
            "中文query_id",
        ];
        for id in invalid_ids {
            assert!(
                matches!(
                    build_kill_session_sql(ConnectionKind::Clickhouse, id, true),
                    Err(OxiError::Validation(_))
                ),
                "非法 query_id 应被 Validation 拒绝：`{id}`"
            );
        }
        let too_long = "a".repeat(MAX_CLICKHOUSE_QUERY_ID_LEN + 1);
        assert!(matches!(
            build_kill_session_sql(ConnectionKind::Clickhouse, &too_long, true),
            Err(OxiError::Validation(_))
        ));
    }
}
