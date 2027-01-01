//! `oxh` CLI 工具箱与 Docker 子命令处理器（从 `handlers.rs` 再拆分，保持单文件精简）。

use oxihelm_core::OxiHelmCore;
use oxihelm_types::{DockerContainerLogsInput, PasswordGenOptions};

use crate::format::{format_bytes, print_json, print_table};
use crate::support::{map_err, unlock_if_needed};
use crate::{DockerAction, ToolboxAction};

pub(crate) async fn handle_toolbox(
    core: &OxiHelmCore,
    action: ToolboxAction,
    password: Option<&str>,
    json_mode: bool,
) -> Result<u8, (i32, String)> {
    match action {
        ToolboxAction::Ports { port, query } => {
            let list = core
                .toolbox_list_ports(port, query.as_deref())
                .map_err(map_err)?;
            if json_mode {
                print_json(&list)?;
            } else {
                let rows = list
                    .iter()
                    .map(|p| {
                        vec![
                            p.port.to_string(),
                            p.local_addr.clone(),
                            p.pid.to_string(),
                            p.process_name.clone(),
                            if p.is_protected {
                                "受保护"
                            } else {
                                "常规"
                            }
                            .to_string(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["端口", "本地地址", "PID", "进程名", "保护状态"], &rows);
            }
        }
        ToolboxAction::Totp => {
            unlock_if_needed(core, password)?;
            let codes = core.toolbox_list_totp_codes().map_err(map_err)?;
            if json_mode {
                print_json(&codes)?;
            } else {
                let rows = codes
                    .iter()
                    .map(|t| {
                        vec![
                            t.issuer.clone(),
                            t.account.clone(),
                            t.code.clone(),
                            format!("{}s", t.remaining_secs),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["签发方", "账号", "动态口令", "剩余有效"], &rows);
            }
        }
        ToolboxAction::Hash { text } => {
            let digest = core.toolbox_compute_hashes(&text);
            if json_mode {
                print_json(&digest)?;
            } else {
                println!("字节长度：{}", digest.byte_len);
                println!("SHA-1：  {}", digest.sha1);
                println!("SHA-256：{}", digest.sha256);
                println!("SHA-512：{}", digest.sha512);
            }
        }
        ToolboxAction::Jwt { token } => {
            let decoded = core.toolbox_decode_jwt(&token).map_err(map_err)?;
            if json_mode {
                print_json(&decoded)?;
            } else {
                println!("算法：{}", decoded.algorithm.as_deref().unwrap_or("—"));
                if let Some(hint) = &decoded.remaining_hint {
                    println!("状态：{hint}");
                }
                println!(
                    "Header：\n{}",
                    serde_json::to_string_pretty(&decoded.header).unwrap_or_default()
                );
                println!(
                    "Payload：\n{}",
                    serde_json::to_string_pretty(&decoded.payload).unwrap_or_default()
                );
            }
        }
        ToolboxAction::Pwd {
            length,
            count,
            no_upper,
            no_lower,
            no_digits,
            no_symbols,
        } => {
            let pwds = core
                .toolbox_generate_passwords(PasswordGenOptions {
                    length,
                    count,
                    uppercase: !no_upper,
                    lowercase: !no_lower,
                    digits: !no_digits,
                    symbols: !no_symbols,
                })
                .map_err(map_err)?;
            if json_mode {
                print_json(&pwds)?;
            } else {
                for pwd in pwds {
                    println!("{pwd}");
                }
            }
        }
        ToolboxAction::Uuid { count } => {
            let uuids = core.toolbox_generate_uuids(count);
            if json_mode {
                print_json(&uuids)?;
            } else {
                for id in uuids {
                    println!("{id}");
                }
            }
        }
        ToolboxAction::Tcp {
            host,
            port,
            timeout_ms,
        } => {
            let probe = core
                .toolbox_probe_tcp(&host, port, timeout_ms)
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&probe)?;
            } else {
                println!(
                    "{}:{} | {} | {} ms | {}",
                    probe.host,
                    probe.port,
                    if probe.reachable {
                        "可达"
                    } else {
                        "不可达"
                    },
                    probe.elapsed_ms,
                    probe.message
                );
            }
            if !probe.reachable {
                return Ok(1);
            }
        }
    }
    Ok(0)
}

pub(crate) async fn handle_docker(
    core: &OxiHelmCore,
    action: DockerAction,
    json_mode: bool,
) -> Result<u8, (i32, String)> {
    match action {
        DockerAction::Overview => {
            let ov = core.docker_overview().await.map_err(map_err)?;
            if json_mode {
                print_json(&ov)?;
            } else {
                println!(
                    "Docker 引擎：{}（{}）",
                    if ov.available {
                        "已连接"
                    } else {
                        "不可达"
                    },
                    ov.endpoint
                );
                println!("版本：{} | {} / {}", ov.server_version, ov.os_info, ov.arch);
                println!(
                    "容器：运行中 {} / 已停止 {} | 镜像：{}",
                    ov.containers_running, ov.containers_stopped, ov.images_count
                );
                println!("说明：{}", ov.message);
            }
        }
        DockerAction::Ps { all, query } => {
            let list = core
                .docker_list_containers(all, query.as_deref())
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&list)?;
            } else {
                let rows = list
                    .iter()
                    .map(|c| {
                        let ports = c
                            .ports
                            .iter()
                            .filter_map(|p| {
                                p.public_port.map(|pub_p| {
                                    format!("{pub_p}->{}/{}", p.private_port, p.protocol)
                                })
                            })
                            .collect::<Vec<_>>()
                            .join(",");
                        vec![
                            c.short_id.clone(),
                            c.name.clone(),
                            c.image.clone(),
                            c.state.clone(),
                            if ports.is_empty() {
                                "—".to_string()
                            } else {
                                ports
                            },
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["短ID", "名称", "镜像", "状态", "端口映射"], &rows);
            }
        }
        DockerAction::Images { query } => {
            let list = core
                .docker_list_images(query.as_deref())
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&list)?;
            } else {
                let rows = list
                    .iter()
                    .map(|img| {
                        vec![
                            img.short_id.clone(),
                            img.repo_tags.join(","),
                            format_bytes(img.size_bytes),
                            img.containers.to_string(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["短ID", "标签", "大小", "引用容器"], &rows);
            }
        }
        DockerAction::Logs {
            container_id,
            tail,
            timestamps,
        } => {
            let logs = core
                .docker_container_logs(DockerContainerLogsInput {
                    container_id,
                    tail,
                    timestamps,
                })
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&logs)?;
            } else {
                for line in &logs.lines {
                    println!("{line}");
                }
                if logs.truncated {
                    eprintln!("（日志超过安全上限，已截断）");
                }
            }
        }
    }
    Ok(0)
}
