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

    /// 按连接驱动方言预评估命令风险（MCP 等接入层与核心 `enforce_risk_guard` 保持同一方言口径）。
    pub fn assess_risk_for_kind(
        &self,
        input: RiskAssessInput,
        kind: ConnectionKind,
    ) -> RiskAssessment {
        let dialect = dialect_hint_for_kind(kind);
        self.assess_risk_input(input.with_dialect(dialect))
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
            if let Some(trimmed) = extract_import_sql_file_path(&input.command) {
                let dialect = input.dialect.as_deref().unwrap_or("generic");
                let kind = kind_from_dialect_hint(dialect);
                if let Ok((assessment, _)) =
                    scan_sql_file_risk(input.env, &input.target_name, kind, dialect, trimmed)
                {
                    return assessment;
                }
            }
        }
        oxihelm_ai::assess_command_risk(&input)
    }
}

/// 从 `IMPORT SQL FILE <path>` 伪命令中提取真实文件路径。
///
/// 兼容带空格的路径、`TABLES a,b` 可选后缀与 ` :: <snippet>` 审计后缀：
/// 先按完整剩余文本判断是否存在该文件，再依次剥离已知后缀并复核文件存在性；
/// 不会对路径做朴素的按空格截断。
pub(crate) fn extract_import_sql_file_path(command: &str) -> Option<&str> {
    let rest = command.trim().strip_prefix("IMPORT SQL FILE ")?;
    let candidates = import_path_candidates(rest);
    candidates
        .into_iter()
        .find(|candidate| !candidate.is_empty() && std::path::Path::new(candidate).is_file())
}

/// 生成 `IMPORT SQL FILE ` 后的候选路径（按优先级：完整文本 → 剥离 ` :: ` 审计后缀 → 剥离 ` TABLES ` 后缀）。
fn import_path_candidates(rest: &str) -> Vec<&str> {
    let mut candidates: Vec<&str> = Vec::new();
    let full = rest.trim();
    candidates.push(full);
    // 审计命令格式：`IMPORT SQL FILE <path> :: <snippet>`
    if let Some(idx) = full.rfind(" :: ") {
        candidates.push(full[..idx].trim());
    }
    // 兼容旧格式：`IMPORT SQL FILE <path> TABLES a,b`（后缀之前也可能带审计片段）
    if let Some(idx) = full.rfind(" TABLES ") {
        candidates.push(full[..idx].trim());
        if let Some(sep) = full[..idx].rfind(" :: ") {
            candidates.push(full[..sep].trim());
        }
    }
    candidates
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
///
/// 与真实导入共用同一解码器与切分器（`oxihelm_db::sql_io::visit_sql_file_statements`），
/// 保证 UTF-8 / UTF-8 BOM / UTF-16LE / UTF-16BE / GB18030 等编码下的预扫描定级一致。
pub(crate) fn scan_sql_file_risk(
    env: EnvironmentTag,
    target_name: &str,
    kind: ConnectionKind,
    dialect: &str,
    file_path: &str,
) -> OxiResult<(RiskAssessment, String)> {
    let path = std::path::Path::new(file_path.trim());
    if !path.is_file() {
        return Err(OxiError::Validation(format!(
            "SQL 文件不存在：{}",
            path.display()
        )));
    }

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
        if stmt.trim().is_empty() {
            return;
        }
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

    oxihelm_db::sql_io::visit_sql_file_statements(file_path.trim(), kind, |stmt| {
        evaluate(
            stmt,
            &mut worst_level,
            &mut reasons,
            &mut actions,
            &mut worst_snippet,
        );
    })?;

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oxi_risk_scan_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn utf16(text: &str, little: bool) -> Vec<u8> {
        let mut out = if little {
            vec![0xFF, 0xFE]
        } else {
            vec![0xFE, 0xFF]
        };
        for unit in text.encode_utf16() {
            out.extend_from_slice(&if little {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        out
    }

    fn scan(
        dir: &std::path::Path,
        name: &str,
        bytes: &[u8],
        kind: ConnectionKind,
    ) -> RiskAssessment {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        let path_text = path.to_str().unwrap().to_owned();
        let (assessment, _) = scan_sql_file_risk(
            EnvironmentTag::Dev,
            "target-db",
            kind,
            dialect_hint_for_kind(kind),
            &path_text,
        )
        .unwrap();
        assessment
    }

    #[test]
    fn file_risk_scan_uses_same_decoder_for_utf8_bom_utf16_and_gb18030() {
        let dir = temp_dir("encodings");
        let sql = "-- 中文注释\nDROP TABLE orders;\n";
        // UTF-8 / UTF-8 BOM
        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice(sql.as_bytes());
        // GB18030（含中文注释，非法 UTF-8 → 回退 GB18030）
        let mut gbk = b"-- ".to_vec();
        gbk.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4]); // 中文
        gbk.extend_from_slice("\nDROP TABLE orders;\n".as_bytes());

        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("utf8.sql", sql.as_bytes().to_vec()),
            ("utf8_bom.sql", utf8_bom),
            ("utf16le.sql", utf16(sql, true)),
            ("utf16be.sql", utf16(sql, false)),
            ("gbk.sql", gbk),
        ];
        for (name, bytes) in cases {
            let assessment = scan(&dir, name, &bytes, ConnectionKind::Mysql);
            assert_eq!(
                assessment.level,
                RiskLevel::L2Destructive,
                "{name} 含 DROP 必须判 L2，实际 {:?}",
                assessment.level
            );
            assert_eq!(
                assessment.required_confirm_phrase.as_deref(),
                Some("target-db")
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_risk_scan_handles_mariadb_executable_comments_like_import() {
        let dir = temp_dir("mariadb");
        let bytes = b"/*M!100000 INSERT INTO t VALUES (1) */;\n";
        let maria = scan(&dir, "maria.sql", bytes, ConnectionKind::Mariadb);
        assert_eq!(maria.level, RiskLevel::L1WriteChange);
        // MySQL 将 /*M! 视为普通注释忽略，不误报
        let mysql = scan(&dir, "mysql.sql", bytes, ConnectionKind::Mysql);
        assert_eq!(mysql.level, RiskLevel::L0ReadOnly);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_command_path_extraction_handles_spaces_and_known_suffixes() {
        let dir = temp_dir("paths");
        let path = dir.join("my backup file.sql");
        fs::write(&path, "SELECT 1;\n").unwrap();
        let p = path.to_str().unwrap();
        assert_eq!(
            extract_import_sql_file_path(&format!("IMPORT SQL FILE {p}")),
            Some(p)
        );
        assert_eq!(
            extract_import_sql_file_path(&format!("IMPORT SQL FILE {p} TABLES orders,users")),
            Some(p)
        );
        assert_eq!(
            extract_import_sql_file_path(&format!("IMPORT SQL FILE {p} :: DROP TABLE x")),
            Some(p)
        );
        assert_eq!(
            extract_import_sql_file_path(&format!(
                "IMPORT SQL FILE {p} TABLES orders :: DROP TABLE x"
            )),
            Some(p)
        );
        assert_eq!(
            extract_import_sql_file_path("IMPORT SQL FILE /no/such/backup.sql"),
            None
        );
        assert_eq!(extract_import_sql_file_path("SELECT 1"), None);
        // 路径本身包含 " TABLES " 字样时优先按完整路径命中
        let tricky = dir.join("a TABLES b.sql");
        fs::write(&tricky, "SELECT 1;\n").unwrap();
        let t = tricky.to_str().unwrap();
        assert_eq!(
            extract_import_sql_file_path(&format!("IMPORT SQL FILE {t}")),
            Some(t)
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
