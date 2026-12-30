use serde::{Deserialize, Serialize};

// ===========================================================================
// 运维工作台扩展模型（网站部署 / SSL 证书 / 网页监控 / 内网穿透）
// ===========================================================================

/// 远端 Web 服务器站点配置摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSiteEntry {
    /// 站点标识名称（通常取配置文件名）。
    pub name: String,
    /// Web 服务器类型（`nginx` / `caddy`）。
    pub server_type: String,
    /// 远端配置文件路径。
    pub config_path: String,
    /// 绑定的域名列表。
    pub domains: Vec<String>,
    /// 监听端口列表。
    pub listen_ports: Vec<String>,
    /// 静态根目录或反向代理目标地址。
    pub root_or_proxy: String,
    /// 是否已启用 SSL/TLS。
    pub ssl_enabled: bool,
    /// 是否处于启用状态。
    pub enabled: bool,
}

/// 远端网站部署环境与站点总览。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSitesOverview {
    /// 检测到的 Web 服务器名称（如 `nginx` / `caddy` / `未安装`）。
    pub web_server: String,
    /// 服务是否正在运行。
    pub service_active: bool,
    /// 已解析到的站点列表。
    pub sites: Vec<RemoteSiteEntry>,
    /// 状态说明信息。
    pub message: String,
}

/// 一键发布站点请求参数（强制经 Rust 服务端风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploySiteInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 站点标识名（仅允许字母/数字/`-`/`_`/`.`）。
    pub site_name: String,
    /// 绑定域名（多个以空格分隔）。
    pub domain: String,
    /// 部署模式：`static`（静态站点）或 `proxy`（反向代理）。
    pub mode: String,
    /// 远端站点根目录（如 `/var/www/demo`）。
    pub root_path: String,
    /// 反向代理目标（`mode = "proxy"` 时必填，如 `http://127.0.0.1:3000`）。
    pub proxy_target: Option<String>,
    /// 可选本地构建命令（如 `pnpm build`）。
    pub local_build_cmd: Option<String>,
    /// 可选本地构建产物目录（如 `D:\app\dist`）。
    pub local_dist_dir: Option<String>,
    /// 写入配置后是否校验并重载 Nginx。
    pub reload_after: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 确认口令（生产环境为连接名）。
    pub confirm_phrase: Option<String>,
}

/// 站点发布执行结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploySiteResult {
    /// 是否全部成功。
    pub ok: bool,
    /// 生成的远端配置文件路径。
    pub config_path: String,
    /// 通过 SFTP 上传的文件数。
    pub uploaded_files: usize,
    /// 分步骤执行日志。
    pub steps: Vec<String>,
    /// 结果摘要说明。
    pub message: String,
}

/// SSL/TLS 证书信息详情。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SslCertInfo {
    /// 主域名。
    pub domain: String,
    /// 证书 Subject。
    pub subject: String,
    /// 颁发机构 Issuer。
    pub issuer: String,
    /// SAN 备用域名列表。
    pub san_domains: Vec<String>,
    /// 生效起始时间（UTC 字符串）。
    pub not_before: String,
    /// 过期时间（UTC 字符串）。
    pub not_after: String,
    /// 距离过期剩余天数（负值表示已过期）。
    pub days_remaining: i64,
    /// 状态（`valid` / `expiring` / `expired` / `error`）。
    pub status: String,
    /// 数据来源（`remote_file` / `live_tls`）。
    pub source: String,
    /// 远端证书路径（来源为 `remote_file` 时有值）。
    pub cert_path: Option<String>,
    /// 摘要提示信息。
    pub message: String,
}

/// 远端 SSL 证书申请或续期参数（强制经风控校验）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueSslCertInput {
    /// 目标 SSH 连接 ID。
    pub connection_id: String,
    /// 目标域名（仅续期时可传空）。
    pub domain: String,
    /// 申请 Let's Encrypt 证书通知邮箱（可选）。
    pub email: Option<String>,
    /// Webroot 校验目录（为空时使用 `--nginx` 模式）。
    pub webroot: Option<String>,
    /// 为 `true` 时执行 `certbot renew`。
    pub renew_only: bool,
    /// 用户是否已完成风控弹窗确认。
    pub confirmed: bool,
    /// L2 确认口令（生产环境为连接名）。
    pub confirm_phrase: Option<String>,
}

/// 远端 SSL 证书申请/续期结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueSslCertResult {
    /// 是否执行成功。
    pub ok: bool,
    /// 实际执行的远端命令。
    pub command: String,
    /// 输出日志文本。
    pub output: String,
    /// 中文结果摘要。
    pub message: String,
}

/// 网页监控告警通知通道类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MonitorChannelKind {
    /// 飞书自定义机器人 Webhook。
    Feishu,
    /// 通用自定义 JSON Webhook。
    Webhook,
}

/// 已保存的网页监控通知通道。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorNotifyChannel {
    /// 通道唯一 ID。
    pub id: String,
    /// 通道显示名称。
    pub name: String,
    /// 通道类型（飞书 / 自定义 Webhook）。
    pub kind: MonitorChannelKind,
    /// Webhook 地址。
    pub webhook_url: String,
    /// 是否启用。
    pub enabled: bool,
}

/// 新增或更新通知通道输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveMonitorChannelInput {
    /// 已有 ID 表示更新；为空则新增。
    pub id: Option<String>,
    /// 通道名称。
    pub name: String,
    /// 通道类型。
    pub kind: MonitorChannelKind,
    /// Webhook URL。
    pub webhook_url: String,
    /// 是否启用。
    pub enabled: bool,
}

/// 单次网页可用性检测记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorCheckRecord {
    /// 检测时间（RFC 3339）。
    pub checked_at: String,
    /// 是否判定正常。
    pub ok: bool,
    /// HTTP 状态码。
    pub status_code: Option<u16>,
    /// 响应耗时（毫秒）。
    pub latency_ms: u64,
    /// 状态说明。
    pub message: String,
}

/// 单个网页监控任务视图。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebMonitorTask {
    /// 任务 ID。
    pub id: String,
    /// 显示名称。
    pub name: String,
    /// 监控目标 URL。
    pub url: String,
    /// 检查间隔（秒）。
    pub interval_secs: u64,
    /// 单次超时（秒）。
    pub timeout_secs: u64,
    /// 连续失败多少次触发告警。
    pub fail_threshold: u32,
    /// 可选页面关键字校验。
    pub keyword: Option<String>,
    /// 关联通知通道 ID 列表。
    pub channel_ids: Vec<String>,
    /// 是否启用。
    pub enabled: bool,
    /// 当前状态（`unknown` / `up` / `down`）。
    pub status: String,
    /// 当前连续失败次数。
    pub consecutive_failures: u32,
    /// 最近一次状态码。
    pub last_status_code: Option<u16>,
    /// 最近一次耗时（毫秒）。
    pub last_latency_ms: Option<u64>,
    /// 最近一次检测时间。
    pub last_checked_at: Option<String>,
    /// 最近一次检测消息。
    pub last_message: Option<String>,
    /// 最近记录可用率百分比（0~100）。
    pub uptime_percent: f32,
    /// 最近 20 条检测历史。
    pub history: Vec<MonitorCheckRecord>,
}

/// 新增或更新网页监控任务输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveWebMonitorInput {
    /// 已有 ID 表示更新；为空则新增。
    pub id: Option<String>,
    /// 名称。
    pub name: String,
    /// URL 地址。
    pub url: String,
    /// 间隔（秒）。
    pub interval_secs: u64,
    /// 超时（秒）。
    pub timeout_secs: u64,
    /// 连续失败阈值。
    pub fail_threshold: u32,
    /// 可选页面关键字。
    pub keyword: Option<String>,
    /// 绑定通知通道 ID 列表。
    pub channel_ids: Vec<String>,
    /// 是否启用。
    pub enabled: bool,
}

/// 网页监控全局快照。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebMonitorSnapshot {
    /// 正常任务数。
    pub up_count: usize,
    /// 异常任务数。
    pub down_count: usize,
    /// 总任务数。
    pub total_count: usize,
    /// 任务列表。
    pub tasks: Vec<WebMonitorTask>,
    /// 通知通道列表。
    pub channels: Vec<MonitorNotifyChannel>,
}

/// 内网穿透后端类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelProviderKind {
    /// Cloudflare Quick Tunnel（免登录生成临时 HTTPS 域名）。
    Cloudflare,
    /// SSH 反向端口转发隧道。
    SshReverse,
    /// 国内 cpolar 内网穿透客户端（兼容旧配置别名 `frpc`）。
    #[serde(alias = "frpc")]
    Cpolar,
}

/// 持久化内网穿透配置。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntranetTunnelConfig {
    /// 唯一 ID。
    pub id: String,
    /// 连接名称。
    pub name: String,
    /// 穿透引擎类型。
    pub provider: TunnelProviderKind,
    /// 本地端口（1~65535）。
    pub local_port: u16,
    /// 子域名前缀（cpolar 固定二级子域名或展示标识用）。
    pub subdomain: Option<String>,
    /// SSH 反向隧道目标（如 `root@1.2.3.4`）。
    pub ssh_target: Option<String>,
    /// SSH 反向隧道远端端口。
    pub remote_port: Option<u16>,
    /// cpolar 线路区域（如 `cn_top`、`cn`、`cn_vip`、`hk`、`us`；兼容旧字段 `frpServer`）。
    #[serde(default, alias = "frpServer")]
    pub cpolar_region: Option<String>,
    /// cpolar Authtoken（可选，留空复用本机已登录凭证；兼容旧字段 `frpToken`）。
    #[serde(default, alias = "frpToken")]
    pub cpolar_token: Option<String>,
    /// 是否自动启动。
    pub auto_start: bool,
}

/// 新增或更新内网穿透配置输入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveIntranetTunnelInput {
    /// 已有 ID 表示更新；为空则新增。
    pub id: Option<String>,
    /// 名称。
    pub name: String,
    /// 穿透引擎类型。
    pub provider: TunnelProviderKind,
    /// 本地端口。
    pub local_port: u16,
    /// 子域名前缀（可选）。
    pub subdomain: Option<String>,
    /// SSH 反向隧道目标（可选）。
    pub ssh_target: Option<String>,
    /// 远端端口（可选）。
    pub remote_port: Option<u16>,
    /// cpolar 线路区域（可选，默认 `cn_top`；兼容旧字段 `frpServer`）。
    #[serde(default, alias = "frpServer")]
    pub cpolar_region: Option<String>,
    /// cpolar Authtoken（可选；兼容旧字段 `frpToken`）。
    #[serde(default, alias = "frpToken")]
    pub cpolar_token: Option<String>,
    /// 保存后是否立即启动。
    pub start_immediately: bool,
}

/// 单个内网穿透连接实时状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntranetTunnelStatus {
    /// 持久化配置。
    pub config: IntranetTunnelConfig,
    /// 状态（`stopped` / `starting` / `running` / `error`）。
    pub status: String,
    /// 托管子进程 PID。
    pub pid: Option<u32>,
    /// 已分配或推导的公网访问地址。
    pub public_url: Option<String>,
    /// 最近错误信息。
    pub last_error: Option<String>,
    /// 最近输出日志尾部。
    pub logs_tail: Vec<String>,
}

/// 本机穿透 CLI 工具可用性状态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelToolAvailability {
    /// 是否检测到 `cloudflared`。
    pub cloudflared: bool,
    /// 是否检测到 `ssh`。
    pub ssh: bool,
    /// 是否检测到国内内网穿透工具 `cpolar`。
    pub cpolar: bool,
}

/// 内网穿透模块总览。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntranetTunnelOverview {
    /// 穿透连接状态列表。
    pub tunnels: Vec<IntranetTunnelStatus>,
    /// 本机底层 CLI 工具可用性。
    pub tools: TunnelToolAvailability,
}
