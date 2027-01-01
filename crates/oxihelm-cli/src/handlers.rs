//! `oxh` CLI 各领域子命令处理器（从 `main.rs` 拆分，保持入口文件精简）。

use crate::format::{print_json, print_table, resolve_connection};
use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ConnectionKind, DbSslMode, SaveConnectionInput, VaultChangePasswordInput, VaultImportInput,
};

use crate::support::{map_err, unlock_if_needed};
use crate::{ConnAction, RuntimeAction, VaultAction};

/// 读取 PEM 参数：支持内联 PEM 文本（含 `-----BEGIN`）或本地文件路径，拒绝无效内容。
fn read_pem_input(flag: &str, value: Option<String>) -> Result<Option<String>, (i32, String)> {
    let Some(raw) = value else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err((1, format!("{flag} 不能为空")));
    }
    if trimmed.contains("-----BEGIN") {
        return Ok(Some(format!("{}\n", trimmed.trim_end())));
    }
    let content = std::fs::read_to_string(trimmed).map_err(|e| {
        (
            1,
            format!("读取 {flag} 指定的 PEM 文件 `{trimmed}` 失败：{e}"),
        )
    })?;
    if !content.contains("-----BEGIN") {
        return Err((
            1,
            format!("{flag} 文件 `{trimmed}` 不是有效 PEM 证书/私钥（缺少 -----BEGIN 头）"),
        ));
    }
    Ok(Some(content))
}

pub(crate) fn handle_vault(
    core: &OxiHelmCore,
    action: VaultAction,
    password: Option<&str>,
    yes: bool,
    confirm_phrase: Option<&str>,
    json_mode: bool,
) -> Result<u8, (i32, String)> {
    match action {
        VaultAction::Status => {
            let status = core.vault_status().map_err(map_err)?;
            if json_mode {
                print_json(&status)?;
            } else {
                println!(
                    "保险库状态：{} / {}",
                    if status.initialized {
                        "已初始化"
                    } else {
                        "未初始化"
                    },
                    if status.unlocked {
                        "已解锁"
                    } else {
                        "已锁定"
                    }
                );
                println!("连接数量：{}", status.connection_count);
                println!("数据目录：{}", status.data_dir);
            }
            Ok(0)
        }
        VaultAction::Init => {
            let Some(pw) = password.filter(|s| !s.is_empty()) else {
                return Err((
                    1,
                    "请通过 --password 或环境变量 OXIHELM_VAULT_PASSWORD 提供要设置的主密码"
                        .to_string(),
                ));
            };
            let status = core.vault_initialize(pw).map_err(map_err)?;
            if json_mode {
                print_json(&status)?;
            } else {
                println!(
                    "安全保险库已完成初始化并解锁（数据目录：{}）",
                    status.data_dir
                );
            }
            Ok(0)
        }
        VaultAction::Passwd { new_password } => {
            unlock_if_needed(core, password)?;
            let Some(old_pw) = password.filter(|s| !s.is_empty()) else {
                return Err((
                    1,
                    "请通过 --password 或环境变量 OXIHELM_VAULT_PASSWORD 提供当前主密码"
                        .to_string(),
                ));
            };
            let Some(new_pw) = new_password.filter(|s| !s.is_empty()) else {
                return Err((
                    1,
                    "请通过 --new-password 或环境变量 OXIHELM_NEW_VAULT_PASSWORD 提供新主密码"
                        .to_string(),
                ));
            };
            let status = core
                .vault_change_password(VaultChangePasswordInput {
                    old_password: old_pw.to_string(),
                    new_password: new_pw,
                })
                .map_err(map_err)?;
            if json_mode {
                print_json(&status)?;
            } else {
                println!("主密码已原子轮换并完成全表重加密");
            }
            Ok(0)
        }
        VaultAction::Export {
            output,
            backup_password,
        } => {
            unlock_if_needed(core, password)?;
            let Some(bp) = backup_password.filter(|s| !s.is_empty()) else {
                return Err((
                    1,
                    "请通过 --backup-password 或环境变量 OXIHELM_BACKUP_PASSWORD 提供至少 8 位备份口令"
                        .to_string(),
                ));
            };
            let exported = core.vault_export_bundle(&bp).map_err(map_err)?;
            if let Some(parent) = output.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)
                    .map_err(|e| (1, format!("创建输出目录失败: {e}")))?;
            }
            std::fs::write(&output, &exported.bundle_json)
                .map_err(|e| (1, format!("写入备份文件 {} 失败: {e}", output.display())))?;
            if json_mode {
                print_json(&serde_json::json!({
                    "output": output.display().to_string(),
                    "exportedAt": exported.exported_at,
                    "connectionsCount": exported.connections_count,
                    "httpRequestsCount": exported.http_requests_count,
                    "totpCount": exported.totp_count,
                    "hasAiConfig": exported.has_ai_config,
                }))?;
            } else {
                println!(
                    "已导出 E2EE 加密备份至 {}（连接 {}，HTTP 请求 {}，2FA {}，AI 配置：{}）",
                    output.display(),
                    exported.connections_count,
                    exported.http_requests_count,
                    exported.totp_count,
                    if exported.has_ai_config { "含" } else { "无" }
                );
            }
            Ok(0)
        }
        VaultAction::Import {
            input,
            backup_password,
            mode,
        } => {
            unlock_if_needed(core, password)?;
            let Some(bp) = backup_password.filter(|s| !s.is_empty()) else {
                return Err((
                    1,
                    "请通过 --backup-password 或环境变量 OXIHELM_BACKUP_PASSWORD 提供备份解密口令"
                        .to_string(),
                ));
            };
            let bundle_json = std::fs::read_to_string(&input)
                .map_err(|e| (1, format!("读取备份文件 {} 失败: {e}", input.display())))?;
            let result = core
                .vault_import_bundle(VaultImportInput {
                    bundle_json,
                    backup_password: bp,
                    mode: mode.into(),
                    confirmed: yes,
                    confirm_phrase: confirm_phrase.map(str::to_string),
                })
                .map_err(map_err)?;
            if json_mode {
                print_json(&result)?;
            } else {
                println!(
                    "备份恢复成功（模式：{:?}，连接 {}，HTTP 请求 {}，2FA {}，AI 配置：{}）",
                    result.mode,
                    result.connections_imported,
                    result.http_requests_imported,
                    result.totp_imported,
                    if result.ai_config_imported {
                        "已导入"
                    } else {
                        "未包含"
                    }
                );
            }
            Ok(0)
        }
    }
}

pub(crate) async fn handle_conn(
    core: &OxiHelmCore,
    action: ConnAction,
    password: Option<&str>,
    yes: bool,
    confirm_phrase: Option<&str>,
    json_mode: bool,
) -> Result<u8, (i32, String)> {
    unlock_if_needed(core, password)?;

    match action {
        ConnAction::List => {
            let conns = core.list_connections().map_err(map_err)?;
            if json_mode {
                print_json(&conns)?;
            } else {
                let rows = conns
                    .iter()
                    .map(|c| {
                        vec![
                            c.id[..c.id.len().min(8)].to_string(),
                            c.name.clone(),
                            format!("{:?}", c.kind).to_lowercase(),
                            format!("{:?}", c.env).to_lowercase(),
                            if c.port == 0 {
                                c.host.clone()
                            } else {
                                format!("{}:{}", c.host, c.port)
                            },
                            if c.has_secret { "已加密" } else { "无" }.to_string(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(
                    &["ID(前8位)", "名称", "类型", "环境", "地址", "凭证"],
                    &rows,
                );
            }
            Ok(0)
        }
        ConnAction::Add(args) => {
            let args = *args;
            let kind = args.kind.into_kind();
            let capability = oxihelm_types::driver_capability(kind);
            let supports = |pick: fn(&oxihelm_types::DriverCapability) -> bool| {
                capability.map(pick).unwrap_or(false)
            };
            if args.ssl_mode.is_some() && !supports(|c| c.ssl_mode) {
                return Err((1, format!("连接类型 {kind:?} 不支持 --ssl-mode 配置")));
            }
            if args.ssl_ca.is_some() && !supports(|c| c.ssl_ca_pem) {
                return Err((
                    1,
                    format!("连接类型 {kind:?} 不读取自定义 CA 证书（--ssl-ca 不会生效，已拒绝静默忽略）"),
                ));
            }
            let wants_mtls = args.ssl_cert.is_some() || args.ssl_key.is_some();
            if wants_mtls && !supports(|c| c.ssl_client_cert_pem) {
                return Err((
                    1,
                    format!(
                        "连接类型 {kind:?} 不支持 mTLS 客户端证书/私钥（--ssl-cert / --ssl-key）"
                    ),
                ));
            }
            if args.ssl_cert.is_some() != args.ssl_key.is_some() {
                return Err((1, "mTLS 必须同时提供 --ssl-cert 与 --ssl-key".into()));
            }
            let ssl_ca_pem = read_pem_input("--ssl-ca", args.ssl_ca)?;
            let ssl_cert_pem = read_pem_input("--ssl-cert", args.ssl_cert)?;
            let ssl_key_pem = read_pem_input("--ssl-key", args.ssl_key)?;
            let ssh_tunnel_connection_id = match args
                .ssh_tunnel
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(tunnel_target) => {
                    if !supports(|c| c.ssh_tunnel) {
                        return Err((
                            1,
                            format!("连接类型 {kind:?} 不支持 --ssh-tunnel 跳板机隧道"),
                        ));
                    }
                    let tunnel = resolve_connection(core, tunnel_target).map_err(map_err)?;
                    if !matches!(tunnel.kind, ConnectionKind::Ssh | ConnectionKind::SshTunnel) {
                        return Err((
                            1,
                            format!(
                                "--ssh-tunnel 指定的连接 `{}` 不是 SSH / SSH 隧道类型",
                                tunnel.name
                            ),
                        ));
                    }
                    Some(tunnel.id)
                }
                None => None,
            };
            let secret_payload = match (args.secret, args.secret_env) {
                (Some(val), _) => Some(val),
                (None, Some(var_name)) => {
                    let val = std::env::var(&var_name)
                        .map_err(|_| (1, format!("未能读取环境变量 `{var_name}`")))?;
                    Some(val)
                }
                (None, None) => None,
            };
            let port = args.port.unwrap_or_else(|| args.kind.default_port());
            let ssl_mode: Option<DbSslMode> = args.ssl_mode.map(Into::into);
            let summary = core
                .save_connection(SaveConnectionInput {
                    id: None,
                    name: args.name,
                    kind,
                    env: args.env.into(),
                    host: args.host,
                    port,
                    username: args.username,
                    database: args.database,
                    color: args.color,
                    notes: args.notes,
                    ssh_tunnel_connection_id,
                    ssl_mode,
                    secret_payload,
                    read_only: args.read_only,
                    ssl_ca_pem,
                    ssl_cert_pem,
                    ssl_key_pem,
                })
                .map_err(map_err)?;
            if json_mode {
                print_json(&summary)?;
            } else {
                println!(
                    "已加密保存连接：{}（ID：{}，类型：{:?}，只读：{}，SSL 模式：{}）",
                    summary.name,
                    summary.id,
                    summary.kind,
                    if summary.read_only { "是" } else { "否" },
                    summary
                        .ssl_mode
                        .map(|m| format!("{m:?}"))
                        .unwrap_or_else(|| "默认(Preferred)".to_string())
                );
            }
            Ok(0)
        }
        ConnAction::Test { target } => {
            let conn = resolve_connection(core, &target).map_err(map_err)?;
            match conn.kind {
                ConnectionKind::Ssh | ConnectionKind::SshTunnel => {
                    let res = core.ssh_test_connection(&conn.id).await.map_err(map_err)?;
                    if json_mode {
                        print_json(&res)?;
                    } else {
                        println!(
                            "{} | {} | {} ms | 指纹 {}",
                            if res.ok {
                                "SSH 连通成功"
                            } else {
                                "SSH 连通失败"
                            },
                            res.remote_os,
                            res.elapsed_ms,
                            res.host_fingerprint
                        );
                    }
                    Ok(if res.ok { 0 } else { 1 })
                }
                ConnectionKind::HttpEnv => Err((
                    1,
                    "HTTP 环境连接暂不支持 `conn test`，请改用 `oxh http <URL>` 验证".to_string(),
                )),
                _ => {
                    let res = core.db_test_connection(&conn.id).await.map_err(map_err)?;
                    if json_mode {
                        print_json(&res)?;
                    } else {
                        println!(
                            "{} | 版本 {} | {} ms | {}",
                            if res.ok {
                                "连通成功"
                            } else {
                                "连通失败"
                            },
                            res.server_version,
                            res.elapsed_ms,
                            res.message
                        );
                    }
                    Ok(if res.ok { 0 } else { 1 })
                }
            }
        }
        ConnAction::Rm { target } => {
            let conn = resolve_connection(core, &target).map_err(map_err)?;
            if !yes {
                return Err((
                    2,
                    format!("风控拦截: 删除连接 `{}` 需要传入 -y/--yes 确认", conn.name),
                ));
            }
            if conn.env.is_production() && confirm_phrase.map(str::trim) != Some(conn.name.as_str())
            {
                return Err((
                    2,
                    format!(
                        "风控拦截: 生产环境删除连接必须传入 --confirm-phrase \"{}\" 确认",
                        conn.name
                    ),
                ));
            }
            core.delete_connection(&conn.id).map_err(map_err)?;
            if json_mode {
                print_json(
                    &serde_json::json!({ "deleted": true, "id": conn.id, "name": conn.name }),
                )?;
            } else {
                println!("已删除连接：{}（{}）", conn.name, conn.id);
            }
            Ok(0)
        }
    }
}

pub(crate) async fn handle_runtime(
    core: &OxiHelmCore,
    action: RuntimeAction,
    json_mode: bool,
) -> Result<u8, (i32, String)> {
    match action {
        RuntimeAction::Env => {
            let envs = core.runtime_detect_environments().await;
            if json_mode {
                print_json(&envs)?;
            } else {
                let rows = envs
                    .iter()
                    .map(|e| {
                        vec![
                            e.id.clone(),
                            e.name.clone(),
                            if e.installed {
                                "已安装"
                            } else {
                                "未检测到"
                            }
                            .to_string(),
                            e.version.clone(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["ID", "环境名称", "状态", "版本摘要"], &rows);
            }
        }
        RuntimeAction::Templates => {
            let templates = core.runtime_service_templates();
            if json_mode {
                print_json(&templates)?;
            } else {
                let rows = templates
                    .iter()
                    .map(|t| {
                        vec![
                            t.id.clone(),
                            t.name.clone(),
                            t.category.clone(),
                            t.deploy_mode.clone(),
                            t.default_port.to_string(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["ID", "名称", "分类", "模式", "默认端口"], &rows);
            }
        }
        RuntimeAction::List => {
            let services = core.runtime_list_services().await.map_err(map_err)?;
            if json_mode {
                print_json(&services)?;
            } else {
                let rows = services
                    .iter()
                    .map(|s| {
                        vec![
                            s.config.id[..s.config.id.len().min(8)].to_string(),
                            s.config.name.clone(),
                            if s.running { "运行中" } else { "已停止" }.to_string(),
                            s.pid
                                .map(|p| p.to_string())
                                .unwrap_or_else(|| "—".to_string()),
                            s.config
                                .port
                                .map(|p| {
                                    format!("{p}({})", if s.port_open { "通" } else { "未开" })
                                })
                                .unwrap_or_else(|| "—".to_string()),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["ID(前8位)", "服务名称", "状态", "PID", "端口"], &rows);
            }
        }
    }
    Ok(0)
}
