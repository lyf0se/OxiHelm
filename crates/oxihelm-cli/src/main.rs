//! OxiHelm（锈舵）统一命令行工具入口（`oxh`）。
//!
//! 直接复用 `oxihelm-core` 无界面内核：共享本地零知识加密保险库、数据库/Redis、
//! SSH、HTTP 调试、并发压测、自动化测试套件、Docker、离线工具箱、运行环境巡检与三级风控。

mod format;

use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Args, Parser, Subcommand, ValueEnum};
use format::{
    format_bytes, format_json_cell, format_risk_level_cn, parse_header_kv, print_json, print_table,
    resolve_connection,
};
use oxihelm_core::OxiHelmCore;
use oxihelm_types::{
    ActionDomain, ConnectionKind, DbQueryInput, DockerContainerLogsInput, EnvironmentTag,
    GenerateTestCasesInput, HttpHeader, HttpRequestInput, LoadTestInput, LoadTestMode, OxiError,
    PasswordGenOptions, RedisCommandInput, RedisScanInput, RiskAssessInput, RiskLevel,
    RunTestSuiteInput, SaveConnectionInput, SshExecInput, VaultChangePasswordInput,
    VaultImportInput, VaultImportMode,
};

/// OxiHelm（锈舵）统一命令行工具。
#[derive(Debug, Parser)]
#[command(
    name = "oxh",
    version,
    about = "OxiHelm（锈舵）统一命令行工具 — 共享安全内核与三级风控",
    long_about = "OxiHelm（锈舵）无界面命令行入口，复用桌面端同一套加密保险库、数据库/Redis、SSH、HTTP 调试、压测、自动化测试套件、Docker、离线工具箱与运行环境巡检内核。"
)]
struct Cli {
    /// 指定本地数据目录（默认优先便携模式 ./oxihelm-data，否则使用系统应用数据目录）。
    #[arg(long, global = true, env = "OXIHELM_DATA_DIR")]
    data_dir: Option<PathBuf>,

    /// 保险库主密码（推荐通过环境变量 OXIHELM_VAULT_PASSWORD 传入，避免留在命令历史中）。
    #[arg(
        long,
        global = true,
        env = "OXIHELM_VAULT_PASSWORD",
        hide_env_values = true
    )]
    password: Option<String>,

    /// 以 JSON 格式输出结构化结果，便于脚本或 AI 工具解析。
    #[arg(long, global = true)]
    json: bool,

    /// 确认执行 L1 常规变更（L2 高危操作须同时提供 --confirm-phrase 口令）。
    #[arg(short = 'y', long, global = true)]
    yes: bool,

    /// L2 高危操作确认口令（如连接名、容器名、服务名或 PID:<pid>）。
    #[arg(long, global = true)]
    confirm_phrase: Option<String>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// 查看全局状态概览与各阶段模块就绪清单。
    Overview,

    /// 管理本地零知识加密保险库（status / init）。
    Vault {
        #[command(subcommand)]
        action: VaultAction,
    },

    /// 管理加密保存的连接配置（list / add / test / rm）。
    Conn {
        #[command(subcommand)]
        action: ConnAction,
    },

    /// 对指定数据库执行 SQL 语句（受服务端 L0/L1/L2 风控校验）。
    Sql {
        /// 连接名称或 ID。
        target: String,
        /// 待执行的 SQL 语句。
        sql: String,
        /// 可选覆盖默认数据库名。
        #[arg(long = "db")]
        database: Option<String>,
    },

    /// 读取指定关系型数据库的 Schema 对象树。
    Schema {
        /// 连接名称或 ID。
        target: String,
    },

    /// 执行 Redis 键空间扫描或原生命令。
    Redis {
        /// 连接名称或 ID。
        target: String,
        #[command(subcommand)]
        action: RedisAction,
    },

    /// 通过 SSH 执行远程命令或采集无代理主机监控指标。
    Ssh {
        /// 连接名称或 ID。
        target: String,
        #[command(subcommand)]
        action: SshAction,
    },

    /// 发送单次 HTTP/HTTPS 接口请求（非只读或生产环境受风控校验）。
    Http(HttpArgs),

    /// 对目标 HTTP 接口发起高并发压测（受风控校验）。
    Bench(BenchArgs),

    /// 生成并执行接口自动化测试套件与断言报告。
    Suite(SuiteArgs),

    /// 在本地离线评估 SQL / Shell / Redis / HTTP 操作的三级风险等级。
    Risk {
        /// 操作领域（sql / shell / redis / http）。
        domain: CliRiskDomain,
        /// 待评估的完整语句或命令。
        command: String,
        /// 目标环境标签。
        #[arg(long, value_enum, default_value = "dev")]
        env: CliEnv,
        /// 目标名称（用于生成高危确认口令提示）。
        #[arg(long, default_value = "")]
        target: String,
        /// 若命中 L2 高危等级则返回退出码 2（便于 CI/CD 门禁拦截）。
        #[arg(long)]
        fail_on_l2: bool,
    },

    /// 本地离线开发与运维工具箱（ports / totp / hash / jwt / pwd / uuid / tcp）。
    Toolbox {
        #[command(subcommand)]
        action: ToolboxAction,
    },

    /// 本地 Docker 容器与镜像只读运维（overview / ps / images / logs）。
    Docker {
        #[command(subcommand)]
        action: DockerAction,
    },

    /// 本机运行环境巡检、服务模板与托管服务列表（env / templates / list）。
    Runtime {
        #[command(subcommand)]
        action: RuntimeAction,
    },

    /// 查询本地脱敏安全审计日志（需解锁保险库）。
    Audit {
        /// 最多返回条数（1..=200）。
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
}

#[derive(Debug, Subcommand)]
enum VaultAction {
    /// 查询保险库初始化、解锁状态与连接数量。
    Status,
    /// 初始化保险库主密码（通过 --password 或 OXIHELM_VAULT_PASSWORD 传入）。
    Init,
    /// 修改保险库主密码并事务性重加密全部凭证。
    Passwd {
        /// 新主密码（至少 6 位；推荐通过环境变量 OXIHELM_NEW_VAULT_PASSWORD 传入）。
        #[arg(long, env = "OXIHELM_NEW_VAULT_PASSWORD", hide_env_values = true)]
        new_password: Option<String>,
    },
    /// 使用独立备份口令导出 E2EE `.oxhvault` 加密备份文件。
    Export {
        /// 目标备份文件路径（推荐 `.oxhvault` 后缀）。
        output: PathBuf,
        /// 独立备份加密口令（至少 8 位；推荐通过环境变量 OXIHELM_BACKUP_PASSWORD 传入）。
        #[arg(long, env = "OXIHELM_BACKUP_PASSWORD", hide_env_values = true)]
        backup_password: Option<String>,
    },
    /// 从 `.oxhvault` 加密备份文件导入恢复（merge 需 -y，replace 需 -y 与 --confirm-phrase REPLACE_VAULT）。
    Import {
        /// 待导入的 `.oxhvault` 文件路径。
        input: PathBuf,
        /// 导出时设置的独立备份加密口令（推荐通过环境变量 OXIHELM_BACKUP_PASSWORD 传入）。
        #[arg(long, env = "OXIHELM_BACKUP_PASSWORD", hide_env_values = true)]
        backup_password: Option<String>,
        /// 导入模式：merge（合并）或 replace（清空现有数据表后覆盖恢复，保留本机主密码）。
        #[arg(long, value_enum, default_value = "merge")]
        mode: CliImportMode,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliImportMode {
    Merge,
    Replace,
}

impl From<CliImportMode> for VaultImportMode {
    fn from(value: CliImportMode) -> Self {
        match value {
            CliImportMode::Merge => Self::Merge,
            CliImportMode::Replace => Self::Replace,
        }
    }
}

#[derive(Debug, Subcommand)]
enum ConnAction {
    /// 列出已保存的连接摘要（不含任何明文凭证）。
    List,
    /// 新建加密连接。
    Add(ConnAddArgs),
    /// 测试指定连接连通性（支持数据库 / Redis / SSH）。
    Test {
        /// 连接名称或 ID。
        target: String,
    },
    /// 删除指定连接（需 -y 确认；生产环境须附加 --confirm-phrase）。
    Rm {
        /// 连接名称或 ID。
        target: String,
    },
}

#[derive(Debug, Args)]
struct ConnAddArgs {
    /// 连接显示名称。
    #[arg(long)]
    name: String,
    /// 连接类型。
    #[arg(long, value_enum)]
    kind: CliConnKind,
    /// 主机地址或 SQLite 文件路径。
    #[arg(long)]
    host: String,
    /// 端口号（未指定时按连接类型使用默认端口）。
    #[arg(long)]
    port: Option<u16>,
    /// 所属环境标签。
    #[arg(long, value_enum, default_value = "dev")]
    env: CliEnv,
    /// 登录用户名（可选）。
    #[arg(long = "user")]
    username: Option<String>,
    /// 默认数据库名或 Redis 库索引（可选）。
    #[arg(long = "db")]
    database: Option<String>,
    /// 敏感凭证原文（仅推荐本地测试，脚本中建议改用 --secret-env）。
    #[arg(long, conflicts_with = "secret_env")]
    secret: Option<String>,
    /// 从指定环境变量读取敏感凭证（避免明文留在命令行参数中）。
    #[arg(long, conflicts_with = "secret")]
    secret_env: Option<String>,
    /// 颜色标记（可选，如 #E06C3A）。
    #[arg(long)]
    color: Option<String>,
    /// 备注信息（可选）。
    #[arg(long)]
    notes: Option<String>,
}

#[derive(Debug, Subcommand)]
enum RedisAction {
    /// 扫描 Redis 键空间。
    Scan {
        /// 键匹配模式。
        #[arg(long, default_value = "*")]
        pattern: String,
        /// 期望扫描返回数量（上限 200）。
        #[arg(long, default_value_t = 50)]
        count: usize,
    },
    /// 执行 Redis 原生命令（受服务端风控校验）。
    Exec {
        /// 完整 Redis 命令（如 "GET user:1"）。
        command: String,
    },
}

#[derive(Debug, Subcommand)]
enum SshAction {
    /// 在远端执行单次 Shell 命令（受服务端风控校验）。
    Exec {
        /// 待执行的远程 Shell 命令。
        command: String,
    },
    /// 无代理采集远端主机资源指标。
    Metrics,
}

#[derive(Debug, Args)]
struct HttpArgs {
    /// 目标完整 URL。
    url: String,
    /// HTTP 方法。
    #[arg(short = 'X', long, default_value = "GET")]
    method: String,
    /// 请求头（格式：`Key: Value`），可重复传入。
    #[arg(short = 'H', long = "header", value_parser = parse_header_kv)]
    headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    #[arg(short = 'd', long = "data")]
    body: Option<String>,
    /// 所属环境标签（prod 非只读请求会触发 L2 红线）。
    #[arg(long, value_enum, default_value = "dev")]
    env: CliEnv,
    /// 请求名称（用于风控提示）。
    #[arg(long, default_value = "")]
    name: String,
    /// 超时毫秒数。
    #[arg(long)]
    timeout_ms: Option<u64>,
    /// 自动跟随 3xx 重定向。
    #[arg(long)]
    follow_redirects: bool,
}

#[derive(Debug, Args)]
struct BenchArgs {
    /// 目标完整 URL。
    url: String,
    /// HTTP 方法。
    #[arg(short = 'X', long, default_value = "GET")]
    method: String,
    /// 请求头（格式：`Key: Value`），可重复传入。
    #[arg(short = 'H', long = "header", value_parser = parse_header_kv)]
    headers: Vec<HttpHeader>,
    /// 请求体原文（可选）。
    #[arg(short = 'd', long = "data")]
    body: Option<String>,
    /// 并发虚拟用户数（1..=200）。
    #[arg(short = 'c', long, default_value_t = 10)]
    concurrency: u32,
    /// 目标总请求数（与 --duration 互斥，默认 100）。
    #[arg(short = 'n', long, conflicts_with = "duration")]
    requests: Option<u32>,
    /// 持续发压秒数（与 -n 互斥，上限 60）。
    #[arg(long, conflicts_with = "requests")]
    duration: Option<u32>,
    /// 递增预热秒数（默认 0）。
    #[arg(long, default_value_t = 0)]
    ramp_up: u32,
    /// 所属环境标签。
    #[arg(long, value_enum, default_value = "dev")]
    env: CliEnv,
    /// 压测任务名称。
    #[arg(long, default_value = "")]
    name: String,
    /// 单请求超时毫秒数。
    #[arg(long)]
    timeout_ms: Option<u64>,
    /// 自动跟随 3xx 重定向。
    #[arg(long)]
    follow_redirects: bool,
    /// 以中文 Markdown 报告全文输出（非 --json 模式下生效）。
    #[arg(long)]
    markdown: bool,
}

#[derive(Debug, Args)]
struct SuiteArgs {
    /// 基准接口完整 URL。
    url: String,
    /// HTTP 方法。
    #[arg(short = 'X', long, default_value = "GET")]
    method: String,
    /// 请求头（格式：`Key: Value`），可重复传入。
    #[arg(short = 'H', long = "header", value_parser = parse_header_kv)]
    headers: Vec<HttpHeader>,
    /// 请求体样本（可选）。
    #[arg(short = 'd', long = "data")]
    body: Option<String>,
    /// 所属环境标签。
    #[arg(long, value_enum, default_value = "dev")]
    env: CliEnv,
    /// 测试套件名称。
    #[arg(long, default_value = "")]
    name: String,
    /// 使用保险库中已配置的 BYOK 大模型生成用例（需解锁保险库）。
    #[arg(long)]
    ai: bool,
    /// 单用例超时毫秒数。
    #[arg(long)]
    timeout_ms: Option<u64>,
    /// 自动跟随 3xx 重定向。
    #[arg(long)]
    follow_redirects: bool,
    /// 以中文 Markdown 报告全文输出（非 --json 模式下生效）。
    #[arg(long)]
    markdown: bool,
}

#[derive(Debug, Subcommand)]
enum ToolboxAction {
    /// 扫描本机当前监听 TCP 端口及进程信息。
    Ports {
        /// 仅筛选指定端口号。
        #[arg(long)]
        port: Option<u16>,
        /// 按进程名或地址关键字过滤。
        #[arg(long)]
        query: Option<String>,
    },
    /// 输出已加密保存的 2FA TOTP 当前动态口令（需解锁保险库，绝不输出密钥）。
    Totp,
    /// 计算文本的 SHA-1 / SHA-256 / SHA-512 哈希摘要。
    Hash {
        /// 待计算摘要的输入文本。
        text: String,
    },
    /// 离线解码 JWT 令牌结构与过期时间。
    Jwt {
        /// 待解码的 JWT 字符串。
        token: String,
    },
    /// 使用系统安全随机源生成强密码。
    Pwd {
        /// 单个密码长度（6..=128）。
        #[arg(long, default_value_t = 16)]
        length: usize,
        /// 生成数量（1..=20）。
        #[arg(long, default_value_t = 1)]
        count: usize,
        /// 不包含大写字母。
        #[arg(long)]
        no_upper: bool,
        /// 不包含小写字母。
        #[arg(long)]
        no_lower: bool,
        /// 不包含数字。
        #[arg(long)]
        no_digits: bool,
        /// 不包含特殊符号。
        #[arg(long)]
        no_symbols: bool,
    },
    /// 批量生成 UUID v4。
    Uuid {
        /// 生成数量（1..=100）。
        #[arg(long, default_value_t = 1)]
        count: usize,
    },
    /// 执行 DNS 解析与 TCP 端口连通性探测。
    Tcp {
        /// 目标主机名或 IP。
        host: String,
        /// 目标端口号。
        port: u16,
        /// 超时毫秒数。
        #[arg(long, default_value_t = 3000)]
        timeout_ms: u64,
    },
}

#[derive(Debug, Subcommand)]
enum DockerAction {
    /// 获取本地 Docker 引擎连通性与资源概览。
    Overview,
    /// 列出本地 Docker 容器。
    Ps {
        /// 包含已停止的容器。
        #[arg(short = 'a', long)]
        all: bool,
        /// 按名称或镜像过滤。
        #[arg(long)]
        query: Option<String>,
    },
    /// 列出本地 Docker 镜像。
    Images {
        /// 按标签或 ID 过滤。
        #[arg(long)]
        query: Option<String>,
    },
    /// 拉取指定容器最近日志（只读操作）。
    Logs {
        /// 容器 ID 或名称。
        container_id: String,
        /// 拉取末尾行数（默认 200）。
        #[arg(long, default_value_t = 200)]
        tail: usize,
        /// 显示 RFC3339 时间戳。
        #[arg(long)]
        timestamps: bool,
    },
}

#[derive(Debug, Subcommand)]
enum RuntimeAction {
    /// 并发静默扫描本机 12 类常见开发运行环境。
    Env,
    /// 列出内置快捷服务模板。
    Templates,
    /// 列出已配置的本地托管服务及其实时状态。
    List,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliEnv {
    Dev,
    Test,
    Staging,
    Prod,
}

impl From<CliEnv> for EnvironmentTag {
    fn from(value: CliEnv) -> Self {
        match value {
            CliEnv::Dev => Self::Dev,
            CliEnv::Test => Self::Test,
            CliEnv::Staging => Self::Staging,
            CliEnv::Prod => Self::Prod,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliConnKind {
    Mysql,
    Mariadb,
    Sqlite,
    Redis,
    Postgres,
    Mongodb,
    Clickhouse,
    Sqlserver,
    Oracle,
    Ssh,
    #[value(alias = "ssh_tunnel")]
    SshTunnel,
    Rdp,
    Telnet,
    Serial,
    #[value(alias = "http_env")]
    HttpEnv,
}

impl CliConnKind {
    fn into_kind(self) -> ConnectionKind {
        match self {
            Self::Mysql => ConnectionKind::Mysql,
            Self::Mariadb => ConnectionKind::Mariadb,
            Self::Sqlite => ConnectionKind::Sqlite,
            Self::Redis => ConnectionKind::Redis,
            Self::Postgres => ConnectionKind::Postgres,
            Self::Mongodb => ConnectionKind::Mongodb,
            Self::Clickhouse => ConnectionKind::Clickhouse,
            Self::Sqlserver => ConnectionKind::Sqlserver,
            Self::Oracle => ConnectionKind::Oracle,
            Self::Ssh => ConnectionKind::Ssh,
            Self::SshTunnel => ConnectionKind::SshTunnel,
            Self::Rdp => ConnectionKind::Rdp,
            Self::Telnet => ConnectionKind::Telnet,
            Self::Serial => ConnectionKind::Serial,
            Self::HttpEnv => ConnectionKind::HttpEnv,
        }
    }

    fn default_port(self) -> u16 {
        match self {
            Self::Mysql | Self::Mariadb => 3306,
            Self::Sqlite | Self::Serial => 0,
            Self::Redis => 6379,
            Self::Postgres => 5432,
            Self::Mongodb => 27017,
            Self::Clickhouse => 8123,
            Self::Sqlserver => 1433,
            Self::Oracle => 1521,
            Self::Ssh | Self::SshTunnel => 22,
            Self::Rdp => 3389,
            Self::Telnet => 23,
            Self::HttpEnv => 443,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliRiskDomain {
    Sql,
    Shell,
    Redis,
    Http,
}

impl From<CliRiskDomain> for ActionDomain {
    fn from(value: CliRiskDomain) -> Self {
        match value {
            CliRiskDomain::Sql => Self::Sql,
            CliRiskDomain::Shell => Self::Shell,
            CliRiskDomain::Redis => Self::Redis,
            CliRiskDomain::Http => Self::Http,
        }
    }
}

/// 将领域错误映射为 `(退出码, 中文错误消息)`，风控拦截固定返回退出码 `2`。
fn map_err(err: OxiError) -> (i32, String) {
    match err {
        OxiError::RiskBlocked(_) => (2, err.to_string()),
        other => (1, other.to_string()),
    }
}

/// 按全局 `--data-dir` 打开共享内核实例。
fn open_core(data_dir: Option<&PathBuf>) -> Result<OxiHelmCore, (i32, String)> {
    match data_dir {
        Some(dir) => OxiHelmCore::open_at(dir).map_err(map_err),
        None => OxiHelmCore::open_default().map_err(map_err),
    }
}

/// 确保保险库已初始化且已解锁（仅访问加密凭证的命令调用）。
fn unlock_if_needed(core: &OxiHelmCore, password: Option<&str>) -> Result<(), (i32, String)> {
    let status = core.vault_status().map_err(map_err)?;
    if !status.initialized {
        return Err((
            1,
            "安全保险库尚未初始化，请先通过 `oxh vault init`（配合 --password 或 OXIHELM_VAULT_PASSWORD）初始化"
                .to_string(),
        ));
    }
    if status.unlocked {
        return Ok(());
    }
    let Some(pw) = password.filter(|s| !s.is_empty()) else {
        return Err((
            1,
            "安全保险库当前已锁定，请通过 --password 或环境变量 OXIHELM_VAULT_PASSWORD 提供主密码"
                .to_string(),
        ));
    };
    core.vault_unlock(pw).map_err(map_err)?;
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli).await {
        Ok(code) => ExitCode::from(code),
        Err((code, msg)) => {
            eprintln!("错误：{msg}");
            ExitCode::from(code.clamp(1, 255) as u8)
        }
    }
}

async fn run(cli: Cli) -> Result<u8, (i32, String)> {
    let core = open_core(cli.data_dir.as_ref())?;
    let json_mode = cli.json;

    match cli.command {
        Commands::Overview => {
            let overview = core.overview().map_err(map_err)?;
            if json_mode {
                print_json(&overview)?;
            } else {
                println!("{} v{}", overview.app_name, overview.version);
                println!(
                    "保险库：{} / {}（{} 个连接）",
                    if overview.vault.initialized {
                        "已初始化"
                    } else {
                        "未初始化"
                    },
                    if overview.vault.unlocked {
                        "已解锁"
                    } else {
                        "已锁定"
                    },
                    overview.vault.connection_count
                );
                println!("数据目录：{}", overview.vault.data_dir);
                println!();
                let rows = overview
                    .modules
                    .iter()
                    .map(|m| {
                        vec![
                            m.id.clone(),
                            m.category.clone(),
                            if m.ready { "就绪" } else { "规划中" }.to_string(),
                            m.name.clone(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["ID", "分组", "状态", "模块"], &rows);
            }
            Ok(0)
        }

        Commands::Vault { action } => handle_vault(
            &core,
            action,
            cli.password.as_deref(),
            cli.yes,
            cli.confirm_phrase.as_deref(),
            json_mode,
        ),
        Commands::Conn { action } => {
            handle_conn(
                &core,
                action,
                cli.password.as_deref(),
                cli.yes,
                cli.confirm_phrase.as_deref(),
                json_mode,
            )
            .await
        }

        Commands::Sql {
            target,
            sql,
            database,
        } => {
            unlock_if_needed(&core, cli.password.as_deref())?;
            let conn = resolve_connection(&core, &target).map_err(map_err)?;
            if !matches!(
                conn.kind,
                ConnectionKind::Mysql
                    | ConnectionKind::Mariadb
                    | ConnectionKind::Postgres
                    | ConnectionKind::Sqlite
            ) {
                return Err((
                    1,
                    format!(
                        "连接 `{}` 类型为 {:?}，不支持 SQL 执行",
                        conn.name, conn.kind
                    ),
                ));
            }
            let result = core
                .db_execute_query(DbQueryInput {
                    connection_id: conn.id,
                    database,
                    sql,
                    confirmed: cli.yes,
                    confirm_phrase: cli.confirm_phrase,
                })
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&result)?;
            } else if !result.columns.is_empty() {
                let headers: Vec<&str> = result.columns.iter().map(String::as_str).collect();
                let rows = result
                    .rows
                    .iter()
                    .map(|r| r.iter().map(format_json_cell).collect())
                    .collect::<Vec<_>>();
                print_table(&headers, &rows);
                println!(
                    "\n返回 {} 行{}，耗时 {} ms",
                    result.rows.len(),
                    if result.truncated {
                        "（已截断）"
                    } else {
                        ""
                    },
                    result.elapsed_ms
                );
            } else {
                println!(
                    "{}（影响 {} 行，耗时 {} ms）",
                    result.message, result.affected_rows, result.elapsed_ms
                );
            }
            Ok(0)
        }

        Commands::Schema { target } => {
            unlock_if_needed(&core, cli.password.as_deref())?;
            let conn = resolve_connection(&core, &target).map_err(map_err)?;
            let tree = core.db_schema_tree(&conn.id).await.map_err(map_err)?;
            if json_mode {
                print_json(&tree)?;
            } else {
                let mut rows = Vec::new();
                for db in &tree.databases {
                    for tbl in &db.tables {
                        rows.push(vec![
                            db.name.clone(),
                            tbl.name.clone(),
                            tbl.table_type.clone(),
                            tbl.row_estimate
                                .map(|n| n.to_string())
                                .unwrap_or_else(|| "—".to_string()),
                            tbl.comment.clone().unwrap_or_else(|| "—".to_string()),
                        ]);
                    }
                }
                print_table(&["数据库", "对象名", "类型", "估算行数", "注释"], &rows);
            }
            Ok(0)
        }

        Commands::Redis { target, action } => {
            unlock_if_needed(&core, cli.password.as_deref())?;
            let conn = resolve_connection(&core, &target).map_err(map_err)?;
            if conn.kind != ConnectionKind::Redis {
                return Err((1, format!("连接 `{}` 不是 Redis 类型", conn.name)));
            }
            match action {
                RedisAction::Scan { pattern, count } => {
                    let entries = core
                        .redis_scan_keys(RedisScanInput {
                            connection_id: conn.id,
                            pattern,
                            count,
                            db: None,
                        })
                        .await
                        .map_err(map_err)?;
                    if json_mode {
                        print_json(&entries)?;
                    } else {
                        let rows = entries
                            .iter()
                            .map(|k| {
                                vec![k.key.clone(), k.key_type.clone(), k.ttl_secs.to_string()]
                            })
                            .collect::<Vec<_>>();
                        print_table(&["键名", "类型", "TTL(秒)"], &rows);
                    }
                }
                RedisAction::Exec { command } => {
                    let res = core
                        .redis_execute_command(RedisCommandInput {
                            connection_id: conn.id,
                            command,
                            confirmed: cli.yes,
                            confirm_phrase: cli.confirm_phrase,
                            db: None,
                        })
                        .await
                        .map_err(map_err)?;
                    if json_mode {
                        print_json(&res)?;
                    } else {
                        println!("{}", format_json_cell(&res.output));
                        println!("耗时 {} ms", res.elapsed_ms);
                    }
                }
            }
            Ok(0)
        }

        Commands::Ssh { target, action } => {
            unlock_if_needed(&core, cli.password.as_deref())?;
            let conn = resolve_connection(&core, &target).map_err(map_err)?;
            if !matches!(conn.kind, ConnectionKind::Ssh | ConnectionKind::SshTunnel) {
                return Err((1, format!("连接 `{}` 不是 SSH 类型", conn.name)));
            }
            match action {
                SshAction::Exec { command } => {
                    let res = core
                        .ssh_exec_command(SshExecInput {
                            connection_id: conn.id,
                            command,
                            confirmed: cli.yes,
                            confirm_phrase: cli.confirm_phrase,
                        })
                        .await
                        .map_err(map_err)?;
                    if json_mode {
                        print_json(&res)?;
                    } else {
                        if !res.stdout.is_empty() {
                            print!("{}", res.stdout);
                            if !res.stdout.ends_with('\n') {
                                println!();
                            }
                        }
                        if !res.stderr.is_empty() {
                            eprint!("{}", res.stderr);
                            if !res.stderr.ends_with('\n') {
                                eprintln!();
                            }
                        }
                    }
                    let exit = if res.exit_code == 0 {
                        0
                    } else {
                        res.exit_code.clamp(1, 255) as u8
                    };
                    return Ok(exit);
                }
                SshAction::Metrics => {
                    let m = core.ssh_host_metrics(&conn.id).await.map_err(map_err)?;
                    if json_mode {
                        print_json(&m)?;
                    } else {
                        let rows = vec![
                            vec!["主机名".to_string(), m.hostname],
                            vec!["内核".to_string(), m.kernel],
                            vec!["运行时长".to_string(), m.uptime],
                            vec!["平均负载".to_string(), m.load_avg],
                            vec!["CPU 核心".to_string(), m.cpu_cores.to_string()],
                            vec![
                                "内存".to_string(),
                                format!("{} / {} MB", m.mem_used_mb, m.mem_total_mb),
                            ],
                            vec!["根分区磁盘".to_string(), m.disk_summary],
                        ];
                        print_table(&["指标", "当前值"], &rows);
                    }
                }
            }
            Ok(0)
        }

        Commands::Http(args) => {
            let res = core
                .http_send_request(HttpRequestInput {
                    id: None,
                    name: args.name,
                    method: args.method,
                    url: args.url,
                    headers: args.headers,
                    body: args.body,
                    timeout_ms: args.timeout_ms,
                    follow_redirects: args.follow_redirects,
                    env: args.env.into(),
                    confirmed: cli.yes,
                    confirm_phrase: cli.confirm_phrase,
                })
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&res)?;
            } else {
                println!(
                    "HTTP {} {} | {} ms | {} B",
                    res.status, res.status_text, res.elapsed_ms, res.size_bytes
                );
                if !res.body.is_empty() {
                    println!("{}", res.body);
                }
            }
            Ok(0)
        }

        Commands::Bench(args) => {
            let (mode, total_requests, duration_secs) = match args.duration {
                Some(secs) => (LoadTestMode::DurationSecs, None, Some(secs)),
                None => (
                    LoadTestMode::TotalRequests,
                    Some(args.requests.unwrap_or(100)),
                    None,
                ),
            };
            let res = core
                .test_run_load_test(LoadTestInput {
                    name: args.name,
                    method: args.method,
                    url: args.url,
                    headers: args.headers,
                    body: args.body,
                    mode,
                    concurrency: args.concurrency,
                    total_requests,
                    duration_secs,
                    ramp_up_secs: Some(args.ramp_up),
                    timeout_ms: args.timeout_ms,
                    follow_redirects: args.follow_redirects,
                    env: args.env.into(),
                    confirmed: cli.yes,
                    confirm_phrase: cli.confirm_phrase,
                })
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&res)?;
            } else if args.markdown {
                println!("{}", res.markdown_report);
            } else {
                let rows = vec![
                    vec!["总请求数".to_string(), res.total_requests.to_string()],
                    vec![
                        "成功 / 失败".to_string(),
                        format!(
                            "{} / {} ({:.2}%)",
                            res.success_count, res.error_count, res.success_rate_pct
                        ),
                    ],
                    vec!["吞吐率 (QPS)".to_string(), format!("{:.2}", res.qps)],
                    vec!["总耗时".to_string(), format!("{} ms", res.elapsed_ms)],
                    vec![
                        "延迟 AVG/P50/P95/P99".to_string(),
                        format!(
                            "{:.2} / {:.2} / {:.2} / {:.2} ms",
                            res.avg_ms, res.p50_ms, res.p95_ms, res.p99_ms
                        ),
                    ],
                ];
                print_table(&["指标", "结果"], &rows);
            }
            Ok(0)
        }

        Commands::Suite(args) => {
            if args.ai {
                unlock_if_needed(&core, cli.password.as_deref())?;
            }
            let suite_name = if args.name.trim().is_empty() {
                format!("CLI 用例套件 - {}", args.url.trim())
            } else {
                args.name.trim().to_string()
            };
            let generated = core
                .test_generate_cases(GenerateTestCasesInput {
                    name: suite_name.clone(),
                    method: args.method,
                    url: args.url,
                    headers: args.headers,
                    body: args.body,
                    sample_response_status: None,
                    sample_response_body: None,
                    use_ai: args.ai,
                })
                .await
                .map_err(map_err)?;
            let run_res = core
                .test_run_suite(RunTestSuiteInput {
                    suite_name,
                    cases: generated.cases,
                    timeout_ms: args.timeout_ms,
                    follow_redirects: args.follow_redirects,
                    env: args.env.into(),
                    confirmed: cli.yes,
                    confirm_phrase: cli.confirm_phrase,
                })
                .await
                .map_err(map_err)?;
            if json_mode {
                print_json(&run_res)?;
            } else if args.markdown {
                println!("{}", run_res.markdown_report);
            } else {
                let rows = run_res
                    .results
                    .iter()
                    .map(|c| {
                        vec![
                            if c.passed { "通过" } else { "失败" }.to_string(),
                            c.status.to_string(),
                            format!("{} ms", c.elapsed_ms),
                            c.case_name.clone(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(&["结果", "状态码", "耗时", "用例名称"], &rows);
                println!(
                    "\n总计 {} 条，通过 {}，失败 {}，通过率 {:.1}%",
                    run_res.total_cases,
                    run_res.passed_cases,
                    run_res.failed_cases,
                    run_res.pass_rate_pct
                );
            }
            Ok(0)
        }

        Commands::Risk {
            domain,
            command,
            env,
            target,
            fail_on_l2,
        } => {
            let assessment = core.assess_risk(RiskAssessInput {
                domain: domain.into(),
                command,
                env: env.into(),
                target_name: target,
            });
            if json_mode {
                print_json(&assessment)?;
            } else {
                println!("风险等级：{}", format_risk_level_cn(assessment.level));
                println!("结论：{}", assessment.summary);
                if let Some(phrase) = &assessment.required_confirm_phrase {
                    println!("所需确认口令：{phrase}");
                }
                if !assessment.detected_actions.is_empty() {
                    println!("识别动作：{}", assessment.detected_actions.join(", "));
                }
                for reason in &assessment.reasons {
                    println!("  - {reason}");
                }
            }
            if fail_on_l2 && assessment.level == RiskLevel::L2Destructive {
                if !json_mode {
                    eprintln!("风控门禁拦截：命中 L2 高危操作（退出码 2）");
                }
                return Ok(2);
            }
            Ok(0)
        }

        Commands::Toolbox { action } => {
            handle_toolbox(&core, action, cli.password.as_deref(), json_mode).await
        }
        Commands::Docker { action } => handle_docker(&core, action, json_mode).await,
        Commands::Runtime { action } => handle_runtime(&core, action, json_mode).await,
        Commands::Audit { limit } => {
            unlock_if_needed(&core, cli.password.as_deref())?;
            let logs = core.audit_list_logs(limit).map_err(map_err)?;
            if json_mode {
                print_json(&logs)?;
            } else {
                let rows = logs
                    .iter()
                    .map(|l| {
                        vec![
                            l.timestamp.format("%Y-%m-%d %H:%M:%S").to_string(),
                            l.domain.clone(),
                            format_risk_level_cn(l.risk_level).to_string(),
                            if l.allowed { "放行" } else { "拦截" }.to_string(),
                            l.target.clone(),
                            l.command_preview.clone(),
                        ]
                    })
                    .collect::<Vec<_>>();
                print_table(
                    &["时间(UTC)", "领域", "等级", "结果", "目标", "摘要"],
                    &rows,
                );
            }
            Ok(0)
        }
    }
}

fn handle_vault(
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

async fn handle_conn(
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
            let summary = core
                .save_connection(SaveConnectionInput {
                    id: None,
                    name: args.name,
                    kind: args.kind.into_kind(),
                    env: args.env.into(),
                    host: args.host,
                    port,
                    username: args.username,
                    database: args.database,
                    color: args.color,
                    notes: args.notes,
                    ssh_tunnel_connection_id: None,
                    ssl_mode: None,
                    secret_payload,
                    read_only: false,
                    ssl_ca_pem: None,
                    ssl_cert_pem: None,
                    ssl_key_pem: None,
                })
                .map_err(map_err)?;
            if json_mode {
                print_json(&summary)?;
            } else {
                println!(
                    "已加密保存连接：{}（ID：{}，类型：{:?}）",
                    summary.name, summary.id, summary.kind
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

async fn handle_toolbox(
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

async fn handle_docker(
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

async fn handle_runtime(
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
