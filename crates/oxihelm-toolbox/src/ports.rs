//! 本机监听端口扫描与安全进程终止（跨平台纯标准库子进程解析）。

use std::collections::{HashMap, HashSet};
use std::process::Command;

use oxihelm_types::{KillProcessResult, OxiError, OxiResult, PortProcessInfo};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 判断 PID 是否属于受保护的关键系统进程或 OxiHelm 自身进程。
pub fn is_protected_pid(pid: u32) -> bool {
    pid == 0 || pid == 1 || pid == 4 || pid == std::process::id()
}

/// 扫描本机当前 TCP 监听端口，并支持按端口号与关键字过滤。
pub fn list_listening_ports(
    filter_port: Option<u16>,
    query: Option<&str>,
) -> OxiResult<Vec<PortProcessInfo>> {
    let mut entries = collect_listening_ports()?;

    // 按 (local_addr, port, pid) 去重并按端口、PID 排序
    let mut seen = HashSet::new();
    entries.retain(|item| seen.insert((item.local_addr.clone(), item.port, item.pid)));

    if let Some(p) = filter_port {
        entries.retain(|item| item.port == p);
    }

    if let Some(q) = query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
    {
        entries.retain(|item| {
            item.port.to_string().contains(&q)
                || item.pid.to_string().contains(&q)
                || item.process_name.to_lowercase().contains(&q)
                || item.local_addr.to_lowercase().contains(&q)
        });
    }

    entries.sort_by_key(|item| (item.port, item.pid));
    Ok(entries)
}

/// 安全终止指定 PID 进程（受保护进程会被硬拒绝）。
pub fn kill_process(pid: u32, force: bool) -> OxiResult<KillProcessResult> {
    if is_protected_pid(pid) {
        return Err(OxiError::Validation(format!(
            "PID {pid} 属于系统关键进程或 OxiHelm 自身进程，已禁止终止"
        )));
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("taskkill");
        cmd.arg("/PID").arg(pid.to_string());
        if force {
            cmd.arg("/F");
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
        let output = cmd
            .output()
            .map_err(|e| OxiError::Execution(format!("调用 taskkill 失败: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            let detail = if stderr.trim().is_empty() {
                stdout.trim()
            } else {
                stderr.trim()
            };
            return Err(OxiError::Execution(format!(
                "终止 PID {pid} 失败：{detail}"
            )));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let sig = if force { "-9" } else { "-TERM" };
        let output = Command::new("kill")
            .arg(sig)
            .arg(pid.to_string())
            .output()
            .map_err(|e| OxiError::Execution(format!("调用 kill 失败: {e}")))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(OxiError::Execution(format!(
                "终止 PID {pid} 失败：{}",
                stderr.trim()
            )));
        }
    }

    let mode = if force {
        "强制终止"
    } else {
        "优雅终止"
    };
    Ok(KillProcessResult {
        pid,
        message: format!("已发送{mode}信号给进程 PID {pid}"),
    })
}

#[cfg(target_os = "windows")]
fn collect_listening_ports() -> OxiResult<Vec<PortProcessInfo>> {
    use std::os::windows::process::CommandExt;

    let netstat_out = Command::new("netstat")
        .args(["-ano", "-p", "TCP"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| OxiError::Execution(format!("调用 netstat 扫描端口失败: {e}")))?;
    if !netstat_out.status.success() {
        return Err(OxiError::Execution(format!(
            "netstat 执行失败: {}",
            String::from_utf8_lossy(&netstat_out.stderr).trim()
        )));
    }

    let tasklist_out = Command::new("tasklist")
        .args(["/FO", "CSV", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok();
    let pid_names = tasklist_out
        .as_ref()
        .filter(|o| o.status.success())
        .map(|o| parse_windows_tasklist_csv(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default();

    let netstat_text = String::from_utf8_lossy(&netstat_out.stdout);
    Ok(parse_windows_netstat(&netstat_text, &pid_names))
}

#[cfg(not(target_os = "windows"))]
fn collect_listening_ports() -> OxiResult<Vec<PortProcessInfo>> {
    if let Ok(out) = Command::new("ss").args(["-ltnp"]).output() {
        if out.status.success() {
            return Ok(parse_linux_ss(&String::from_utf8_lossy(&out.stdout)));
        }
    }

    let out = Command::new("lsof")
        .args(["-nP", "-iTCP", "-sTCP:LISTEN"])
        .output()
        .map_err(|e| OxiError::Execution(format!("调用 ss / lsof 扫描端口失败: {e}")))?;
    if !out.status.success() {
        return Err(OxiError::Execution(format!(
            "lsof 扫描失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(parse_unix_lsof(&String::from_utf8_lossy(&out.stdout)))
}

/// 解析 Windows `tasklist /FO CSV /NH` 输出为 `PID -> 进程名` 映射。
pub fn parse_windows_tasklist_csv(output: &str) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // 标准 CSV 行格式："node.exe","12345","Console","1","45,000 K"
        let fields: Vec<&str> = trimmed.split("\",\"").collect();
        if fields.len() >= 2 {
            let name = fields[0].trim_start_matches('"').trim();
            let pid_str = fields[1].trim_end_matches('"').trim();
            if let Ok(pid) = pid_str.parse::<u32>() {
                if !name.is_empty() {
                    map.insert(pid, name.to_string());
                }
            }
        }
    }
    map
}

/// 解析 Windows `netstat -ano -p TCP` 输出中的 `LISTENING` 监听记录。
pub fn parse_windows_netstat(
    output: &str,
    pid_names: &HashMap<u32, String>,
) -> Vec<PortProcessInfo> {
    let mut results = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        let proto = parts[0].to_uppercase();
        if proto != "TCP" {
            continue;
        }
        let state = parts[3].to_uppercase();
        if state != "LISTENING" {
            continue;
        }
        let Some((local_addr, port)) = split_addr_port(parts[1]) else {
            continue;
        };
        let Ok(pid) = parts[4].parse::<u32>() else {
            continue;
        };
        let process_name = pid_names
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| "unknown".to_string());

        results.push(PortProcessInfo {
            protocol: proto,
            local_addr,
            port,
            state,
            pid,
            process_name,
            is_protected: is_protected_pid(pid),
        });
    }
    results
}

/// 解析 Linux `ss -ltnp` 输出中的监听端口与进程信息。
pub fn parse_linux_ss(output: &str) -> Vec<PortProcessInfo> {
    let mut results = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        let state = parts[0].to_uppercase();
        if state != "LISTEN" {
            continue;
        }
        let Some((local_addr, port)) = split_addr_port(parts[3]) else {
            continue;
        };
        let (pid, process_name) = parse_ss_process(parts.get(5).copied().unwrap_or(""));
        results.push(PortProcessInfo {
            protocol: "TCP".to_string(),
            local_addr,
            port,
            state,
            pid,
            process_name,
            is_protected: is_protected_pid(pid),
        });
    }
    results
}

/// 解析 Unix/macOS `lsof -nP -iTCP -sTCP:LISTEN` 输出。
pub fn parse_unix_lsof(output: &str) -> Vec<PortProcessInfo> {
    let mut results = Vec::new();
    for line in output.lines().skip(1) {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 9 {
            continue;
        }
        let process_name = parts[0].to_string();
        let Ok(pid) = parts[1].parse::<u32>() else {
            continue;
        };
        let addr_token = parts[8];
        let Some((local_addr, port)) = split_addr_port(addr_token) else {
            continue;
        };
        results.push(PortProcessInfo {
            protocol: "TCP".to_string(),
            local_addr,
            port,
            state: "LISTEN".to_string(),
            pid,
            process_name,
            is_protected: is_protected_pid(pid),
        });
    }
    results
}

fn split_addr_port(endpoint: &str) -> Option<(String, u16)> {
    let trimmed = endpoint.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        // IPv6 格式：[::]:6379 或 [::1]:8080
        let (host, port_str) = rest.split_once("]:")?;
        let port = port_str.parse::<u16>().ok()?;
        return Some((format!("[{host}]"), port));
    }
    let (host, port_str) = trimmed.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok()?;
    Some((host.to_string(), port))
}

fn parse_ss_process(raw: &str) -> (u32, String) {
    // 形如 users:(("nginx",pid=1234,fd=6))
    let name = raw
        .split("((\"")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_string();
    let pid = raw
        .split("pid=")
        .nth(1)
        .and_then(|s| s.split([',', ')']).next())
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    (pid, name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_windows_netstat_and_tasklist() {
        let csv = r#""System","4","Services","0","140 K"
"node.exe","12345","Console","1","48,120 K"
"示例服务.exe","8888","Console","1","12,000 K""#;
        let pid_map = parse_windows_tasklist_csv(csv);
        assert_eq!(pid_map.get(&4).map(String::as_str), Some("System"));
        assert_eq!(pid_map.get(&12345).map(String::as_str), Some("node.exe"));
        assert_eq!(pid_map.get(&8888).map(String::as_str), Some("示例服务.exe"));

        let netstat = r#"
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:3306           0.0.0.0:0              LISTENING       12345
  TCP    [::]:6379              [::]:0                 LISTENING       8888
  TCP    127.0.0.1:445          0.0.0.0:0              LISTENING       4
  TCP    127.0.0.1:5000         127.0.0.1:55555        ESTABLISHED     12345
"#;
        let parsed = parse_windows_netstat(netstat, &pid_map);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].port, 3306);
        assert_eq!(parsed[0].local_addr, "0.0.0.0");
        assert_eq!(parsed[0].process_name, "node.exe");
        assert!(!parsed[0].is_protected);

        assert_eq!(parsed[1].port, 6379);
        assert_eq!(parsed[1].local_addr, "[::]");
        assert_eq!(parsed[1].process_name, "示例服务.exe");

        assert_eq!(parsed[2].port, 445);
        assert!(parsed[2].is_protected);
    }

    #[test]
    fn test_parse_linux_ss() {
        let ss_out = r#"State   Recv-Q  Send-Q   Local Address:Port   Peer Address:Port  Process
LISTEN  0       511      0.0.0.0:8080         0.0.0.0:*          users:(("nginx",pid=2233,fd=6))
LISTEN  0       128      [::]:22              [::]:*             users:(("sshd",pid=1,fd=3))"#;
        let parsed = parse_linux_ss(ss_out);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].port, 8080);
        assert_eq!(parsed[0].pid, 2233);
        assert_eq!(parsed[0].process_name, "nginx");
        assert!(!parsed[0].is_protected);

        assert_eq!(parsed[1].port, 22);
        assert_eq!(parsed[1].local_addr, "[::]");
        assert!(parsed[1].is_protected);
    }

    #[test]
    fn test_kill_process_rejects_protected_pids() {
        assert!(kill_process(0, true).is_err());
        assert!(kill_process(1, true).is_err());
        assert!(kill_process(4, true).is_err());
        assert!(kill_process(std::process::id(), true).is_err());
    }
}
