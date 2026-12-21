//! 远端网站部署引擎：自动探测 Nginx/Caddy 站点配置，支持本地静默构建 + SFTP 上传 + 配置下发与热重载。

use std::path::Path;

use oxihelm_types::{
    ConnectionSummary, DeploySiteInput, DeploySiteResult, OxiError, OxiResult, RemoteSiteEntry,
    RemoteSitesOverview,
};

use crate::{session, sftp};

const MAX_UPLOAD_FILES: usize = 300;

/// 校验站点标识名安全性（防止路径穿越与命令注入）。
pub fn validate_site_name(raw: &str) -> OxiResult<String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(OxiError::Validation("站点名称不能为空".to_string()));
    }
    if name.len() > 64
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        || name.contains("..")
    {
        return Err(OxiError::Validation(
            "站点名称仅允许字母、数字、点、短横线与下划线".to_string(),
        ));
    }
    Ok(name.to_string())
}

/// 解析单个 Nginx 站点配置文件摘要。
pub fn parse_nginx_conf_summary(config_path: &str, content: &str) -> RemoteSiteEntry {
    let file_name = config_path
        .rsplit('/')
        .next()
        .unwrap_or(config_path)
        .trim_end_matches(".conf")
        .to_string();

    let mut domains = Vec::new();
    let mut listen_ports = Vec::new();
    let mut root_or_proxy = String::new();
    let mut ssl_enabled = false;

    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let clean = line.trim_end_matches(';').trim();
        if let Some(rest) = clean.strip_prefix("server_name ") {
            for d in rest.split_whitespace() {
                if !d.is_empty() && !domains.contains(&d.to_string()) {
                    domains.push(d.to_string());
                }
            }
        } else if let Some(rest) = clean.strip_prefix("listen ") {
            let port_tok = rest.split_whitespace().next().unwrap_or("").to_string();
            if rest.contains("ssl") {
                ssl_enabled = true;
            }
            if !port_tok.is_empty() && !listen_ports.contains(&port_tok) {
                listen_ports.push(port_tok);
            }
        } else if let Some(rest) = clean.strip_prefix("proxy_pass ") {
            if root_or_proxy.is_empty() {
                root_or_proxy = format!("proxy → {}", rest.trim());
            }
        } else if let Some(rest) = clean.strip_prefix("root ") {
            if root_or_proxy.is_empty() {
                root_or_proxy = rest.trim().to_string();
            }
        } else if clean.starts_with("ssl_certificate ") {
            ssl_enabled = true;
        }
    }

    RemoteSiteEntry {
        name: file_name,
        server_type: "nginx".to_string(),
        config_path: config_path.to_string(),
        domains,
        listen_ports,
        root_or_proxy,
        ssl_enabled,
        enabled: true,
    }
}

/// 根据部署参数生成规范安全的 Nginx 站点配置文本。
pub fn generate_nginx_site_config(input: &DeploySiteInput) -> OxiResult<String> {
    let site_name = validate_site_name(&input.site_name)?;
    let domain = input.domain.trim();
    if domain.is_empty()
        || !domain
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ' ' | '_' | '*'))
    {
        return Err(OxiError::Validation(
            "域名格式无效，请填写合法域名（多个以空格分隔）".to_string(),
        ));
    }

    if input.mode == "proxy" {
        let target = input
            .proxy_target
            .as_deref()
            .map(str::trim)
            .unwrap_or_default();
        if !target.starts_with("http://") && !target.starts_with("https://") {
            return Err(OxiError::Validation(
                "反向代理目标须以 http:// 或 https:// 开头".to_string(),
            ));
        }
        if target.contains([';', '\n', '\r', ' ']) {
            return Err(OxiError::Validation("反向代理地址包含非法字符".to_string()));
        }
        Ok(format!(
            "# 由 OxiHelm 生成的反向代理站点：{site_name}\n\
server {{\n\
    listen 80;\n\
    server_name {domain};\n\
\n\
    location / {{\n\
        proxy_pass {target};\n\
        proxy_http_version 1.1;\n\
        proxy_set_header Host $host;\n\
        proxy_set_header X-Real-IP $remote_addr;\n\
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n\
        proxy_set_header X-Forwarded-Proto $scheme;\n\
        proxy_set_header Upgrade $http_upgrade;\n\
        proxy_set_header Connection \"upgrade\";\n\
    }}\n\
}}\n"
        ))
    } else {
        let root_path = input.root_path.trim();
        if !root_path.starts_with('/') || root_path.contains([';', '\n', '\r', '"', '`', '$']) {
            return Err(OxiError::Validation(
                "远端根目录须为合法的 Unix 绝对路径（如 /var/www/demo）".to_string(),
            ));
        }
        Ok(format!(
            "# 由 OxiHelm 生成的静态站点：{site_name}\n\
server {{\n\
    listen 80;\n\
    server_name {domain};\n\
    root {root_path};\n\
    index index.html index.htm;\n\
\n\
    location / {{\n\
        try_files $uri $uri/ /index.html;\n\
    }}\n\
}}\n"
        ))
    }
}

/// 扫描远端服务器 Nginx/Caddy 运行状态与站点列表（纯只读命令）。
pub async fn list_remote_sites(
    conn: &ConnectionSummary,
    secret: Option<&str>,
) -> OxiResult<RemoteSitesOverview> {
    let probe_script = concat!(
        "if command -v nginx >/dev/null 2>&1; then ",
        "echo 'WS=nginx'; ",
        "systemctl is-active nginx >/dev/null 2>&1 && echo 'ACTIVE=1' || (pgrep -x nginx >/dev/null 2>&1 && echo 'ACTIVE=1' || echo 'ACTIVE=0'); ",
        "for f in /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/*; do ",
        "[ -f \"$f\" ] || continue; ",
        "echo \"__OXI_SITE_START__=$f\"; ",
        "cat \"$f\"; ",
        "echo '__OXI_SITE_END__'; ",
        "done; ",
        "elif command -v caddy >/dev/null 2>&1; then ",
        "echo 'WS=caddy'; ",
        "systemctl is-active caddy >/dev/null 2>&1 && echo 'ACTIVE=1' || echo 'ACTIVE=0'; ",
        "else echo 'WS=none'; echo 'ACTIVE=0'; fi"
    );

    let res = session::exec_command(conn, secret, probe_script).await?;
    let mut web_server = "未安装".to_string();
    let mut service_active = false;
    let mut sites = Vec::new();

    let mut cur_path: Option<String> = None;
    let mut cur_buf = String::new();

    for line in res.stdout.lines() {
        if let Some(ws) = line.strip_prefix("WS=") {
            web_server = match ws.trim() {
                "nginx" => "Nginx".to_string(),
                "caddy" => "Caddy".to_string(),
                _ => "未安装".to_string(),
            };
        } else if let Some(act) = line.strip_prefix("ACTIVE=") {
            service_active = act.trim() == "1";
        } else if let Some(path) = line.strip_prefix("__OXI_SITE_START__=") {
            cur_path = Some(path.trim().to_string());
            cur_buf.clear();
        } else if line.trim() == "__OXI_SITE_END__" {
            if let Some(path) = cur_path.take() {
                sites.push(parse_nginx_conf_summary(&path, &cur_buf));
            }
            cur_buf.clear();
        } else if cur_path.is_some() {
            cur_buf.push_str(line);
            cur_buf.push('\n');
        }
    }

    let message = if web_server == "未安装" {
        "远端主机暂未检测到 Nginx 或 Caddy，仍可在「软件服务」或终端安装后管理站点".to_string()
    } else {
        format!(
            "检测到 {web_server}（{}），共解析 {} 个站点配置",
            if service_active {
                "运行中"
            } else {
                "未运行"
            },
            sites.len()
        )
    };

    Ok(RemoteSitesOverview {
        web_server,
        service_active,
        sites,
        message,
    })
}

/// 执行一键站点部署：可选本地构建 → SFTP 递归上传产物 → 下发 Nginx 配置 → 测试并重载服务。
pub async fn deploy_remote_site(
    conn: &ConnectionSummary,
    secret: Option<&str>,
    input: &DeploySiteInput,
) -> OxiResult<DeploySiteResult> {
    let site_name = validate_site_name(&input.site_name)?;
    let conf_content = generate_nginx_site_config(input)?;
    let config_path = format!("/etc/nginx/conf.d/{site_name}.conf");
    let mut steps = Vec::new();
    let mut uploaded_files = 0usize;

    // 1. 可选：本地静默构建
    if let Some(build_cmd) = input
        .local_build_cmd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let work_dir = input
            .local_dist_dir
            .as_deref()
            .map(Path::new)
            .and_then(|p| p.parent())
            .filter(|p| p.is_dir());
        run_local_build_cmd(build_cmd, work_dir).await?;
        steps.push(format!("已完成本地构建：{build_cmd}"));
    }

    // 2. 可选：SFTP 上传静态产物目录
    if input.mode != "proxy" {
        if let Some(dist_dir) = input
            .local_dist_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let local_root = Path::new(dist_dir);
            if !local_root.is_dir() {
                return Err(OxiError::Validation(format!(
                    "找不到本地产物目录：{dist_dir}"
                )));
            }
            let files = collect_local_files(local_root, MAX_UPLOAD_FILES)?;
            let remote_root = input.root_path.trim().trim_end_matches('/');
            let mk_cmd = format!("mkdir -p '{remote_root}'");
            let _ = session::exec_command(conn, secret, &mk_cmd).await?;

            for rel in &files {
                let local_file = local_root.join(rel);
                let rel_unix = rel.replace('\\', "/");
                let remote_file = format!("{remote_root}/{rel_unix}");
                if let Some((parent, _)) = remote_file.rsplit_once('/') {
                    let _ =
                        session::exec_command(conn, secret, &format!("mkdir -p '{parent}'")).await;
                }
                sftp::upload_file(conn, secret, &local_file.to_string_lossy(), &remote_file)
                    .await?;
                uploaded_files += 1;
            }
            steps.push(format!(
                "已通过 SFTP 上传 {uploaded_files} 个文件至 {remote_root}"
            ));
        }
    }

    // 3. 写入远端 Nginx 配置
    sftp::write_text_file(conn, secret, &config_path, &conf_content).await?;
    steps.push(format!("已写入站点配置：{config_path}"));

    // 4. 可选：校验并重载 Nginx
    let mut ok = true;
    let message = if input.reload_after {
        let reload = session::exec_command(
            conn,
            secret,
            "nginx -t && (systemctl reload nginx || nginx -s reload)",
        )
        .await?;
        if reload.exit_code == 0 {
            steps.push("Nginx 配置校验通过并已完成热重载".to_string());
            format!("站点 {site_name} 发布成功")
        } else {
            ok = false;
            let err_text = if reload.stderr.trim().is_empty() {
                reload.stdout.trim()
            } else {
                reload.stderr.trim()
            };
            steps.push(format!("Nginx 校验或重载失败：{err_text}"));
            format!("配置已写入，但 Nginx 重载失败：{err_text}")
        }
    } else {
        format!("站点 {site_name} 配置已下发（未自动重载 Nginx）")
    };

    Ok(DeploySiteResult {
        ok,
        config_path,
        uploaded_files,
        steps,
        message,
    })
}

async fn run_local_build_cmd(cmd_text: &str, work_dir: Option<&Path>) -> OxiResult<()> {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = tokio::process::Command::new("cmd.exe");
        c.args(["/C", cmd_text]);
        c.creation_flags(0x0800_0000);
        c
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", cmd_text]);
        c
    };

    if let Some(dir) = work_dir {
        cmd.current_dir(dir);
    }

    let output = tokio::time::timeout(std::time::Duration::from_secs(180), cmd.output())
        .await
        .map_err(|_| OxiError::Execution("本地构建超时（180 秒）".to_string()))?
        .map_err(|e| OxiError::Execution(format!("启动本地构建失败：{e}")))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let out = String::from_utf8_lossy(&output.stdout);
        return Err(OxiError::Execution(format!(
            "本地构建失败：{}{}",
            err.trim(),
            out.trim()
        )));
    }
    Ok(())
}

fn collect_local_files(root: &Path, limit: usize) -> OxiResult<Vec<String>> {
    let mut out = Vec::new();
    walk_dir(root, root, &mut out, limit)?;
    Ok(out)
}

fn walk_dir(root: &Path, cur: &Path, out: &mut Vec<String>, limit: usize) -> OxiResult<()> {
    if out.len() >= limit {
        return Ok(());
    }
    let entries = std::fs::read_dir(cur)
        .map_err(|e| OxiError::Execution(format!("读取本地目录失败 ({}): {e}", cur.display())))?;
    for entry in entries.flatten() {
        if out.len() >= limit {
            break;
        }
        let path = entry.path();
        if path.is_dir() {
            walk_dir(root, &path, out, limit)?;
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().to_string());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_nginx_conf_summary() {
        let conf = r#"
server {
    listen 80;
    listen 443 ssl;
    server_name demo.example.com www.demo.example.com;
    ssl_certificate /etc/letsencrypt/live/demo.example.com/fullchain.pem;
    root /var/www/demo;
}
"#;
        let entry = parse_nginx_conf_summary("/etc/nginx/conf.d/demo.conf", conf);
        assert_eq!(entry.name, "demo");
        assert_eq!(
            entry.domains,
            vec!["demo.example.com", "www.demo.example.com"]
        );
        assert_eq!(entry.listen_ports, vec!["80", "443"]);
        assert!(entry.ssl_enabled);
        assert_eq!(entry.root_or_proxy, "/var/www/demo");
    }

    #[test]
    fn test_generate_nginx_site_config_and_validation() {
        let input = DeploySiteInput {
            connection_id: "c1".to_string(),
            site_name: "api_proxy".to_string(),
            domain: "api.example.com".to_string(),
            mode: "proxy".to_string(),
            root_path: "/var/www/api".to_string(),
            proxy_target: Some("http://127.0.0.1:8080".to_string()),
            local_build_cmd: None,
            local_dist_dir: None,
            reload_after: true,
            confirmed: true,
            confirm_phrase: None,
        };
        let conf = generate_nginx_site_config(&input).unwrap();
        assert!(conf.contains("proxy_pass http://127.0.0.1:8080;"));
        assert!(conf.contains("server_name api.example.com;"));

        let mut bad = input.clone();
        bad.site_name = "../evil".to_string();
        assert!(generate_nginx_site_config(&bad).is_err());

        let mut bad_proxy = input;
        bad_proxy.proxy_target = Some("ftp://bad".to_string());
        assert!(generate_nginx_site_config(&bad_proxy).is_err());
    }
}
