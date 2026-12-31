//! 服务端强制风控守卫（按连接驱动切换 SQL 方言 + L0/L1/L2 三级确认闭环）。
//!
//! 独立模块承接 `OxiHelmCore::enforce_risk_guard` 与 SQL 脚本预扫描，避免撑大根 `lib.rs`。

use oxihelm_types::{
    ActionDomain, ConnectionKind, ConnectionSummary, EnvironmentTag, OxiError, OxiResult,
    RiskAssessInput, RiskAssessment, RiskLevel,
};

use crate::OxiHelmCore;

/// 将连接驱动映射为 `sqlparser` 方言提示（`oxihelm-ai` 据此选择方言）。
pub(crate) fn dialect_hint_for_kind(kind: ConnectionKind) -> &'static str {
    match kind {
        ConnectionKind::Mysql | ConnectionKind::Mariadb => "mysql",
        ConnectionKind::Postgres => "postgres",
        ConnectionKind::Sqlite => "sqlite",
        ConnectionKind::Sqlserver => "sqlserver",
        ConnectionKind::Clickhouse => "clickhouse",
        ConnectionKind::Oracle => "oracle",
        _ => "generic",
    }
}

impl OxiHelmCore {
    /// 校验连接是否允许写入（只读连接一律拒绝非 L0 操作）。
    pub(crate) fn ensure_connection_writable(&self, connection_id: &str) -> OxiResult<()> {
        let conn = self
            .vault
            .lock()
            .map_err(|_| OxiError::Storage("保险库状态锁异常".to_string()))?
            .get_connection_summary(connection_id)?;
        if conn.read_only {
            return Err(OxiError::RiskBlocked(
                "该连接已开启只读模式，禁止写入或 DDL 操作".to_string(),
            ));
        }
        Ok(())
    }

    /// 服务端强制风控守卫：绝不信任前端单方面放行，确保 L1/L2 未授权无法穿透执行。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn enforce_risk_guard(
        &self,
        domain: ActionDomain,
        command: &str,
        env: EnvironmentTag,
        target_name: &str,
        connection_id: Option<&str>,
        confirmed: bool,
        confirm_phrase: Option<&str>,
    ) -> OxiResult<()> {
        let dialect = connection_id.and_then(|id| {
            self.vault
                .lock()
                .ok()
                .and_then(|guard| guard.get_connection_summary(id).ok())
                .map(|conn| dialect_hint_for_kind(conn.kind))
        });
        let mut input = RiskAssessInput::new(domain, command, env, target_name);
        if let Some(dialect) = dialect {
            input = input.with_dialect(dialect);
        }
        let assessment = oxihelm_ai::assess_command_risk(&input);
        self.enforce_risk_assessment(
            domain,
            command,
            target_name,
            connection_id,
            assessment,
            confirmed,
            confirm_phrase,
        )
    }

    /// 使用已完成的预评估结果执行同样的只读 / L1 / L2 确认与审计闭环。
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn enforce_risk_assessment(
        &self,
        domain: ActionDomain,
        command: &str,
        target_name: &str,
        connection_id: Option<&str>,
        assessment: RiskAssessment,
        confirmed: bool,
        confirm_phrase: Option<&str>,
    ) -> OxiResult<()> {
        if assessment.level != RiskLevel::L0ReadOnly {
            if let Some(conn_id) = connection_id {
                if let Err(err) = self.ensure_connection_writable(conn_id) {
                    let msg = match &err {
                        OxiError::RiskBlocked(m) => m.clone(),
                        _ => "该连接已开启只读模式，禁止写入或 DDL 操作".to_string(),
                    };
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(err);
                }
            }
        }

        match assessment.level {
            RiskLevel::L0ReadOnly => Ok(()),
            RiskLevel::L1WriteChange => {
                if !confirmed {
                    let msg = format!("需要二次确认：{}", assessment.summary);
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(OxiError::RiskBlocked(msg));
                }
                self.record_audit(
                    domain,
                    target_name,
                    assessment.level,
                    command,
                    true,
                    "已二次确认放行",
                );
                Ok(())
            }
            RiskLevel::L2Destructive => {
                if !confirmed {
                    let msg = format!("高危红线拦截：{}", assessment.summary);
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(OxiError::RiskBlocked(msg));
                }
                let expected = assessment.required_confirm_phrase.unwrap_or_default();
                let actual = confirm_phrase.map(str::trim).unwrap_or_default();
                if actual != expected {
                    let msg = format!("高危确认口令不匹配，请输入 `{expected}` 后重试");
                    self.record_audit(domain, target_name, assessment.level, command, false, &msg);
                    return Err(OxiError::RiskBlocked(msg));
                }
                self.record_audit(
                    domain,
                    target_name,
                    assessment.level,
                    command,
                    true,
                    "高危口令校验通过放行",
                );
                Ok(())
            }
        }
    }

    /// 流式扫描 `.sql` 脚本内容并聚合为最高风险级别（常数内存，不整文件载入）。
    pub(crate) fn assess_sql_file_risk(
        &self,
        conn: &ConnectionSummary,
        file_path: &str,
    ) -> OxiResult<(RiskAssessment, String)> {
        scan_sql_file_risk(
            conn.env,
            &conn.name,
            conn.kind,
            dialect_hint_for_kind(conn.kind),
            file_path,
        )
    }

    /// 前端预评估入口：若为 `IMPORT SQL FILE <path>` 伪命令则实时扫描真实文件内容定级。
    pub(crate) fn assess_risk_input(&self, input: RiskAssessInput) -> RiskAssessment {
        if input.domain == ActionDomain::Sql {
            if let Some(file_path) = input.command.trim().strip_prefix("IMPORT SQL FILE ") {
                let trimmed = file_path.trim();
                if !trimmed.is_empty() && std::path::Path::new(trimmed).is_file() {
                    let dialect = input.dialect.as_deref().unwrap_or("generic");
                    let kind = kind_from_dialect_hint(dialect);
                    if let Ok((assessment, _)) =
                        scan_sql_file_risk(input.env, &input.target_name, kind, dialect, trimmed)
                    {
                        return assessment;
                    }
                }
            }
        }
        oxihelm_ai::assess_command_risk(&input)
    }
}

/// 将前端透传的方言提示还原为连接引擎（用于分引擎的 `.sql` 可执行注释预扫描语义）。
fn kind_from_dialect_hint(hint: &str) -> ConnectionKind {
    match hint.trim().to_ascii_lowercase().as_str() {
        "mysql" => ConnectionKind::Mysql,
        "mariadb" => ConnectionKind::Mariadb,
        "postgres" | "postgresql" | "pg" | "pgsql" => ConnectionKind::Postgres,
        "sqlite" | "sqlite3" => ConnectionKind::Sqlite,
        "sqlserver" | "mssql" | "sql_server" => ConnectionKind::Sqlserver,
        "clickhouse" => ConnectionKind::Clickhouse,
        "oracle" => ConnectionKind::Oracle,
        _ => ConnectionKind::Sqlite,
    }
}

/// 流式扫描 `.sql` 脚本并聚合为最高风险级别（常数内存，不整文件载入）。
pub(crate) fn scan_sql_file_risk(
    env: EnvironmentTag,
    target_name: &str,
    kind: ConnectionKind,
    dialect: &str,
    file_path: &str,
) -> OxiResult<(RiskAssessment, String)> {
    use std::io::{BufRead, BufReader};

    let path = std::path::Path::new(file_path.trim());
    if !path.is_file() {
        return Err(OxiError::Validation(format!(
            "SQL 文件不存在：{}",
            path.display()
        )));
    }
    let file = std::fs::File::open(path)
        .map_err(|e| OxiError::Execution(format!("打开 SQL 文件失败: {e}")))?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    // 必须按引擎构造切分器：MariaDB 保留 /*M! 可执行注释，MySQL 将其视作普通注释忽略
    let mut splitter = oxihelm_db::sql_io::SqlStreamSplitter::for_kind(kind);

    let mut worst_level = RiskLevel::L0ReadOnly;
    let mut reasons: Vec<String> = Vec::new();
    let mut actions: Vec<String> = Vec::new();
    let mut worst_snippet = String::new();
    let mut scanned = 0usize;

    let mut evaluate = |stmt: &str,
                        worst_level: &mut RiskLevel,
                        reasons: &mut Vec<String>,
                        actions: &mut Vec<String>,
                        worst_snippet: &mut String| {
        scanned += 1;
        let req = RiskAssessInput::new(ActionDomain::Sql, stmt, env, target_name.to_string())
            .with_dialect(dialect.to_string());
        let assessment = oxihelm_ai::assess_command_risk(&req);
        if assessment.level > *worst_level {
            *worst_level = assessment.level;
            let snippet: String = stmt.chars().take(160).collect();
            *worst_snippet = snippet;
        }
        if assessment.level != RiskLevel::L0ReadOnly {
            for reason in assessment.reasons {
                if !reasons.contains(&reason) && reasons.len() < 12 {
                    reasons.push(reason);
                }
            }
            for action in assessment.detected_actions {
                if !actions.contains(&action) {
                    actions.push(action);
                }
            }
        }
    };

    let mut raw_buf = Vec::new();
    loop {
        raw_buf.clear();
        let n = reader
            .read_until(b'\n', &mut raw_buf)
            .map_err(|e| OxiError::Execution(format!("读取 SQL 文件失败: {e}")))?;
        if n == 0 {
            break;
        }
        let line = String::from_utf8_lossy(&raw_buf);
        for stmt in splitter.push_line(&line) {
            evaluate(
                &stmt,
                &mut worst_level,
                &mut reasons,
                &mut actions,
                &mut worst_snippet,
            );
        }
    }
    if let Some(last_stmt) = splitter.finish() {
        evaluate(
            &last_stmt,
            &mut worst_level,
            &mut reasons,
            &mut actions,
            &mut worst_snippet,
        );
    }

    if worst_level == RiskLevel::L0ReadOnly {
        reasons.push(format!(
            "已流式扫描 SQL 文件 {scanned} 条语句，未检测到变更或破坏性指令"
        ));
    }
    let (summary, requires_confirmation, required_confirm_phrase) = match worst_level {
        RiskLevel::L0ReadOnly => ("只读安全操作".to_string(), false, None),
        RiskLevel::L1WriteChange => (
            "SQL 文件包含数据变更操作（需二次确认）".to_string(),
            true,
            None,
        ),
        RiskLevel::L2Destructive => {
            let phrase = if target_name.trim().is_empty() {
                "CONFIRM".to_string()
            } else {
                target_name.trim().to_string()
            };
            (
                "SQL 文件包含高危破坏性语句（红线拦截）".to_string(),
                true,
                Some(phrase),
            )
        }
    };
    let assessment = RiskAssessment {
        level: worst_level,
        summary: summary.to_string(),
        reasons,
        requires_confirmation,
        required_confirm_phrase,
        detected_actions: actions,
    };
    Ok((assessment, worst_snippet))
}
