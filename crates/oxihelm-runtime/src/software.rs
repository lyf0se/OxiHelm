//! 39 款本地开发软件与服务目录管理、并发静默探测、安装目录持久化、安全安装与配置读写。
//!
//! 安全边界：
//! - Windows 下所有子进程均附加 `CREATE_NO_WINDOW`（`0x0800_0000`），绝不闪窗或抢占焦点；
//! - 安装与官网跳转严格校验白名单 `software_id`，绝不拼接 shell 执行任意字符串；
//! - 配置文件读写路径完全由 Rust 按 `software_id` 固定映射，拒绝任意外部路径穿越。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use oxihelm_types::{
    ConnectionKind, ManagedServiceStatus, OxiError, OxiResult, SoftwareCatalogItem,
    SoftwareConfigFile, SoftwareInstallDirInfo, SoftwareInstallResult, SoftwareInstallTaskState,
    SoftwareLogsResult, SoftwareVersionOption,
};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::{broadcast, watch};
use tokio::task::JoinSet;

/// 单项环境探测超时时间。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// 软件包管理器真实安装最大超时时间。
const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);
/// 流式下载单分片空闲超时时间。
const DOWNLOAD_CHUNK_TIMEOUT: Duration = Duration::from_secs(45);
/// 下载进度事件节流间隔（毫秒）。
const PROGRESS_EMIT_INTERVAL_MS: u128 = 200;

/// WinGet 退出码：未找到可用升级（说明本机已安装且已是最新可用版本）。
const WINGET_NO_APPLICABLE_UPGRADE: i32 = 0x8A15_002B_u32 as i32; // -1978335189
/// WinGet 退出码：目标软件已安装。
const WINGET_ALREADY_INSTALLED: i32 = 0x8A15_0061_u32 as i32; // -1978335135

/// 软件安装目录与已安装版本路径设置文件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SoftServicesSettings {
    install_dir: Option<String>,
    /// 受管自定义安装路径映射：`software_id -> clean_ver -> install_dir`。
    #[serde(default)]
    installed_versions: HashMap<String, HashMap<String, String>>,
    /// 当前激活为全局默认 PATH 的语言运行时版本：`software_id -> clean_ver`。
    #[serde(default)]
    active_versions: HashMap<String, String>,
}

/// 配置文件定位方式。
#[derive(Clone, Copy)]
enum ConfigLocator {
    None,
    /// 用户主目录相对路径（如 `.gitconfig`、`.claude/settings.json`）。
    Home {
        rel: &'static str,
        lang: &'static str,
        template: &'static str,
    },
    /// 当前安装目录下 `<install_dir>/<software_id>/<rel>`。
    InstallDir {
        rel: &'static str,
        lang: &'static str,
        template: &'static str,
    },
}

/// 静态版本备选定义。
struct VersionSpec {
    version: &'static str,
    label: &'static str,
    package_version: Option<&'static str>,
}

/// 静态软件目录元数据。
struct SoftwareSpec {
    id: &'static str,
    name: &'static str,
    category: &'static str,
    description: &'static str,
    homepage: &'static str,
    kind: &'static str,
    latest_version: &'static str,
    bins: &'static [&'static str],
    version_args: &'static [&'static str],
    #[allow(dead_code)]
    winget_id: Option<&'static str>,
    npm_pkg: Option<&'static str>,
    pip_pkg: Option<&'static str>,
    #[allow(dead_code)]
    brew_formula: Option<&'static str>,
    docker_command: Option<&'static str>,
    default_port: Option<u16>,
    connect_kind: Option<ConnectionKind>,
    config: ConfigLocator,
    versions: &'static [VersionSpec],
}

const SOFTWARE_SPECS: &[SoftwareSpec] = &[
    // ==================== Web 服务器（6） ====================
    SoftwareSpec {
        id: "apache",
        name: "Apache",
        category: "Web 服务器",
        description: "经典开源 Apache HTTP 服务器（httpd）",
        homepage: "https://httpd.apache.org/",
        kind: "server",
        latest_version: "v2.4.72",
        bins: &["httpd", "apache2"],
        version_args: &["-v"],
        winget_id: Some("ApacheLounge.httpd"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("httpd"),
        docker_command: Some("docker run -d --name oxi-apache -p 8081:80 httpd:2.4-alpine"),
        default_port: Some(8081),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "conf/httpd.conf",
            lang: "ini",
            template: "# OxiHelm Apache 配置示例\nListen 8081\nServerName 127.0.0.1:8081\n",
        },
        versions: &[
            VersionSpec { version: "v2.4.72", label: "2.4.72（推荐）", package_version: Some("2.4.72") },
        ],
    },
    SoftwareSpec {
        id: "caddy",
        name: "Caddy",
        category: "Web 服务器",
        description: "自带自动 HTTPS 的现代 Web 服务器",
        homepage: "https://caddyserver.com/",
        kind: "server",
        latest_version: "v2.10.0",
        bins: &["caddy"],
        version_args: &["version"],
        winget_id: Some("CaddyServer.Caddy"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("caddy"),
        docker_command: Some("docker run -d --name oxi-caddy -p 8082:80 caddy:2-alpine"),
        default_port: Some(8082),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "Caddyfile",
            lang: "ini",
            template: ":8082 {\n  respond \"Hello from OxiHelm Caddy\"\n}\n",
        },
        versions: &[
            VersionSpec { version: "v2.10.0", label: "2.10.0（推荐）", package_version: Some("2.10.0") },
            VersionSpec { version: "v2.9.1", label: "2.9.1（稳定）", package_version: Some("2.9.1") },
        ],
    },
    SoftwareSpec {
        id: "frankenphp",
        name: "FrankenPHP",
        category: "Web 服务器",
        description: "基于 Caddy 的现代化高性能 PHP 应用服务器",
        homepage: "https://frankenphp.dev/",
        kind: "server",
        latest_version: "v1.14.1",
        bins: &["frankenphp"],
        version_args: &["version"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("dunglas/frankenphp/frankenphp"),
        docker_command: Some("docker run -d --name oxi-frankenphp -p 8083:80 dunglas/frankenphp:1-alpine"),
        default_port: Some(8083),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "Caddyfile",
            lang: "ini",
            template: ":8083 {\n  php_server\n}\n",
        },
        versions: &[
            VersionSpec { version: "v1.14.1", label: "1.14.1（推荐）", package_version: None },
            VersionSpec { version: "v1.4.4", label: "1.4.4（稳定）", package_version: Some("1.4.4") },
        ],
    },
    SoftwareSpec {
        id: "http-serve",
        name: "Http Serve",
        category: "Web 服务器",
        description: "轻量本地静态文件 HTTP 服务器（miniserve :8089）",
        homepage: "https://github.com/svenstaro/miniserve",
        kind: "server",
        latest_version: "v0.29.0",
        bins: &["miniserve"],
        version_args: &["--version"],
        winget_id: Some("svenstaro.miniserve"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("miniserve"),
        docker_command: Some("docker run -d --name oxi-miniserve -p 8089:8080 svenstaro/miniserve"),
        default_port: Some(8089),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "miniserve.env",
            lang: "ini",
            template: "# Http Serve (miniserve) 运行配置\nMINISERVE_PORT=8089\nMINISERVE_DIR=.\n",
        },
        versions: &[
            VersionSpec { version: "v0.29.0", label: "0.29.0（推荐）", package_version: None },
            VersionSpec { version: "v0.28.0", label: "0.28.0（稳定）", package_version: Some("0.28.0") },
        ],
    },
    SoftwareSpec {
        id: "nginx",
        name: "Nginx",
        category: "Web 服务器",
        description: "高性能 HTTP 与反向代理服务器",
        homepage: "https://nginx.org/",
        kind: "server",
        latest_version: "v1.28.0",
        bins: &["nginx"],
        version_args: &["-v"],
        winget_id: Some("nginxinc.nginx"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("nginx"),
        docker_command: Some("docker run -d --name oxi-nginx -p 8080:80 nginx:alpine"),
        default_port: Some(8080),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "conf/nginx.conf",
            lang: "ini",
            template: "worker_processes 1;\nevents {\n  worker_connections 1024;\n}\nhttp {\n  server {\n    listen 8080;\n    server_name localhost;\n    location / {\n      return 200 'OxiHelm Nginx Ready';\n    }\n  }\n}\n",
        },
        versions: &[
            VersionSpec { version: "v1.28.0", label: "1.28.0（推荐）", package_version: Some("1.28.0") },
            VersionSpec { version: "v1.27.5", label: "1.27.5（主线）", package_version: Some("1.27.5") },
            VersionSpec { version: "v1.26.3", label: "1.26.3（稳定）", package_version: Some("1.26.3") },
        ],
    },
    SoftwareSpec {
        id: "tomcat",
        name: "Tomcat",
        category: "Web 服务器",
        description: "Apache Java Servlet 与 JSP 容器",
        homepage: "https://tomcat.apache.org/",
        kind: "server",
        latest_version: "v10.1.39",
        bins: &["catalina", "catalina.bat"],
        version_args: &["version"],
        winget_id: Some("Apache.Tomcat.10"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("tomcat"),
        docker_command: Some("docker run -d --name oxi-tomcat -p 8084:8080 tomcat:11-jdk21"),
        default_port: Some(8084),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "conf/server.xml",
            lang: "xml",
            template: "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Server port=\"8005\" shutdown=\"SHUTDOWN\">\n  <Service name=\"Catalina\">\n    <Connector port=\"8084\" protocol=\"HTTP/1.1\" />\n  </Service>\n</Server>\n",
        },
        versions: &[
            VersionSpec { version: "v10.1.39", label: "10.1.39（推荐）", package_version: Some("10.1.39") },
        ],
    },

    // ==================== 数据库服务器（6） ====================
    SoftwareSpec {
        id: "mysql",
        name: "MySQL",
        category: "数据库服务器",
        description: "开源关系型数据库管理系统",
        homepage: "https://www.mysql.com/",
        kind: "server",
        latest_version: "v8.4.4",
        bins: &["mysqld", "mysql"],
        version_args: &["--version"],
        winget_id: Some("Oracle.MySQL"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("mysql"),
        docker_command: Some("docker run -d --name oxi-mysql -p 3306:3306 -e MYSQL_ROOT_PASSWORD=<你的密码> mysql:8.4"),
        default_port: Some(3306),
        connect_kind: Some(ConnectionKind::Mysql),
        config: ConfigLocator::InstallDir {
            rel: "my.ini",
            lang: "ini",
            template: "[mysqld]\nport=3306\ncharacter-set-server=utf8mb4\ncollation-server=utf8mb4_unicode_ci\n",
        },
        versions: &[
            VersionSpec { version: "v8.4.4", label: "8.4.4（LTS 推荐）", package_version: Some("8.4.4") },
            VersionSpec { version: "v8.0.45", label: "8.0.45（经典）", package_version: Some("8.0.45") },
            VersionSpec { version: "v8.0.40", label: "8.0.40（归档）", package_version: Some("8.0.40") },
        ],
    },
    SoftwareSpec {
        id: "mariadb",
        name: "MariaDB",
        category: "数据库服务器",
        description: "MySQL 社区分支关系型数据库",
        homepage: "https://mariadb.org/",
        kind: "server",
        latest_version: "v11.7.2",
        bins: &["mariadbd", "mariadb"],
        version_args: &["--version"],
        winget_id: Some("MariaDB.Server"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("mariadb"),
        docker_command: Some("docker run -d --name oxi-mariadb -p 3307:3306 -e MARIADB_ROOT_PASSWORD=<你的密码> mariadb:11"),
        default_port: Some(3307),
        connect_kind: Some(ConnectionKind::Mariadb),
        config: ConfigLocator::InstallDir {
            rel: "my.ini",
            lang: "ini",
            template: "[mysqld]\nport=3307\ncharacter-set-server=utf8mb4\n",
        },
        versions: &[
            VersionSpec { version: "v11.7.2", label: "11.7.2（推荐）", package_version: Some("11.7.2") },
            VersionSpec { version: "v11.4.5", label: "11.4.5（LTS）", package_version: Some("11.4.5") },
        ],
    },
    SoftwareSpec {
        id: "postgresql",
        name: "PostgreSQL",
        category: "数据库服务器",
        description: "功能强大的开源对象关系型数据库",
        homepage: "https://www.postgresql.org/",
        kind: "server",
        latest_version: "v17.4",
        bins: &["postgres", "psql"],
        version_args: &["--version"],
        winget_id: Some("PostgreSQL.PostgreSQL.17"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("postgresql@17"),
        docker_command: Some("docker run -d --name oxi-postgres -p 5432:5432 -e POSTGRES_PASSWORD=<你的密码> postgres:18"),
        default_port: Some(5432),
        connect_kind: Some(ConnectionKind::Postgres),
        config: ConfigLocator::InstallDir {
            rel: "postgresql.conf",
            lang: "ini",
            template: "listen_addresses = '127.0.0.1'\nport = 5432\nmax_connections = 100\n",
        },
        versions: &[
            VersionSpec { version: "v17.4", label: "17.4（推荐）", package_version: Some("17.4") },
            VersionSpec { version: "v16.8", label: "16.8（稳定）", package_version: Some("16.8") },
        ],
    },
    SoftwareSpec {
        id: "mongodb",
        name: "MongoDB",
        category: "数据库服务器",
        description: "流行开源文档型 NoSQL 数据库",
        homepage: "https://www.mongodb.com/",
        kind: "server",
        latest_version: "v8.0.6",
        bins: &["mongod", "mongosh"],
        version_args: &["--version"],
        winget_id: Some("MongoDB.Server"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("mongodb/brew/mongodb-community"),
        docker_command: Some("docker run -d --name oxi-mongo -p 27017:27017 mongo:8"),
        default_port: Some(27017),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "mongod.cfg",
            lang: "yaml",
            template: "net:\n  bindIp: 127.0.0.1\n  port: 27017\n",
        },
        versions: &[
            VersionSpec { version: "v8.0.6", label: "8.0.6（推荐）", package_version: Some("8.0.6") },
            VersionSpec { version: "v7.0.18", label: "7.0.18（稳定）", package_version: Some("7.0.18") },
        ],
    },
    SoftwareSpec {
        id: "neo4j",
        name: "Neo4j",
        category: "数据库服务器",
        description: "高性能原生图数据库（HTTP :7474 / Bolt :7687）",
        homepage: "https://neo4j.com/",
        kind: "server",
        latest_version: "v5.26.4",
        bins: &["neo4j"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("neo4j"),
        docker_command: Some("docker run -d --name oxi-neo4j -p 7474:7474 -p 7687:7687 -e NEO4J_AUTH=neo4j/<你的密码> neo4j:5"),
        default_port: Some(7474),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "neo4j.conf",
            lang: "ini",
            template: "server.http.listen_address=127.0.0.1:7474\nserver.bolt.listen_address=127.0.0.1:7687\n",
        },
        versions: &[
            VersionSpec { version: "v5.26.4", label: "5.26.4（LTS 推荐）", package_version: Some("5.26.4") },
        ],
    },
    SoftwareSpec {
        id: "qdrant",
        name: "Qdrant",
        category: "数据库服务器",
        description: "AI 应用专用高性能向量搜索引擎（:6333）",
        homepage: "https://qdrant.tech/",
        kind: "server",
        latest_version: "v1.13.6",
        bins: &["qdrant"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("qdrant"),
        docker_command: Some("docker run -d --name oxi-qdrant -p 6333:6333 qdrant/qdrant:latest"),
        default_port: Some(6333),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "config.yaml",
            lang: "yaml",
            template: "service:\n  host: 127.0.0.1\n  http_port: 6333\n  grpc_port: 6334\n",
        },
        versions: &[
            VersionSpec { version: "v1.13.6", label: "1.13.6（推荐）", package_version: Some("1.13.6") },
            VersionSpec { version: "v1.13.4", label: "1.13.4（稳定）", package_version: Some("1.13.4") },
        ],
    },

    // ==================== 缓存 & 消息队列（3） ====================
    SoftwareSpec {
        id: "redis",
        name: "Redis",
        category: "缓存 & 消息队列",
        description: "高性能内存键值数据库与缓存",
        homepage: "https://redis.io/",
        kind: "server",
        latest_version: "v7.4.2",
        bins: &["redis-server", "redis-cli"],
        version_args: &["--version"],
        winget_id: Some("Redis.Redis"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("redis"),
        docker_command: Some("docker run -d --name oxi-redis -p 6379:6379 redis:8 redis-server --requirepass <你的密码>"),
        default_port: Some(6379),
        connect_kind: Some(ConnectionKind::Redis),
        config: ConfigLocator::InstallDir {
            rel: "redis.conf",
            lang: "ini",
            template: "bind 127.0.0.1\nport 6379\nappendonly yes\n",
        },
        versions: &[
            VersionSpec { version: "v7.4.2", label: "7.4.2（推荐）", package_version: Some("7.4.2") },
            VersionSpec { version: "v7.2.7", label: "7.2.7（稳定）", package_version: Some("7.2.7") },
            VersionSpec { version: "v5.0.14.1", label: "5.0.14.1（经典）", package_version: Some("5.0.14.1") },
        ],
    },
    SoftwareSpec {
        id: "memcached",
        name: "Memcached",
        category: "缓存 & 消息队列",
        description: "轻量高速分布式内存对象缓存系统",
        homepage: "https://memcached.org/",
        kind: "server",
        latest_version: "v1.6.46",
        bins: &["memcached"],
        version_args: &["-h"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("memcached"),
        docker_command: Some("docker run -d --name oxi-memcached -p 11211:11211 memcached:1.6-alpine"),
        default_port: Some(11211),
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v1.6.46", label: "1.6.46（推荐）", package_version: None },
            VersionSpec { version: "v1.6.36", label: "1.6.36（稳定）", package_version: Some("1.6.36") },
        ],
    },
    SoftwareSpec {
        id: "rabbitmq",
        name: "RabbitMQ",
        category: "缓存 & 消息队列",
        description: "企业级 AMQP 消息队列中间件（需先装 Erlang）",
        homepage: "https://www.rabbitmq.com/",
        kind: "server",
        latest_version: "v4.0.7",
        bins: &["rabbitmq-server", "rabbitmqctl"],
        version_args: &["version"],
        winget_id: Some("RabbitMQ.RabbitMQ"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("rabbitmq"),
        docker_command: Some("docker run -d --name oxi-rabbitmq -p 5672:5672 -p 15672:15672 rabbitmq:4-management-alpine"),
        default_port: Some(5672),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "rabbitmq.conf",
            lang: "ini",
            template: "listeners.tcp.default = 127.0.0.1:5672\nmanagement.tcp.port = 15672\n",
        },
        versions: &[
            VersionSpec { version: "v4.0.7", label: "4.0.7（推荐）", package_version: Some("4.0.7") },
        ],
    },

    // ==================== 语言 & 运行时（16） ====================
    SoftwareSpec {
        id: "nodejs",
        name: "Node.js",
        category: "语言 & 运行时",
        description: "JavaScript 运行时环境（含 npm）",
        homepage: "https://nodejs.org/",
        kind: "runtime",
        latest_version: "v22.14.0",
        bins: &["node"],
        version_args: &["--version"],
        winget_id: Some("OpenJS.NodeJS.LTS"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("node"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v22.14.0", label: "22.14.0（LTS 推荐）", package_version: Some("22.14.0") },
            VersionSpec { version: "v20.18.3", label: "20.18.3（旧 LTS）", package_version: Some("20.18.3") },
        ],
    },
    SoftwareSpec {
        id: "java",
        name: "Java",
        category: "语言 & 运行时",
        description: "OpenJDK 开发工具包（支持 JDK 8 / 11 / 17 / 21 / 25）",
        homepage: "https://adoptium.net/",
        kind: "runtime",
        latest_version: "v21",
        bins: &["java"],
        version_args: &["-version"],
        winget_id: Some("EclipseAdoptium.Temurin.21.JDK"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("openjdk@21"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v21", label: "JDK 21（LTS 推荐）", package_version: Some("21") },
            VersionSpec { version: "v17", label: "JDK 17（LTS）", package_version: Some("17") },
        ],
    },
    SoftwareSpec {
        id: "go",
        name: "Go",
        category: "语言 & 运行时",
        description: "Google 开源编译型编程语言",
        homepage: "https://go.dev/",
        kind: "runtime",
        latest_version: "v1.24.2",
        bins: &["go"],
        version_args: &["version"],
        winget_id: Some("GoLang.Go"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("go"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v1.24.2", label: "1.24.2（推荐）", package_version: None },
            VersionSpec { version: "v1.23.6", label: "1.23.6（稳定）", package_version: Some("1.23.6") },
        ],
    },
    SoftwareSpec {
        id: "python",
        name: "Python",
        category: "语言 & 运行时",
        description: "通用脚本与 AI 开发语言运行时",
        homepage: "https://www.python.org/",
        kind: "runtime",
        latest_version: "v3.12.9",
        bins: &["python", "python3"],
        version_args: &["--version"],
        winget_id: Some("Python.Python.3.12"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("python@3.12"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v3.12.9", label: "3.12.9（嵌入便携版）", package_version: Some("3.12.9") },
        ],
    },
    SoftwareSpec {
        id: "php",
        name: "PHP",
        category: "语言 & 运行时",
        description: "流行 Web 服务端脚本语言（NTS x64）",
        homepage: "https://www.php.net/",
        kind: "runtime",
        latest_version: "v8.4.4",
        bins: &["php"],
        version_args: &["-v"],
        winget_id: Some("PHP.PHP.8.4"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("php"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "php.ini",
            lang: "ini",
            template: "[PHP]\nmemory_limit = 256M\npost_max_size = 64M\nupload_max_filesize = 64M\ndate.timezone = Asia/Shanghai\n",
        },
        versions: &[
            VersionSpec { version: "v8.4.4", label: "8.4.4（推荐）", package_version: Some("8.4.4") },
            VersionSpec { version: "v8.3.17", label: "8.3.17（稳定）", package_version: Some("8.3.17") },
        ],
    },
    SoftwareSpec {
        id: "bun",
        name: "Bun",
        category: "语言 & 运行时",
        description: "极速一体化 JavaScript / TypeScript 运行时",
        homepage: "https://bun.sh/",
        kind: "runtime",
        latest_version: "v1.2.5",
        bins: &["bun"],
        version_args: &["--version"],
        winget_id: Some("Oven-sh.Bun"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("oven-sh/bun/bun"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v1.2.5", label: "1.2.5（推荐）", package_version: Some("1.2.5") },
        ],
    },
    SoftwareSpec {
        id: "deno",
        name: "Deno",
        category: "语言 & 运行时",
        description: "安全现代的 TypeScript / JavaScript 运行时",
        homepage: "https://deno.com/",
        kind: "runtime",
        latest_version: "v2.2.4",
        bins: &["deno"],
        version_args: &["--version"],
        winget_id: Some("DenoLand.Deno"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("deno"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v2.2.4", label: "2.2.4（推荐）", package_version: Some("2.2.4") },
        ],
    },
    SoftwareSpec {
        id: "dotnet",
        name: ".NET",
        category: "语言 & 运行时",
        description: "Microsoft 跨平台 .NET SDK 与运行时",
        homepage: "https://dotnet.microsoft.com/",
        kind: "runtime",
        latest_version: "v9.0.201",
        bins: &["dotnet"],
        version_args: &["--version"],
        winget_id: Some("Microsoft.DotNet.SDK.9"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("dotnet"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v9.0.201", label: "9.0.201（最新）", package_version: None },
            VersionSpec { version: "v8.0.406", label: "8.0.406（LTS）", package_version: Some("8.0.406") },
        ],
    },
    SoftwareSpec {
        id: "gradle",
        name: "Gradle",
        category: "语言 & 运行时",
        description: "JVM / Android 现代化自动化构建工具",
        homepage: "https://gradle.org/",
        kind: "runtime",
        latest_version: "v8.13",
        bins: &["gradle"],
        version_args: &["--version"],
        winget_id: Some("Gradle.Gradle"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("gradle"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v8.13", label: "8.13（推荐）", package_version: Some("8.13") },
        ],
    },
    SoftwareSpec {
        id: "erlang",
        name: "Erlang",
        category: "语言 & 运行时",
        description: "高并发分布式函数式语言运行时（RabbitMQ 依赖）",
        homepage: "https://www.erlang.org/",
        kind: "runtime",
        latest_version: "v27.3",
        bins: &["erl"],
        version_args: &["-eval", "io:format(\"~s~n\",[erlang:system_info(otp_release)]),halt().", "-noshell"],
        winget_id: Some("Ericsson.Erlang"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("erlang"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v27.3", label: "OTP 27.3（推荐）", package_version: Some("27.3") },
        ],
    },
    SoftwareSpec {
        id: "flutter",
        name: "Flutter",
        category: "语言 & 运行时",
        description: "Google 跨平台 UI 开发框架 SDK",
        homepage: "https://flutter.dev/",
        kind: "runtime",
        latest_version: "v3.29.2",
        bins: &["flutter"],
        version_args: &["--version"],
        winget_id: Some("Google.Flutter"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("flutter"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v3.29.2", label: "3.29.2（稳定）", package_version: Some("3.29.2") },
        ],
    },
    SoftwareSpec {
        id: "perl",
        name: "Perl",
        category: "语言 & 运行时",
        description: "Strawberry Perl 便携版脚本运行时",
        homepage: "https://www.perl.org/",
        kind: "runtime",
        latest_version: "v5.40.0.1",
        bins: &["perl"],
        version_args: &["-v"],
        winget_id: Some("StrawberryPerl.StrawberryPerl"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("perl"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v5.40.0.1", label: "5.40.0.1（推荐）", package_version: None },
            VersionSpec { version: "v5.38.2.2", label: "5.38.2.2（兼容）", package_version: Some("5.38.2.2") },
        ],
    },
    SoftwareSpec {
        id: "ruby",
        name: "Ruby",
        category: "语言 & 运行时",
        description: "简洁优雅的面向对象动态脚本语言",
        homepage: "https://www.ruby-lang.org/",
        kind: "runtime",
        latest_version: "v3.4.2-1",
        bins: &["ruby"],
        version_args: &["--version"],
        winget_id: Some("RubyInstallerTeam.RubyWithDevKit.3.4"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("ruby"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v3.4.2-1", label: "3.4.2-1（推荐）", package_version: Some("3.4.2-1") },
            VersionSpec { version: "v3.3.7-1", label: "3.3.7-1（稳定）", package_version: Some("3.3.7-1") },
        ],
    },
    SoftwareSpec {
        id: "rust",
        name: "Rust",
        category: "语言 & 运行时",
        description: "高性能内存安全系统编程语言（rustup 引导器）",
        homepage: "https://www.rust-lang.org/",
        kind: "runtime",
        latest_version: "rustup",
        bins: &["rustc", "rustup-init"],
        version_args: &["--version"],
        winget_id: Some("Rustlang.Rustup"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("rustup"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "rustup", label: "stable（rustup 推荐）", package_version: None },
        ],
    },
    SoftwareSpec {
        id: "git",
        name: "Git",
        category: "语言 & 运行时",
        description: "分布式版本控制系统（支持在线编辑全局 .gitconfig）",
        homepage: "https://git-scm.com/",
        kind: "runtime",
        latest_version: "v2.48.1",
        bins: &["git"],
        version_args: &["--version"],
        winget_id: Some("Git.Git"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("git"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::Home {
            rel: ".gitconfig",
            lang: "ini",
            template: "[user]\n\tname = \n\temail = \n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = input\n",
        },
        versions: &[
            VersionSpec { version: "v2.48.1", label: "2.48.1（MinGit 便携版）", package_version: Some("2.48.1") },
        ],
    },
    SoftwareSpec {
        id: "zig",
        name: "Zig",
        category: "语言 & 运行时",
        description: "现代轻量级系统编程语言与 C/C++ 工具链",
        homepage: "https://ziglang.org/",
        kind: "runtime",
        latest_version: "v0.14.0",
        bins: &["zig"],
        version_args: &["version"],
        winget_id: Some("zig.zig"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("zig"),
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v0.14.0", label: "0.14.0（推荐）", package_version: None },
            VersionSpec { version: "v0.13.0", label: "0.13.0（稳定）", package_version: Some("0.13.0") },
        ],
    },

    // ==================== AI 编码（6） ====================
    SoftwareSpec {
        id: "antigravity-cli",
        name: "Antigravity CLI",
        category: "AI 编码",
        description: "Google Antigravity 命令行 AI 编程助手（agy）",
        homepage: "https://antigravity.google/",
        kind: "runtime",
        latest_version: "latest",
        bins: &["agy"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: None,
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::Home {
            rel: ".gemini/antigravity/settings.json",
            lang: "json",
            template: "{\n}\n",
        },
        versions: &[
            VersionSpec { version: "latest", label: "latest（官方引导）", package_version: None },
        ],
    },
    SoftwareSpec {
        id: "claude-code",
        name: "Claude Code",
        category: "AI 编码",
        description: "Anthropic 官方终端 AI 编程代理（claude）",
        homepage: "https://docs.anthropic.com/en/docs/claude-code",
        kind: "runtime",
        latest_version: "latest",
        bins: &["claude"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: Some("@anthropic-ai/claude-code"),
        pip_pkg: None,
        brew_formula: None,
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::Home {
            rel: ".claude/settings.json",
            lang: "json",
            template: "{\n  \"permissions\": {\n    \"allow\": []\n  }\n}\n",
        },
        versions: &[
            VersionSpec { version: "latest", label: "latest（npm 最新版）", package_version: None },
        ],
    },
    SoftwareSpec {
        id: "codex",
        name: "Codex",
        category: "AI 编码",
        description: "OpenAI 官方命令行 AI 编程代理（codex）",
        homepage: "https://github.com/openai/codex",
        kind: "runtime",
        latest_version: "latest",
        bins: &["codex"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: Some("@openai/codex"),
        pip_pkg: None,
        brew_formula: None,
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::Home {
            rel: ".codex/config.toml",
            lang: "toml",
            template: "# OpenAI Codex 配置\nmodel = \"o4-mini\"\n",
        },
        versions: &[
            VersionSpec { version: "latest", label: "latest（npm 最新版）", package_version: None },
        ],
    },
    SoftwareSpec {
        id: "copilot-cli",
        name: "GitHub Copilot CLI",
        category: "AI 编码",
        description: "GitHub 官方终端 AI 编程助手（copilot）",
        homepage: "https://github.com/features/copilot/cli",
        kind: "runtime",
        latest_version: "latest",
        bins: &["copilot"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: Some("@github/copilot"),
        pip_pkg: None,
        brew_formula: None,
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::Home {
            rel: ".copilot/config.json",
            lang: "json",
            template: "{\n}\n",
        },
        versions: &[
            VersionSpec { version: "latest", label: "latest（npm 最新版）", package_version: None },
        ],
    },
    SoftwareSpec {
        id: "kimi",
        name: "Kimi",
        category: "AI 编码",
        description: "Moonshot Kimi Code 终端 AI 编程助手（kimi）",
        homepage: "https://www.kimi.com/",
        kind: "runtime",
        latest_version: "latest",
        bins: &["kimi"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: Some("kimi-cli"),
        brew_formula: None,
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::Home {
            rel: ".kimi/config.toml",
            lang: "toml",
            template: "# Kimi CLI 配置\n",
        },
        versions: &[
            VersionSpec { version: "latest", label: "latest（uv / pip 安装）", package_version: None },
        ],
    },
    SoftwareSpec {
        id: "opencode",
        name: "OpenCode",
        category: "AI 编码",
        description: "开源多模型终端 AI 编程助手（opencode）",
        homepage: "https://opencode.ai/",
        kind: "runtime",
        latest_version: "latest",
        bins: &["opencode"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: Some("opencode-ai"),
        pip_pkg: None,
        brew_formula: None,
        docker_command: None,
        default_port: None,
        connect_kind: None,
        config: ConfigLocator::Home {
            rel: ".config/opencode/opencode.json",
            lang: "json",
            template: "{\n  \"$schema\": \"https://opencode.ai/config.json\"\n}\n",
        },
        versions: &[
            VersionSpec { version: "latest", label: "latest（npm 最新版）", package_version: None },
        ],
    },

    // ==================== 对象存储（2） ====================
    SoftwareSpec {
        id: "minio",
        name: "MinIO",
        category: "对象存储",
        description: "兼容 S3 协议的高性能本地对象存储（控制台 :9001）",
        homepage: "https://min.io/",
        kind: "server",
        latest_version: "v20260804000000.0.0",
        bins: &["minio"],
        version_args: &["--version"],
        winget_id: Some("MinIO.Server"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("minio/stable/minio"),
        docker_command: Some("docker run -d --name oxi-minio -p 9000:9000 -p 9001:9001 minio/minio server /data --console-address ':9001'"),
        default_port: Some(9000),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "minio.env",
            lang: "ini",
            template: "# MinIO 环境变量配置（修改后保存并重启生效）\nMINIO_ROOT_USER=minioadmin\nMINIO_ROOT_PASSWORD=minioadmin123\nMINIO_ADDRESS=:9000\nMINIO_CONSOLE_ADDRESS=:9001\n",
        },
        versions: &[
            VersionSpec { version: "v20260804000000.0.0", label: "最新版（推荐）", package_version: None },
        ],
    },
    SoftwareSpec {
        id: "rustfs",
        name: "RustFS",
        category: "对象存储",
        description: "Rust 编写的高性能 S3 兼容分布式对象存储",
        homepage: "https://rustfs.com/",
        kind: "server",
        latest_version: "v1.1.0",
        bins: &["rustfs"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: None,
        docker_command: Some("docker run -d --name oxi-rustfs -p 9000:9000 -p 9001:9001 rustfs/rustfs:latest"),
        default_port: Some(9000),
        connect_kind: None,
        config: ConfigLocator::InstallDir {
            rel: "rustfs.env",
            lang: "ini",
            template: "# RustFS 环境变量配置（修改后保存并重启生效）\nRUSTFS_ACCESS_KEY=rustfsadmin\nRUSTFS_SECRET_KEY=rustfsadmin123\nRUSTFS_ADDRESS=:9000\n",
        },
        versions: &[
            VersionSpec { version: "v1.1.0", label: "1.1.0（推荐）", package_version: Some("1.1.0") },
            VersionSpec { version: "v1.0.7", label: "1.0.7（稳定）", package_version: Some("1.0.7") },
        ],
    },
];

fn settings_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("soft_services_settings.json")
}

fn load_settings(data_dir: &Path) -> SoftServicesSettings {
    fs::read_to_string(settings_file_path(data_dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<SoftServicesSettings>(&raw).ok())
        .unwrap_or_default()
}

fn save_settings(data_dir: &Path, settings: &SoftServicesSettings) -> OxiResult<()> {
    fs::create_dir_all(data_dir)
        .map_err(|e| OxiError::Storage(format!("创建数据目录失败: {e}")))?;
    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| OxiError::Storage(format!("序列化安装目录配置失败: {e}")))?;
    fs::write(settings_file_path(data_dir), json)
        .map_err(|e| OxiError::Storage(format!("保存安装目录配置失败: {e}")))?;
    Ok(())
}

fn record_installed_version_path(
    data_dir: &Path,
    software_id: &str,
    clean_ver: &str,
    target_dir: &Path,
) {
    let mut settings = load_settings(data_dir);
    settings
        .installed_versions
        .entry(software_id.to_string())
        .or_default()
        .insert(
            clean_ver.to_string(),
            target_dir.to_string_lossy().to_string(),
        );
    let _ = save_settings(data_dir, &settings);
}

fn remove_installed_version_path(data_dir: &Path, software_id: &str, clean_ver: &str) {
    let mut settings = load_settings(data_dir);
    if let Some(vers) = settings.installed_versions.get_mut(software_id) {
        vers.remove(clean_ver);
        if vers.is_empty() {
            settings.installed_versions.remove(software_id);
        }
        let _ = save_settings(data_dir, &settings);
    }
}

/// 返回默认安装目录 `<data_dir>/soft-services/apps`。
pub fn default_install_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("soft-services").join("apps")
}

/// 读取当前生效的安装目录配置。
pub fn get_install_dir(data_dir: &Path) -> SoftwareInstallDirInfo {
    let default_dir = default_install_dir(data_dir);
    let custom = load_settings(data_dir)
        .install_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let effective = custom
        .map(PathBuf::from)
        .unwrap_or_else(|| default_dir.clone());
    SoftwareInstallDirInfo {
        exists: effective.exists(),
        install_dir: effective.to_string_lossy().to_string(),
        default_install_dir: default_dir.to_string_lossy().to_string(),
    }
}

/// 更新并持久化本地软件安装目录（自动创建目录，保留已记录版本路径映射）。
pub fn set_install_dir(data_dir: &Path, new_dir: &str) -> OxiResult<SoftwareInstallDirInfo> {
    let trimmed = new_dir.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("安装目录不能为空".to_string()));
    }
    let target = PathBuf::from(trimmed);
    fs::create_dir_all(&target).map_err(|e| {
        OxiError::Execution(format!("创建安装目录失败 ({}): {e}", target.display()))
    })?;
    let mut settings = load_settings(data_dir);
    settings.install_dir = Some(target.to_string_lossy().to_string());
    save_settings(data_dir, &settings)?;

    Ok(get_install_dir(data_dir))
}

/// 在操作系统文件管理器中打开当前软件安装目录。
pub fn open_install_dir(data_dir: &Path) -> OxiResult<()> {
    let info = get_install_dir(data_dir);
    let path = PathBuf::from(&info.install_dir);
    if !path.exists() {
        fs::create_dir_all(&path)
            .map_err(|e| OxiError::Execution(format!("创建安装目录失败: {e}")))?;
    }
    open_path_in_os(&path)
}

fn open_path_in_os(path: &Path) -> OxiResult<()> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer")
            .arg(path)
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| OxiError::Execution(format!("打开目录失败: {e}")))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| OxiError::Execution(format!("打开目录失败: {e}")))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|e| OxiError::Execution(format!("打开目录失败: {e}")))?;
        Ok(())
    }
}

/// 从命令行 `--version` 等输出中提取简洁版本号（兼容 `Apache/2.4.63`、`nginx/1.26.3`、`go1.24.2` 等，过滤文件路径）。
pub fn parse_concise_version(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "latest".to_string();
    }
    for token in trimmed.split_whitespace() {
        if token.contains('\\') || token.contains(':') {
            continue;
        }
        for part in token.split('/') {
            let cleaned =
                part.trim_matches(|c: char| matches!(c, ',' | ';' | '(' | ')' | '[' | ']' | '"'));
            let lower = cleaned.to_ascii_lowercase();
            if lower.ends_with(".exe")
                || lower.ends_with(".cmd")
                || lower.ends_with(".bat")
                || lower.ends_with(".dll")
            {
                continue;
            }
            let no_v = cleaned
                .strip_prefix("go")
                .or_else(|| cleaned.strip_prefix('v'))
                .or_else(|| cleaned.strip_prefix('V'))
                .unwrap_or(cleaned);
            if no_v.chars().next().is_some_and(|c| c.is_ascii_digit())
                && no_v.contains('.')
                && no_v
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
            {
                return format!("v{no_v}");
            }
        }
    }
    trimmed.chars().take(32).collect()
}

/// 判定 WinGet 退出码或输出是否表示软件已在本机安装且无需报错。
pub fn is_winget_already_installed(exit_code: Option<i32>, combined_output: &str) -> bool {
    if matches!(
        exit_code,
        Some(WINGET_NO_APPLICABLE_UPGRADE) | Some(WINGET_ALREADY_INSTALLED)
    ) {
        return true;
    }
    let lower = combined_output.to_ascii_lowercase();
    lower.contains("found an existing package already installed")
        || lower.contains("no available upgrade found")
}

fn find_spec(software_id: &str) -> OxiResult<&'static SoftwareSpec> {
    SOFTWARE_SPECS
        .iter()
        .find(|s| s.id == software_id)
        .ok_or_else(|| OxiError::NotFound(format!("未找到软件条目 `{software_id}`")))
}

fn build_install_preview(spec: &SoftwareSpec, package_ver: Option<&str>) -> String {
    if let Some(pkg) = spec.npm_pkg {
        return match package_ver {
            Some(v) => format!("npm install -g {pkg}@{v}"),
            None => format!("npm install -g {pkg}"),
        };
    }
    if let Some(pkg) = spec.pip_pkg {
        return format!("uv tool install {pkg}（或 pip install --user {pkg}）");
    }
    #[cfg(target_os = "windows")]
    if let Some(id) = spec.winget_id {
        return match package_ver {
            Some(v) => format!("winget install --id {id} -e --version {v}"),
            None => format!("winget install --id {id} -e"),
        };
    }
    #[cfg(target_os = "macos")]
    if let Some(formula) = spec.brew_formula {
        return format!("brew install {formula}");
    }
    if let Some(docker) = spec.docker_command {
        return docker.to_string();
    }
    format!("请访问官网获取安装包：{}", spec.homepage)
}

fn resolve_config_path(data_dir: &Path, spec: &SoftwareSpec) -> Option<(PathBuf, String, String)> {
    match spec.config {
        ConfigLocator::None => None,
        ConfigLocator::Home {
            rel,
            lang,
            template,
        } => {
            let home = dirs::home_dir()?;
            Some((home.join(rel), lang.to_string(), template.to_string()))
        }
        ConfigLocator::InstallDir {
            rel,
            lang,
            template,
        } => {
            let base = PathBuf::from(get_install_dir(data_dir).install_dir);
            Some((
                base.join(spec.id).join(rel),
                lang.to_string(),
                template.to_string(),
            ))
        }
    }
}

fn candidate_local_paths(install_dir: &Path, software_id: &str, bin: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let exts: &[&str] = if cfg!(target_os = "windows") {
        &[".exe", ".cmd", ".bat", ""]
    } else {
        &[""]
    };

    let mut dirs_to_check = vec![
        install_dir.join(software_id),
        install_dir.join(software_id).join("bin"),
    ];
    if let Some(home) = dirs::home_dir() {
        dirs_to_check.push(home.join(".cargo").join("bin"));
        dirs_to_check.push(home.join(".local").join("bin"));
        dirs_to_check.push(home.join(".bun").join("bin"));
        dirs_to_check.push(home.join(".deno").join("bin"));
        #[cfg(target_os = "windows")]
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs_to_check.push(PathBuf::from(appdata).join("npm"));
        }
    }
    #[cfg(target_os = "windows")]
    if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
        dirs_to_check.push(
            PathBuf::from(local_appdata)
                .join("Microsoft")
                .join("WinGet")
                .join("Links"),
        );
    }

    for dir in dirs_to_check {
        for ext in exts {
            out.push(dir.join(format!("{bin}{ext}")));
        }
    }
    out
}

#[cfg(target_os = "windows")]
fn find_winget_package_bin(winget_id: &str, bins: &[&str]) -> Option<PathBuf> {
    let local_appdata = std::env::var_os("LOCALAPPDATA")?;
    let pkg_root = PathBuf::from(local_appdata)
        .join("Microsoft")
        .join("WinGet")
        .join("Packages");
    if !pkg_root.is_dir() {
        return None;
    }
    let prefix = format!("{}_", winget_id.to_ascii_lowercase());
    let exact = winget_id.to_ascii_lowercase();
    for entry in fs::read_dir(&pkg_root).ok()?.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name.starts_with(&prefix) || name == exact {
            if let Some(bin_path) = find_bin_in_dir(&p, bins) {
                return Some(bin_path);
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn find_common_windows_bin(spec: &SoftwareSpec) -> Option<PathBuf> {
    let mut dirs_to_scan: Vec<PathBuf> = Vec::new();
    match spec.id {
        "apache" => {
            dirs_to_scan.push(PathBuf::from(r"C:\Apache24\bin"));
            dirs_to_scan.push(PathBuf::from(r"C:\Program Files\Apache24\bin"));
            for root in [r"C:\Program Files", r"C:\Program Files (x86)"] {
                if let Ok(entries) = fs::read_dir(root) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                        if name.starts_with("apache") {
                            let p = entry.path();
                            dirs_to_scan.push(p.join("bin"));
                            dirs_to_scan.push(p);
                        }
                    }
                }
            }
        }
        "postgresql" => {
            for base in [
                r"C:\Program Files\PostgreSQL",
                r"C:\Program Files (x86)\PostgreSQL",
            ] {
                if let Ok(entries) = fs::read_dir(base) {
                    for entry in entries.flatten() {
                        dirs_to_scan.push(entry.path().join("bin"));
                    }
                }
            }
        }
        "mysql" => {
            for base in [r"C:\Program Files\MySQL", r"C:\Program Files (x86)\MySQL"] {
                if let Ok(entries) = fs::read_dir(base) {
                    for entry in entries.flatten() {
                        dirs_to_scan.push(entry.path().join("bin"));
                    }
                }
            }
        }
        "mariadb" => {
            if let Ok(entries) = fs::read_dir(r"C:\Program Files") {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    if name.starts_with("mariadb") {
                        dirs_to_scan.push(entry.path().join("bin"));
                    }
                }
            }
        }
        "mongodb" => {
            let base = Path::new(r"C:\Program Files\MongoDB\Server");
            if let Ok(entries) = fs::read_dir(base) {
                for entry in entries.flatten() {
                    dirs_to_scan.push(entry.path().join("bin"));
                }
            }
        }
        "redis" => {
            dirs_to_scan.push(PathBuf::from(r"C:\Program Files\Redis"));
        }
        _ => {}
    }

    if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
        let programs = PathBuf::from(local_appdata).join("Programs");
        dirs_to_scan.push(programs.join(spec.id));
        dirs_to_scan.push(programs.join(spec.name));
    }

    let exts: &[&str] = &[".exe", ".cmd", ".bat", ""];
    for dir in dirs_to_scan {
        if !dir.is_dir() {
            continue;
        }
        for bin in spec.bins {
            for ext in exts {
                let candidate = dir.join(format!("{bin}{ext}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

async fn locate_binary(install_dir: &Path, spec: &SoftwareSpec, bin: &str) -> Option<String> {
    for candidate in candidate_local_paths(install_dir, spec.id, bin) {
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(wid) = spec.winget_id {
            if let Some(found) = find_winget_package_bin(wid, spec.bins) {
                return Some(found.to_string_lossy().to_string());
            }
        }
        if let Some(found) = find_common_windows_bin(spec) {
            return Some(found.to_string_lossy().to_string());
        }
        run_quiet_first_line("where.exe", &[bin]).await
    }
    #[cfg(not(target_os = "windows"))]
    {
        run_quiet_first_line("which", &[bin]).await
    }
}

async fn run_quiet_first_line(program: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let output = tokio::time::timeout(PROBE_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    stdout
        .lines()
        .chain(stderr.lines())
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

/// 规整版本目录名（移除前缀 v/V 并仅保留安全字符，防路径穿越）。
pub fn clean_version_folder(version: &str) -> String {
    let stripped = version
        .trim()
        .strip_prefix('v')
        .or_else(|| version.trim().strip_prefix('V'))
        .unwrap_or(version.trim());
    let cleaned: String = stripped
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if cleaned.is_empty() {
        "latest".to_string()
    } else {
        cleaned
    }
}

/// 在指定版本目录内（含 `bin/`、`sbin/`、`cmd/` 及最多两层子目录）查找可执行文件，兼容 zip 带外层目录及 WinGet 嵌套结构。
pub(crate) fn find_bin_in_dir(dir: &Path, bins: &[&str]) -> Option<PathBuf> {
    if !dir.is_dir() {
        return None;
    }
    let exts: &[&str] = if cfg!(target_os = "windows") {
        &[".exe", ".cmd", ".bat", ""]
    } else {
        &[""]
    };
    let push_dir_variants = |list: &mut Vec<PathBuf>, base: &Path| {
        list.push(base.to_path_buf());
        list.push(base.join("bin"));
        list.push(base.join("sbin"));
        list.push(base.join("cmd"));
    };
    let mut scan_dirs = Vec::new();
    push_dir_variants(&mut scan_dirs, dir);
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                push_dir_variants(&mut scan_dirs, &p);
                if let Ok(sub_entries) = fs::read_dir(&p) {
                    for sub in sub_entries.flatten() {
                        let sp = sub.path();
                        if sp.is_dir() {
                            push_dir_variants(&mut scan_dirs, &sp);
                        }
                    }
                }
            }
        }
    }
    for d in scan_dirs {
        for bin in bins {
            for ext in exts {
                let candidate = d.join(format!("{bin}{ext}"));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// 官方便携安装包格式类型。
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PortableAssetKind {
    Zip,
    SevenZ,
    SingleExe,
}

/// 返回官方便携版 Windows x86_64 下载直链（覆盖全部 30 款支持便携直装的服务端与运行时）。
fn portable_download_url(
    spec: &SoftwareSpec,
    clean_ver: &str,
) -> Option<(String, PortableAssetKind)> {
    #[cfg(target_os = "windows")]
    {
        match spec.id {
            "apache" => match clean_ver {
                "2.4.72" => Some((
                    "https://www.apachelounge.com/download/VS18/binaries/httpd-2.4.72-261209-Win64-VS18.zip".to_string(),
                    PortableAssetKind::Zip,
                )),
                _ => None,
            },
            "caddy" => Some((
                format!(
                    "https://github.com/caddyserver/caddy/releases/download/v{clean_ver}/caddy_{clean_ver}_windows_amd64.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "http-serve" => Some((
                format!(
                    "https://github.com/svenstaro/miniserve/releases/download/v{clean_ver}/miniserve-{clean_ver}-x86_64-pc-windows-msvc.exe"
                ),
                PortableAssetKind::SingleExe,
            )),
            "nginx" => Some((
                format!("https://nginx.org/download/nginx-{clean_ver}.zip"),
                PortableAssetKind::Zip,
            )),
            "tomcat" => Some((
                format!(
                    "https://archive.apache.org/dist/tomcat/tomcat-10/v{clean_ver}/bin/apache-tomcat-{clean_ver}-windows-x64.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "mysql" => {
                if clean_ver == "8.0.45" {
                    Some((
                        "https://cdn.mysql.com/Downloads/MySQL-8.0/mysql-8.0.45-winx64.zip".to_string(),
                        PortableAssetKind::Zip,
                    ))
                } else if clean_ver.starts_with("8.4.") {
                    Some((
                        format!(
                            "https://cdn.mysql.com/archives/mysql-8.4/mysql-{clean_ver}-winx64.zip"
                        ),
                        PortableAssetKind::Zip,
                    ))
                } else if clean_ver.starts_with("8.0.") {
                    Some((
                        format!(
                            "https://cdn.mysql.com/archives/mysql-8.0/mysql-{clean_ver}-winx64.zip"
                        ),
                        PortableAssetKind::Zip,
                    ))
                } else {
                    None
                }
            }
            "mariadb" => Some((
                format!(
                    "https://archive.mariadb.org/mariadb-{clean_ver}/winx64-packages/mariadb-{clean_ver}-winx64.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "postgresql" => Some((
                format!(
                    "https://get.enterprisedb.com/postgresql/postgresql-{clean_ver}-1-windows-x64-binaries.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "mongodb" => Some((
                format!(
                    "https://fastdl.mongodb.org/windows/mongodb-windows-x86_64-{clean_ver}.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "neo4j" => Some((
                format!("https://dist.neo4j.org/neo4j-community-{clean_ver}-windows.zip"),
                PortableAssetKind::Zip,
            )),
            "qdrant" => Some((
                format!(
                    "https://github.com/qdrant/qdrant/releases/download/v{clean_ver}/qdrant-x86_64-pc-windows-msvc.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "redis" => {
                if clean_ver == "5.0.14.1" {
                    Some((
                        "https://github.com/tporadowski/redis/releases/download/v5.0.14.1/Redis-x64-5.0.14.1.zip".to_string(),
                        PortableAssetKind::Zip,
                    ))
                } else {
                    Some((
                        format!(
                            "https://github.com/redis-windows/redis-windows/releases/download/{clean_ver}/Redis-{clean_ver}-Windows-x64-msys2.zip"
                        ),
                        PortableAssetKind::Zip,
                    ))
                }
            }
            "rabbitmq" => Some((
                format!(
                    "https://github.com/rabbitmq/rabbitmq-server/releases/download/v{clean_ver}/rabbitmq-server-windows-{clean_ver}.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "rustfs" => Some((
                format!(
                    "https://github.com/rustfs/rustfs/releases/download/{clean_ver}/rustfs-windows-x86_64-v{clean_ver}.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "nodejs" => Some((
                format!("https://nodejs.org/dist/v{clean_ver}/node-v{clean_ver}-win-x64.zip"),
                PortableAssetKind::Zip,
            )),
            "java" => {
                let major = clean_ver.split('.').next().unwrap_or("21");
                Some((
                    format!(
                        "https://api.adoptium.net/v3/binary/latest/{major}/ga/windows/x64/jdk/hotspot/normal/eclipse"
                    ),
                    PortableAssetKind::Zip,
                ))
            }
            "go" => Some((
                format!("https://go.dev/dl/go{clean_ver}.windows-amd64.zip"),
                PortableAssetKind::Zip,
            )),
            "python" => Some((
                format!(
                    "https://www.python.org/ftp/python/{clean_ver}/python-{clean_ver}-embed-amd64.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "php" => {
                let vs = if clean_ver.starts_with("8.4.") {
                    "vs17"
                } else {
                    "vs16"
                };
                Some((
                    format!(
                        "https://windows.php.net/downloads/releases/archives/php-{clean_ver}-nts-Win32-{vs}-x64.zip"
                    ),
                    PortableAssetKind::Zip,
                ))
            }
            "bun" => Some((
                format!(
                    "https://github.com/oven-sh/bun/releases/download/bun-v{clean_ver}/bun-windows-x64.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "deno" => Some((
                format!(
                    "https://github.com/denoland/deno/releases/download/v{clean_ver}/deno-x86_64-pc-windows-msvc.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "dotnet" => Some((
                format!(
                    "https://builds.dotnet.microsoft.com/dotnet/Sdk/{clean_ver}/dotnet-sdk-{clean_ver}-win-x64.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "gradle" => Some((
                format!("https://services.gradle.org/distributions/gradle-{clean_ver}-bin.zip"),
                PortableAssetKind::Zip,
            )),
            "erlang" => Some((
                format!(
                    "https://github.com/erlang/otp/releases/download/OTP-{clean_ver}/otp_win64_{clean_ver}.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "flutter" => Some((
                format!(
                    "https://storage.googleapis.com/flutter_infra_release/releases/stable/windows/flutter_windows_{clean_ver}-stable.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "perl" => match clean_ver {
                "5.40.0.1" => Some((
                    "https://github.com/StrawberryPerl/Perl-Dist-Strawberry/releases/download/SP_54001_64bit_UCRT/strawberry-perl-5.40.0.1-64bit-portable.zip".to_string(),
                    PortableAssetKind::Zip,
                )),
                "5.38.2.2" => Some((
                    "https://github.com/StrawberryPerl/Perl-Dist-Strawberry/releases/download/SP_53822_64bit/strawberry-perl-5.38.2.2-64bit-portable.zip".to_string(),
                    PortableAssetKind::Zip,
                )),
                _ => None,
            },
            "ruby" => Some((
                format!(
                    "https://github.com/oneclick/rubyinstaller2/releases/download/RubyInstaller-{clean_ver}/rubyinstaller-{clean_ver}-x64.7z"
                ),
                PortableAssetKind::SevenZ,
            )),
            "rust" => Some((
                "https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe".to_string(),
                PortableAssetKind::SingleExe,
            )),
            "git" => Some((
                format!(
                    "https://github.com/git-for-windows/git/releases/download/v{clean_ver}.windows.1/MinGit-{clean_ver}-64-bit.zip"
                ),
                PortableAssetKind::Zip,
            )),
            "zig" => Some((
                format!(
                    "https://ziglang.org/download/{clean_ver}/zig-windows-x86_64-{clean_ver}.zip"
                ),
                PortableAssetKind::Zip,
            )),
            _ => None,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (spec, clean_ver);
        None
    }
}

/// 检查指定软件与版本在当前平台是否支持官方便携包直链下载解压。
pub fn has_portable_download(software_id: &str, version: &str) -> bool {
    let Ok(spec) = find_spec(software_id) else {
        return false;
    };
    let clean_ver = clean_version_folder(version);
    portable_download_url(spec, &clean_ver).is_some()
}

/// 从用户选定的安装目录推导全局默认根目录（若形如 `<root>/<id>/<ver>` 则上溯两级，严禁返回盘符根目录）。
pub(crate) fn infer_root_dir(
    install_path: &Path,
    software_id: &str,
    clean_ver: &str,
) -> Option<PathBuf> {
    let leaf = install_path.file_name().and_then(|s| s.to_str())?;
    let parent = install_path.parent()?;
    let candidate = if leaf == clean_ver || leaf == format!("v{clean_ver}") {
        if let Some(pname) = parent.file_name().and_then(|s| s.to_str()) {
            if pname.eq_ignore_ascii_case(software_id) {
                parent.parent().map(Path::to_path_buf)
            } else {
                Some(parent.to_path_buf())
            }
        } else {
            Some(parent.to_path_buf())
        }
    } else {
        Some(parent.to_path_buf())
    }?;
    // 禁止将盘符根目录（如 C:\、D:\、/）写入全局默认安装根目录
    candidate.parent()?;
    Some(candidate)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_active_install_phase(phase: &str) -> bool {
    matches!(phase, "downloading" | "extracting" | "installing")
}

async fn wait_cancel(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    let _ = rx.changed().await;
}

async fn run_cancellable_cmd(
    mut cmd: Command,
    cancel_rx: &mut watch::Receiver<bool>,
    timeout_dur: Duration,
) -> Result<std::process::Output, String> {
    cmd.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("启动子进程失败: {e}"))?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stdout_pipe {
            let _ = tokio::io::AsyncReadExt::read_to_end(s, &mut buf).await;
        }
        buf
    });
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stderr_pipe {
            let _ = tokio::io::AsyncReadExt::read_to_end(s, &mut buf).await;
        }
        buf
    });

    let deadline = tokio::time::sleep(timeout_dur);
    tokio::pin!(deadline);

    let status = tokio::select! {
        _ = wait_cancel(cancel_rx) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            stdout_task.abort();
            stderr_task.abort();
            return Err("__OXI_CANCELLED__".to_string());
        }
        _ = &mut deadline => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            stdout_task.abort();
            stderr_task.abort();
            return Err("__OXI_TIMEOUT__".to_string());
        }
        res = child.wait() => {
            res.map_err(|e| format!("等待子进程结束失败: {e}"))?
        }
    };

    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

async fn extract_zip_quiet(
    archive_path: &Path,
    target_dir: &Path,
    allow_ps_zip_fallback: bool,
    cancel_rx: &mut watch::Receiver<bool>,
) -> OxiResult<()> {
    let mut tar_cmd = Command::new("tar");
    tar_cmd.args([
        "-xf",
        &archive_path.to_string_lossy(),
        "-C",
        &target_dir.to_string_lossy(),
    ]);
    match run_cancellable_cmd(tar_cmd, cancel_rx, INSTALL_TIMEOUT).await {
        Ok(out) if out.status.success() => return Ok(()),
        Err(e) if e == "__OXI_CANCELLED__" => {
            return Err(OxiError::Validation("已取消解压".to_string()))
        }
        Err(e) if e == "__OXI_TIMEOUT__" => {
            return Err(OxiError::Execution("解压安装包超时（180 秒）".to_string()))
        }
        Ok(out) if !allow_ps_zip_fallback => {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(OxiError::Execution(format!(
                "解压安装包失败: {}",
                err.trim()
            )));
        }
        _ => {}
    }

    if !allow_ps_zip_fallback {
        return Err(OxiError::Execution(
            "解压安装包失败，请确认系统 tar (libarchive) 可用".to_string(),
        ));
    }

    #[cfg(target_os = "windows")]
    {
        let zip_esc = archive_path.to_string_lossy().replace('\'', "''");
        let dst_esc = target_dir.to_string_lossy().replace('\'', "''");
        let script =
            format!("Expand-Archive -LiteralPath '{zip_esc}' -DestinationPath '{dst_esc}' -Force");
        let mut ps = Command::new("powershell");
        ps.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
        let out = run_cancellable_cmd(ps, cancel_rx, INSTALL_TIMEOUT)
            .await
            .map_err(|e| {
                if e == "__OXI_CANCELLED__" {
                    OxiError::Validation("已取消解压".to_string())
                } else if e == "__OXI_TIMEOUT__" {
                    OxiError::Execution("解压安装包超时（180 秒）".to_string())
                } else {
                    OxiError::Execution(format!("调用解压命令失败: {e}"))
                }
            })?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(OxiError::Execution(format!(
                "解压压缩包失败: {}",
                err.trim()
            )));
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        Err(OxiError::Execution(
            "解压压缩包失败，请确认系统已安装 tar/unzip".to_string(),
        ))
    }
}

/// 流式下载并静默解压便携包，支持分片进度回调与即时取消清理。
async fn download_and_extract_portable_streaming<F>(
    spec: &SoftwareSpec,
    clean_ver: &str,
    target_dir: &Path,
    url: &str,
    asset_kind: PortableAssetKind,
    cancel_rx: &mut watch::Receiver<bool>,
    mut on_progress: F,
) -> OxiResult<Option<SoftwareInstallResult>>
where
    F: FnMut(&str, u64, u64, u64, String),
{
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .user_agent(concat!(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) OxiHelm/",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|e| OxiError::Execution(format!("初始化下载客户端失败: {e}")))?;

    let send_res = tokio::select! {
        _ = wait_cancel(cancel_rx) => {
            return Err(OxiError::Validation("已取消下载".to_string()));
        }
        res = client.get(url).send() => res,
    };
    let mut resp =
        send_res.map_err(|e| OxiError::Execution(format!("下载 {} 失败：{e}", spec.name)))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(OxiError::Execution(format!(
            "下载 {} 返回异常状态码：{}",
            spec.name,
            resp.status()
        )));
    }

    fs::create_dir_all(target_dir).map_err(|e| {
        OxiError::Execution(format!("创建安装目录失败 ({}): {e}", target_dir.display()))
    })?;

    let total_bytes = resp.content_length().unwrap_or(0);
    let part_path = target_dir.join(format!("_oxi_download_{}.part", spec.id));
    let _ = fs::remove_file(&part_path);
    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| OxiError::Execution(format!("创建临时下载文件失败: {e}")))?;

    let mut downloaded: u64 = 0;
    let started_at = Instant::now();
    let mut last_emit = Instant::now();
    let mut last_bytes: u64 = 0;
    let mut emitted_first_chunk = false;

    on_progress(
        "downloading",
        0,
        total_bytes,
        0,
        format!("正在连接官方源下载 {} v{clean_ver}...", spec.name),
    );

    loop {
        let next_chunk = tokio::select! {
            _ = wait_cancel(cancel_rx) => {
                drop(file);
                let _ = fs::remove_file(&part_path);
                return Err(OxiError::Validation("已取消下载".to_string()));
            }
            res = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, resp.chunk()) => res,
        };
        let chunk_opt = match next_chunk {
            Ok(Ok(c)) => c,
            Ok(Err(e)) => {
                drop(file);
                let _ = fs::remove_file(&part_path);
                return Err(OxiError::Execution(format!(
                    "读取 {} 下载流失败：{e}",
                    spec.name
                )));
            }
            Err(_) => {
                drop(file);
                let _ = fs::remove_file(&part_path);
                return Err(OxiError::Execution(format!(
                    "下载 {} 连接超时（45 秒无数据响应）",
                    spec.name
                )));
            }
        };

        let Some(chunk) = chunk_opt else {
            break;
        };
        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = fs::remove_file(&part_path);
            return Err(OxiError::Execution(format!("写入临时下载文件失败: {e}")));
        }
        downloaded += chunk.len() as u64;

        let elapsed_ms = last_emit.elapsed().as_millis();
        if !emitted_first_chunk || elapsed_ms >= PROGRESS_EMIT_INTERVAL_MS {
            emitted_first_chunk = true;
            let delta_bytes = downloaded.saturating_sub(last_bytes);
            let instant_bps = if elapsed_ms > 0 {
                ((delta_bytes as f64) * 1000.0 / (elapsed_ms as f64)) as u64
            } else {
                0
            };
            let avg_secs = started_at.elapsed().as_secs_f64().max(0.001);
            let avg_bps = (downloaded as f64 / avg_secs) as u64;
            let speed_bps = if instant_bps > 0 {
                (instant_bps as f64 * 0.7 + avg_bps as f64 * 0.3) as u64
            } else {
                avg_bps
            };
            last_emit = Instant::now();
            last_bytes = downloaded;
            let dl_mb = downloaded as f64 / 1024.0 / 1024.0;
            let msg = if total_bytes > 0 {
                let total_mb = total_bytes as f64 / 1024.0 / 1024.0;
                format!("正在下载 {dl_mb:.1} / {total_mb:.1} MB")
            } else {
                format!("正在下载 {dl_mb:.1} MB")
            };
            on_progress("downloading", downloaded, total_bytes, speed_bps, msg);
        }
    }

    if let Err(e) = file.flush().await {
        drop(file);
        let _ = fs::remove_file(&part_path);
        return Err(OxiError::Execution(format!("刷新下载文件失败: {e}")));
    }
    drop(file);

    if downloaded == 0 {
        let _ = fs::remove_file(&part_path);
        return Err(OxiError::Execution(format!(
            "下载 {} 得到空文件",
            spec.name
        )));
    }

    match asset_kind {
        PortableAssetKind::Zip | PortableAssetKind::SevenZ => {
            let is_zip = asset_kind == PortableAssetKind::Zip;
            let ext = if is_zip { "zip" } else { "7z" };
            let archive_path = target_dir.join(format!("_oxi_download_{}.{ext}", spec.id));
            let _ = fs::remove_file(&archive_path);
            fs::rename(&part_path, &archive_path)
                .map_err(|e| OxiError::Execution(format!("重命名临时安装包失败: {e}")))?;
            on_progress(
                "extracting",
                downloaded,
                total_bytes.max(downloaded),
                0,
                format!("正在解压 {} v{clean_ver}...", spec.name),
            );
            let extract_res = extract_zip_quiet(&archive_path, target_dir, is_zip, cancel_rx).await;
            let _ = fs::remove_file(&archive_path);
            extract_res?;
        }
        PortableAssetKind::SingleExe => {
            let exe_name = if spec.id == "rust" && cfg!(target_os = "windows") {
                "rustup-init.exe".to_string()
            } else if cfg!(target_os = "windows") {
                format!("{}.exe", spec.bins.first().copied().unwrap_or(spec.id))
            } else {
                spec.bins.first().copied().unwrap_or(spec.id).to_string()
            };
            let exe_path = target_dir.join(exe_name);
            let _ = fs::remove_file(&exe_path);
            fs::rename(&part_path, &exe_path)
                .map_err(|e| OxiError::Execution(format!("写入可执行文件失败: {e}")))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&exe_path, fs::Permissions::from_mode(0o755));
            }
        }
    }

    let size_mb = downloaded as f64 / 1024.0 / 1024.0;
    let found_bin = find_bin_in_dir(target_dir, spec.bins);
    let output_detail = match &found_bin {
        Some(p) => format!(
            "已从官方源下载并安装 {} v{clean_ver}（{size_mb:.2} MB）\n下载源：{url}\n可执行文件：{}",
            spec.name,
            p.display()
        ),
        None => format!(
            "已从官方源下载并解压 {} v{clean_ver}（{size_mb:.2} MB）\n安装目录：{}\n下载源：{url}",
            spec.name,
            target_dir.display()
        ),
    };

    Ok(Some(SoftwareInstallResult {
        software_id: spec.id.to_string(),
        ok: true,
        command: url.to_string(),
        output: output_detail,
        message: format!(
            "{} v{clean_ver} 已安装至 {}",
            spec.name,
            target_dir.display()
        ),
    }))
}

struct ActiveInstallTask {
    state: SoftwareInstallTaskState,
    cancel_tx: Option<watch::Sender<bool>>,
}

/// 后台非阻塞软件下载/安装任务管理器（支持流式进度广播与实时取消）。
#[derive(Clone)]
pub struct SoftwareInstallManager {
    tasks: Arc<Mutex<HashMap<String, ActiveInstallTask>>>,
    events: broadcast::Sender<SoftwareInstallTaskState>,
}

impl Default for SoftwareInstallManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SoftwareInstallManager {
    /// 创建全新的后台安装任务管理器。
    pub fn new() -> Self {
        let (events, _) = broadcast::channel(128);
        Self {
            tasks: Arc::new(Mutex::new(HashMap::new())),
            events,
        }
    }

    /// 订阅所有软件下载/安装进度状态变更。
    pub fn subscribe(&self) -> broadcast::Receiver<SoftwareInstallTaskState> {
        self.events.subscribe()
    }

    /// 返回当前全部内存态任务快照。
    pub fn list_tasks(&self) -> Vec<SoftwareInstallTaskState> {
        self.tasks
            .lock()
            .map(|m| m.values().map(|t| t.state.clone()).collect())
            .unwrap_or_default()
    }

    /// 取消指定软件正在进行的下载或安装任务。
    pub fn cancel_install(&self, software_id: &str) -> bool {
        let Some(tx) = self
            .tasks
            .lock()
            .ok()
            .and_then(|m| m.get(software_id).and_then(|t| t.cancel_tx.clone()))
        else {
            return false;
        };
        let _ = tx.send(true);
        true
    }

    /// 移除已完成、失败或已取消的任务提示记录。
    pub fn dismiss_task(&self, software_id: &str) {
        if let Ok(mut guard) = self.tasks.lock() {
            if guard
                .get(software_id)
                .is_some_and(|t| !is_active_install_phase(&t.state.phase))
            {
                guard.remove(software_id);
            }
        }
    }

    fn update_state(&self, next: SoftwareInstallTaskState, clear_cancel: bool) {
        if let Ok(mut guard) = self.tasks.lock() {
            if let Some(entry) = guard.get_mut(&next.software_id) {
                entry.state = next.clone();
                if clear_cancel {
                    entry.cancel_tx = None;
                }
            }
        }
        let _ = self.events.send(next);
    }

    /// 启动后台非阻塞安装任务并立即返回初始状态快照。
    pub fn start_install(
        &self,
        data_dir: PathBuf,
        software_id: &str,
        version: Option<String>,
        install_path: Option<String>,
        set_parent_as_default: bool,
    ) -> OxiResult<SoftwareInstallTaskState> {
        let spec = find_spec(software_id)?;
        // 必须在写入任务表之前校验当前线程存在 Tokio 运行时上下文，防止跨线程同步调用触发 panic
        let rt_handle = tokio::runtime::Handle::try_current().map_err(|_| {
            OxiError::Execution("未检测到异步运行时上下文，无法启动后台安装任务".to_string())
        })?;
        let chosen_ver = version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(spec.latest_version)
            .to_string();
        let clean_ver = clean_version_folder(&chosen_ver);
        let selected_pkg_ver = version.as_deref().and_then(|v| {
            let trimmed = v.trim();
            if trimmed.is_empty() || trimmed == "latest" || trimmed == "rustup" {
                return None;
            }
            spec.versions
                .iter()
                .find(|opt| opt.version == trimmed || opt.package_version == Some(trimmed))
                .and_then(|opt| opt.package_version)
        });

        // 若已有相同软件的活跃任务，直接复用当前状态避免重复并发下载
        if let Ok(guard) = self.tasks.lock() {
            if let Some(existing) = guard.get(spec.id) {
                if is_active_install_phase(&existing.state.phase) {
                    return Ok(existing.state.clone());
                }
            }
        }

        let custom_dir = install_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        if set_parent_as_default {
            if let Some(ref p) = custom_dir {
                if let Some(root) = infer_root_dir(p, spec.id, &clean_ver) {
                    let _ = set_install_dir(&data_dir, &root.to_string_lossy());
                }
            }
        }

        let root_dir = PathBuf::from(get_install_dir(&data_dir).install_dir);
        let target_dir = custom_dir.unwrap_or_else(|| root_dir.join(spec.id).join(&clean_ver));
        let target_dir_str = target_dir.to_string_lossy().to_string();
        let has_portable = portable_download_url(spec, &clean_ver).is_some();

        let initial_state = SoftwareInstallTaskState {
            software_id: spec.id.to_string(),
            software_name: spec.name.to_string(),
            version: format!("v{clean_ver}"),
            phase: if has_portable {
                "downloading".to_string()
            } else {
                "installing".to_string()
            },
            downloaded_bytes: 0,
            total_bytes: 0,
            speed_bps: 0,
            message: if has_portable {
                format!("正在准备下载 {} v{clean_ver}...", spec.name)
            } else {
                format!("正在后台安装 {} v{clean_ver}...", spec.name)
            },
            install_path: Some(target_dir_str.clone()),
            command: build_install_preview(spec, selected_pkg_ver),
            output: String::new(),
            updated_at_ms: now_ms(),
        };

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        if let Ok(mut guard) = self.tasks.lock() {
            guard.insert(
                spec.id.to_string(),
                ActiveInstallTask {
                    state: initial_state.clone(),
                    cancel_tx: Some(cancel_tx),
                },
            );
        }
        let _ = self.events.send(initial_state.clone());

        let mgr = self.clone();
        let mut base_state = initial_state.clone();
        let pkg_ver_owned = selected_pkg_ver.map(str::to_string);

        rt_handle.spawn(async move {
            let outcome = run_install_pipeline(
                &data_dir,
                spec,
                &clean_ver,
                pkg_ver_owned.as_deref(),
                &target_dir,
                &mut cancel_rx,
                |phase, dl, total, speed, msg| {
                    base_state.phase = phase.to_string();
                    base_state.downloaded_bytes = dl;
                    base_state.total_bytes = total;
                    base_state.speed_bps = speed;
                    base_state.message = msg;
                    base_state.updated_at_ms = now_ms();
                    mgr.update_state(base_state.clone(), false);
                },
            )
            .await;

            match outcome {
                Ok(res) => {
                    base_state.phase = if res.ok {
                        "completed".to_string()
                    } else {
                        "failed".to_string()
                    };
                    base_state.speed_bps = 0;
                    base_state.message = res.message;
                    base_state.command = res.command;
                    base_state.output = res.output;
                    base_state.updated_at_ms = now_ms();
                    mgr.update_state(base_state, true);
                }
                Err(OxiError::Validation(reason)) if reason.contains("已取消") => {
                    base_state.phase = "cancelled".to_string();
                    base_state.speed_bps = 0;
                    base_state.message = format!("已取消安装 {}", spec.name);
                    base_state.output = reason;
                    base_state.updated_at_ms = now_ms();
                    mgr.update_state(base_state, true);
                }
                Err(err) => {
                    base_state.phase = "failed".to_string();
                    base_state.speed_bps = 0;
                    base_state.message = format!("{} 安装失败", spec.name);
                    base_state.output = err.to_string();
                    base_state.updated_at_ms = now_ms();
                    mgr.update_state(base_state, true);
                }
            }
        });

        Ok(initial_state)
    }
}

async fn run_install_pipeline<F>(
    data_dir: &Path,
    spec: &SoftwareSpec,
    clean_ver: &str,
    selected_pkg_ver: Option<&str>,
    target_dir: &Path,
    cancel_rx: &mut watch::Receiver<bool>,
    mut on_progress: F,
) -> OxiResult<SoftwareInstallResult>
where
    F: FnMut(&str, u64, u64, u64, String),
{
    // 0. 优先使用官方便携包流式直链下载与解压（严禁任何情况下回退 winget 污染系统目录）
    if let Some((url, asset_kind)) = portable_download_url(spec, clean_ver) {
        match download_and_extract_portable_streaming(
            spec,
            clean_ver,
            target_dir,
            &url,
            asset_kind,
            cancel_rx,
            &mut on_progress,
        )
        .await?
        {
            Some(res) => {
                if res.ok {
                    record_installed_version_path(data_dir, spec.id, clean_ver, target_dir);
                }
                return Ok(res);
            }
            None => {
                return Err(OxiError::Execution(format!(
                    "未在官方源找到 {} v{clean_ver} 的便携安装包（{url}），已中止安装以避免写入系统目录",
                    spec.name
                )));
            }
        }
    }

    if *cancel_rx.borrow() {
        return Err(OxiError::Validation("已取消安装".to_string()));
    }

    // 服务端软件无便携直链时仅提供官网/Docker 指引，绝不静默调用 winget 写入 C:\Program Files
    if spec.kind == "server" {
        let preview = spec
            .docker_command
            .map(str::to_string)
            .unwrap_or_else(|| format!("请访问官网获取便携包：{}", spec.homepage));
        return Ok(SoftwareInstallResult {
            software_id: spec.id.to_string(),
            ok: false,
            command: preview.clone(),
            output: format!(
                "{} 当前版本暂无官方便携包直链，已阻止写入系统目录。\n建议方式：\n{}\n官网：{}",
                spec.name, preview, spec.homepage
            ),
            message: format!("请使用官网便携包或 Docker 部署 {}", spec.name),
        });
    }

    // 1. npm 全局安装的 AI CLI
    if let Some(pkg) = spec.npm_pkg {
        let target_spec = match selected_pkg_ver {
            Some(ver) => format!("{pkg}@{ver}"),
            None => pkg.to_string(),
        };
        let program = if cfg!(target_os = "windows") {
            "npm.cmd"
        } else {
            "npm"
        };
        on_progress(
            "installing",
            0,
            0,
            0,
            format!("正在通过 npm 安装 {}...", spec.name),
        );
        return run_installer_cmd_cancellable(
            spec.id,
            spec.name,
            program,
            &["install", "-g", target_spec.as_str()],
            cancel_rx,
        )
        .await;
    }

    // 2. Python / uv 工具安装的 CLI（如 Kimi CLI）
    if let Some(pkg) = spec.pip_pkg {
        let uv_exists = run_quiet_first_line("uv", &["--version"]).await.is_some();
        on_progress("installing", 0, 0, 0, format!("正在安装 {}...", spec.name));
        if uv_exists {
            return run_installer_cmd_cancellable(
                spec.id,
                spec.name,
                "uv",
                &["tool", "install", pkg],
                cancel_rx,
            )
            .await;
        }
        let pip_bin = if cfg!(target_os = "windows") {
            "pip"
        } else {
            "pip3"
        };
        return run_installer_cmd_cancellable(
            spec.id,
            spec.name,
            pip_bin,
            &["install", "--user", pkg],
            cancel_rx,
        )
        .await;
    }

    // 3. macOS Homebrew 安装（Windows 端已彻底移除 winget 自动安装分支，避免污染系统目录与丢失进度条）
    #[cfg(target_os = "macos")]
    if let Some(formula) = spec.brew_formula {
        on_progress(
            "installing",
            0,
            0,
            0,
            format!("正在通过 brew 安装 {}...", spec.name),
        );
        return run_installer_cmd_cancellable(
            spec.id,
            spec.name,
            "brew",
            &["install", formula],
            cancel_rx,
        )
        .await;
    }

    // 5. 当前平台暂无内置包管理器安装项：返回友好指引说明
    let preview = build_install_preview(spec, selected_pkg_ver);
    Ok(SoftwareInstallResult {
        software_id: spec.id.to_string(),
        ok: false,
        command: preview.clone(),
        output: format!(
            "{} 当前平台未提供一键静默包管理器安装项。\n建议方式：\n{}\n官网：{}",
            spec.name, preview, spec.homepage
        ),
        message: format!("请使用官网或 Docker 命令部署 {}", spec.name),
    })
}

async fn probe_spec(
    spec: &'static SoftwareSpec,
    install_dir: PathBuf,
    data_dir: PathBuf,
    matched_service: Option<(String, bool)>,
) -> SoftwareCatalogItem {
    let settings = load_settings(&data_dir);
    let recorded_vers = settings.installed_versions.get(spec.id);
    let mut executable_path: Option<String> = None;
    let mut installed_version: Option<String> = None;

    // 先扫描受管多版本目录（优先自定义持久化路径映射，其次 `<install_dir>/<id>/<ver>`）
    let mut version_options = Vec::with_capacity(spec.versions.len());
    for v in spec.versions {
        let clean_ver = clean_version_folder(v.version);
        let default_ver_dir = install_dir.join(spec.id).join(&clean_ver);
        let recorded_dir = recorded_vers
            .and_then(|m| m.get(&clean_ver))
            .map(PathBuf::from);
        let (found_ver_dir, found_ver_bin) = if let Some(ref custom_dir) = recorded_dir {
            if let Some(bin) = find_bin_in_dir(custom_dir, spec.bins) {
                (Some(custom_dir.clone()), Some(bin))
            } else {
                let bin = find_bin_in_dir(&default_ver_dir, spec.bins);
                (bin.as_ref().map(|_| default_ver_dir.clone()), bin)
            }
        } else {
            let bin = find_bin_in_dir(&default_ver_dir, spec.bins);
            (bin.as_ref().map(|_| default_ver_dir.clone()), bin)
        };
        if executable_path.is_none() {
            if let Some(ref bin_path) = found_ver_bin {
                executable_path = Some(bin_path.to_string_lossy().to_string());
                installed_version = Some(format!("v{clean_ver}"));
            }
        }
        version_options.push(SoftwareVersionOption {
            version: v.version.to_string(),
            label: v.label.to_string(),
            package_version: v.package_version.map(str::to_string),
            installed: found_ver_bin.is_some(),
            install_path: found_ver_dir.map(|d| d.to_string_lossy().to_string()),
        });
    }

    // 再扫描已记录但不在静态版本列表中的自定义版本目录
    if executable_path.is_none() {
        if let Some(vers_map) = recorded_vers {
            for (ver_key, dir_str) in vers_map {
                let dir_path = PathBuf::from(dir_str);
                if let Some(bin_path) = find_bin_in_dir(&dir_path, spec.bins) {
                    executable_path = Some(bin_path.to_string_lossy().to_string());
                    installed_version = Some(format!("v{ver_key}"));
                    break;
                }
            }
        }
    }

    // 若受管版本目录未命中，再检查 `<install_dir>/<id>` 整体目录
    if executable_path.is_none() {
        let base_dir = install_dir.join(spec.id);
        if let Some(bin_path) = find_bin_in_dir(&base_dir, spec.bins) {
            let found = bin_path.to_string_lossy().to_string();
            let ver_line = run_quiet_first_line(&found, spec.version_args).await;
            installed_version = ver_line
                .as_deref()
                .map(parse_concise_version)
                .or_else(|| Some("已安装".to_string()));
            executable_path = Some(found);
        }
    }

    // 最后回退扫描系统 PATH、WinGet Links/Packages 及常见 Windows 目录
    if executable_path.is_none() {
        for bin in spec.bins {
            if let Some(found) = locate_binary(&install_dir, spec, bin).await {
                let ver_line = run_quiet_first_line(&found, spec.version_args).await;
                installed_version = ver_line
                    .as_deref()
                    .map(parse_concise_version)
                    .or_else(|| Some("已安装".to_string()));
                executable_path = Some(found);
                break;
            }
        }
    }

    let installed = executable_path.is_some();
    let config_info = resolve_config_path(&data_dir, spec);
    let clean_latest = clean_version_folder(spec.latest_version);
    let install_mode = if portable_download_url(spec, &clean_latest).is_some() {
        "portable"
    } else if spec.npm_pkg.is_some()
        || spec.pip_pkg.is_some()
        || (cfg!(target_os = "macos") && spec.brew_formula.is_some())
    {
        "package_manager"
    } else {
        "manual"
    };
    let (managed_service_id, running) = match matched_service {
        Some((id, is_running)) => (Some(id), is_running),
        None => (None, false),
    };

    let active_version = load_settings(&data_dir)
        .active_versions
        .get(spec.id)
        .cloned();
    let quick_service_supported = crate::service_bootstrap::supports_quick_service(spec.id);

    SoftwareCatalogItem {
        id: spec.id.to_string(),
        name: spec.name.to_string(),
        category: spec.category.to_string(),
        description: spec.description.to_string(),
        homepage: spec.homepage.to_string(),
        kind: spec.kind.to_string(),
        latest_version: spec.latest_version.to_string(),
        installed,
        installed_version,
        executable_path,
        running,
        managed_service_id,
        default_port: spec.default_port,
        connect_kind: spec.connect_kind,
        has_config: config_info.is_some(),
        config_path_hint: config_info.map(|(p, _, _)| p.to_string_lossy().to_string()),
        install_command_preview: build_install_preview(spec, None),
        install_mode: install_mode.to_string(),
        docker_command: spec.docker_command.map(str::to_string),
        available_versions: version_options,
        active_version,
        quick_service_supported,
    }
}

/// 并发静默探测全部 39 款本地软件与服务的安装状态、版本与运行态。
pub async fn probe_software_catalog(
    data_dir: &Path,
    services: &[ManagedServiceStatus],
) -> Vec<SoftwareCatalogItem> {
    let install_dir = PathBuf::from(get_install_dir(data_dir).install_dir);
    let data_dir_buf = data_dir.to_path_buf();
    let mut set = JoinSet::new();

    for (idx, spec) in SOFTWARE_SPECS.iter().enumerate() {
        let dir = install_dir.clone();
        let ddir = data_dir_buf.clone();
        let lower_name = spec.name.to_ascii_lowercase();
        let lower_id = spec.id.to_ascii_lowercase();
        let matched = services
            .iter()
            .find(|svc| {
                let svc_name = svc.config.name.to_ascii_lowercase();
                let svc_cmd = svc.config.command.to_ascii_lowercase();
                svc_name.contains(&lower_name)
                    || svc_name.contains(&lower_id)
                    || spec.bins.iter().any(|b| svc_cmd.contains(b))
            })
            .map(|svc| (svc.config.id.clone(), svc.running));

        set.spawn(async move { (idx, probe_spec(spec, dir, ddir, matched).await) });
    }

    let mut out = Vec::with_capacity(SOFTWARE_SPECS.len());
    while let Some(Ok(item)) = set.join_next().await {
        out.push(item);
    }
    out.sort_by_key(|(idx, _)| *idx);
    out.into_iter().map(|(_, item)| item).collect()
}

/// 优先通过官方便携版直链下载解压到用户指定目录；否则回退本机包管理器静默安装（Windows 绝不闪窗）。
pub async fn install_software(
    data_dir: &Path,
    software_id: &str,
    version: Option<&str>,
    install_path: Option<&str>,
    set_parent_as_default: bool,
) -> OxiResult<SoftwareInstallResult> {
    let spec = find_spec(software_id)?;
    let chosen_ver = version
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(spec.latest_version);
    let clean_ver = clean_version_folder(chosen_ver);
    let selected_pkg_ver = version.and_then(|v| {
        let trimmed = v.trim();
        if trimmed.is_empty() || trimmed == "latest" || trimmed == "rustup" {
            return None;
        }
        spec.versions
            .iter()
            .find(|opt| opt.version == trimmed || opt.package_version == Some(trimmed))
            .and_then(|opt| opt.package_version)
    });

    // 若用户自定义路径并勾选「上级目录设为默认根目录」，先持久化根目录
    let custom_dir = install_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    if set_parent_as_default {
        if let Some(ref p) = custom_dir {
            if let Some(root) = infer_root_dir(p, spec.id, &clean_ver) {
                let _ = set_install_dir(data_dir, &root.to_string_lossy());
            }
        }
    }

    let root_dir = PathBuf::from(get_install_dir(data_dir).install_dir);
    let target_dir = custom_dir.unwrap_or_else(|| root_dir.join(spec.id).join(&clean_ver));
    let (_tx, mut cancel_rx) = watch::channel(false);
    run_install_pipeline(
        data_dir,
        spec,
        &clean_ver,
        selected_pkg_ver,
        &target_dir,
        &mut cancel_rx,
        |_, _, _, _, _| {},
    )
    .await
}

fn format_installer_result(
    software_id: &str,
    software_name: &str,
    program: &str,
    display_cmd: String,
    output: std::process::Output,
) -> SoftwareInstallResult {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = [stdout.trim(), stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let exit_code = output.status.code();
    let already_installed =
        program.eq_ignore_ascii_case("winget") && is_winget_already_installed(exit_code, &combined);
    let ok = output.status.success() || already_installed;
    let message = if already_installed {
        format!("{software_name} 已在本机安装（当前已是最新可用版本）")
    } else if output.status.success() {
        format!("{software_name} 安装完成")
    } else {
        format!("{software_name} 安装未成功（退出码 {:?}）", exit_code)
    };

    SoftwareInstallResult {
        software_id: software_id.to_string(),
        ok,
        command: display_cmd,
        output: combined,
        message,
    }
}

async fn run_installer_cmd_cancellable(
    software_id: &str,
    software_name: &str,
    program: &str,
    args: &[&str],
    cancel_rx: &mut watch::Receiver<bool>,
) -> OxiResult<SoftwareInstallResult> {
    let display_cmd = format!("{program} {}", args.join(" "));
    let mut cmd = Command::new(program);
    cmd.args(args);
    let output = run_cancellable_cmd(cmd, cancel_rx, INSTALL_TIMEOUT)
        .await
        .map_err(|e| {
            if e == "__OXI_CANCELLED__" {
                OxiError::Validation("已取消安装".to_string())
            } else if e == "__OXI_TIMEOUT__" {
                OxiError::Execution(format!("安装 {software_name} 超时（180 秒）"))
            } else {
                OxiError::Execution(format!("调用 `{program}` 失败：{e}"))
            }
        })?;
    Ok(format_installer_result(
        software_id,
        software_name,
        program,
        display_cmd,
        output,
    ))
}

/// 读取指定软件对应的本地配置文件（若尚不存在则返回默认模板）。
pub fn read_software_config(data_dir: &Path, software_id: &str) -> OxiResult<SoftwareConfigFile> {
    let spec = find_spec(software_id)?;
    let (path, language, template) = resolve_config_path(data_dir, spec)
        .ok_or_else(|| OxiError::Validation(format!("{} 暂不支持在线配置文件编辑", spec.name)))?;
    let exists = path.exists();
    let content = if exists {
        fs::read_to_string(&path).map_err(|e| {
            OxiError::Execution(format!("读取配置文件失败 ({}): {e}", path.display()))
        })?
    } else {
        template.clone()
    };
    Ok(SoftwareConfigFile {
        software_id: spec.id.to_string(),
        file_path: path.to_string_lossy().to_string(),
        exists,
        content,
        default_content: template,
        language,
    })
}

/// 将编辑后的配置内容写回软件对应的受控配置文件路径。
pub fn write_software_config(
    data_dir: &Path,
    software_id: &str,
    content: &str,
) -> OxiResult<SoftwareConfigFile> {
    let spec = find_spec(software_id)?;
    let (path, language, template) = resolve_config_path(data_dir, spec)
        .ok_or_else(|| OxiError::Validation(format!("{} 暂不支持在线配置文件编辑", spec.name)))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            OxiError::Execution(format!("创建配置目录失败 ({}): {e}", parent.display()))
        })?;
    }
    fs::write(&path, content)
        .map_err(|e| OxiError::Execution(format!("写入配置文件失败 ({}): {e}", path.display())))?;
    Ok(SoftwareConfigFile {
        software_id: spec.id.to_string(),
        file_path: path.to_string_lossy().to_string(),
        exists: true,
        content: content.to_string(),
        default_content: template,
        language,
    })
}

fn software_logs_dir(data_dir: &Path, software_id: &str) -> PathBuf {
    data_dir
        .join("soft-services")
        .join("logs")
        .join(software_id)
}

/// 按白名单软件 ID 与用途（`install` / `config` / `logs`）安全打开对应本地目录。
pub fn open_software_dir(data_dir: &Path, software_id: &str, scope: &str) -> OxiResult<()> {
    let spec = find_spec(software_id)?;
    let target = match scope {
        "config" => {
            if let Some((cfg_path, _, _)) = resolve_config_path(data_dir, spec) {
                cfg_path.parent().map(Path::to_path_buf).unwrap_or_else(|| {
                    PathBuf::from(get_install_dir(data_dir).install_dir).join(spec.id)
                })
            } else {
                PathBuf::from(get_install_dir(data_dir).install_dir).join(spec.id)
            }
        }
        "logs" => software_logs_dir(data_dir, spec.id),
        _ => resolve_existing_install_dir(data_dir, spec),
    };
    fs::create_dir_all(&target)
        .map_err(|e| OxiError::Execution(format!("创建目录失败 ({}): {e}", target.display())))?;
    open_path_in_os(&target)
}

fn resolve_existing_install_dir(data_dir: &Path, spec: &SoftwareSpec) -> PathBuf {
    let settings = load_settings(data_dir);
    if let Some(vers) = settings.installed_versions.get(spec.id) {
        for p in vers.values() {
            let path = PathBuf::from(p);
            if path.is_dir() {
                return path;
            }
        }
    }
    let root_base = PathBuf::from(get_install_dir(data_dir).install_dir).join(spec.id);
    if let Some(bin_path) = find_bin_in_dir(&root_base, spec.bins) {
        if let Some(parent) = bin_path.parent() {
            return parent.to_path_buf();
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(wid) = spec.winget_id {
            if let Some(bin_path) = find_winget_package_bin(wid, spec.bins) {
                if let Some(parent) = bin_path.parent() {
                    return parent.to_path_buf();
                }
            }
        }
        if let Some(bin_path) = find_common_windows_bin(spec) {
            if let Some(parent) = bin_path.parent() {
                return parent.to_path_buf();
            }
        }
    }
    root_base
}

/// 读取指定软件的运行日志与错误日志（合并关联托管进程最近输出）。
pub fn read_software_logs(
    data_dir: &Path,
    software_id: &str,
    managed_lines: Vec<String>,
) -> OxiResult<SoftwareLogsResult> {
    let spec = find_spec(software_id)?;
    let log_dir = software_logs_dir(data_dir, spec.id);
    let mut stdout_lines = fs::read_to_string(log_dir.join("runtime.log"))
        .map(|s| s.lines().map(str::to_string).collect::<Vec<_>>())
        .unwrap_or_default();
    if !managed_lines.is_empty() {
        stdout_lines.extend(managed_lines);
    }
    let stderr_lines = fs::read_to_string(log_dir.join("error.log"))
        .map(|s| s.lines().map(str::to_string).collect::<Vec<_>>())
        .unwrap_or_default();

    Ok(SoftwareLogsResult {
        software_id: spec.id.to_string(),
        log_dir: log_dir.to_string_lossy().to_string(),
        stdout_lines,
        stderr_lines,
    })
}

/// 清空指定软件受控日志文件。
pub fn clear_software_logs(data_dir: &Path, software_id: &str) -> OxiResult<()> {
    let spec = find_spec(software_id)?;
    let log_dir = software_logs_dir(data_dir, spec.id);
    if log_dir.is_dir() {
        let _ = fs::write(log_dir.join("runtime.log"), "");
        let _ = fs::write(log_dir.join("error.log"), "");
    }
    Ok(())
}

/// 安全卸载受管版本目录或 OxiHelm 自身记录的自定义版本目录（严格校验边界防止越界误删）。
pub fn uninstall_software_version(
    data_dir: &Path,
    software_id: &str,
    version: &str,
) -> OxiResult<()> {
    let spec = find_spec(software_id)?;
    let clean_ver = clean_version_folder(version);
    let base = PathBuf::from(get_install_dir(data_dir).install_dir).join(spec.id);
    let default_target = base.join(&clean_ver);

    let settings = load_settings(data_dir);
    let recorded_target = settings
        .installed_versions
        .get(spec.id)
        .and_then(|m| m.get(&clean_ver))
        .map(PathBuf::from);

    if let Some(custom_path) = recorded_target {
        if custom_path.exists() {
            let canon_target = fs::canonicalize(&custom_path)
                .map_err(|e| OxiError::Execution(format!("校验自定义安装目录失败: {e}")))?;
            if is_safe_custom_uninstall_target(&canon_target) {
                fs::remove_dir_all(&canon_target).map_err(|e| {
                    OxiError::Execution(format!(
                        "删除自定义版本目录失败 ({}): {e}",
                        canon_target.display()
                    ))
                })?;
            } else {
                return Err(OxiError::Validation(
                    "已拦截删除过浅或受保护的系统目录".to_string(),
                ));
            }
        }
        remove_installed_version_path(data_dir, spec.id, &clean_ver);
        return Ok(());
    }

    if !default_target.exists() {
        remove_installed_version_path(data_dir, spec.id, &clean_ver);
        return Ok(());
    }
    let canon_base = fs::canonicalize(&base)
        .map_err(|e| OxiError::Execution(format!("校验安装根目录失败: {e}")))?;
    let canon_target = fs::canonicalize(&default_target)
        .map_err(|e| OxiError::Execution(format!("校验目标版本目录失败: {e}")))?;
    if !canon_target.starts_with(&canon_base) || canon_target == canon_base {
        return Err(OxiError::Validation("已拦截越界目录删除操作".to_string()));
    }
    fs::remove_dir_all(&canon_target).map_err(|e| {
        OxiError::Execution(format!(
            "删除版本目录失败 ({}): {e}",
            canon_target.display()
        ))
    })?;
    remove_installed_version_path(data_dir, spec.id, &clean_ver);
    Ok(())
}

fn is_safe_custom_uninstall_target(canon_path: &Path) -> bool {
    if canon_path.components().count() < 4 {
        return false;
    }
    if let Some(home) = dirs::home_dir() {
        if let Ok(canon_home) = fs::canonicalize(home) {
            if canon_path == canon_home {
                return false;
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        for env_key in ["SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(val) = std::env::var_os(env_key) {
                if let Ok(canon_sys) = fs::canonicalize(val) {
                    if canon_path == canon_sys {
                        return false;
                    }
                }
            }
        }
    }
    true
}

/// 安全打开白名单软件的官方主页。
pub fn open_software_homepage(software_id: &str) -> OxiResult<()> {
    let spec = find_spec(software_id)?;
    let url = spec.homepage;
    if !url.starts_with("https://") {
        return Err(OxiError::Validation(
            "仅允许打开 HTTPS 官方链接".to_string(),
        ));
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|e| OxiError::Execution(format!("打开浏览器失败: {e}")))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|e| OxiError::Execution(format!("打开浏览器失败: {e}")))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| OxiError::Execution(format!("打开浏览器失败: {e}")))?;
        Ok(())
    }
}

/// 将指定已安装的语言运行时版本切换为当前用户默认全局 PATH。
pub fn activate_software_version(
    data_dir: &Path,
    software_id: &str,
    version: &str,
) -> OxiResult<String> {
    let spec = find_spec(software_id)?;
    let clean_ver = clean_version_folder(version);
    let install_root = PathBuf::from(get_install_dir(data_dir).install_dir);
    let managed_software_root = install_root.join(spec.id);
    let settings = load_settings(data_dir);

    let ver_dir = settings
        .installed_versions
        .get(spec.id)
        .and_then(|m| m.get(&clean_ver))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| managed_software_root.join(&clean_ver));

    let bin_path = find_bin_in_dir(&ver_dir, spec.bins).ok_or_else(|| {
        OxiError::NotFound(format!(
            "未在 {} 中找到 {} 可执行文件，请先完成该版本安装",
            ver_dir.display(),
            spec.name
        ))
    })?;
    let bin_dir = bin_path
        .parent()
        .ok_or_else(|| OxiError::Execution("无法定位可执行文件所在目录".to_string()))?;
    let home_root = if bin_dir
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("bin"))
    {
        bin_dir.parent()
    } else {
        Some(bin_dir)
    };

    let msg = crate::env_switch::activate_runtime_path(
        spec.id,
        &managed_software_root,
        bin_dir,
        home_root,
    )?;

    let mut next_settings = load_settings(data_dir);
    next_settings
        .active_versions
        .insert(spec.id.to_string(), clean_ver);
    let _ = save_settings(data_dir, &next_settings);
    Ok(msg)
}

/// 为一键启动服务定位指定软件的服务端守护进程二进制（优先使用指定已安装版本目录）。
pub(crate) fn resolve_software_version_bin(
    data_dir: &Path,
    software_id: &str,
    version: Option<&str>,
) -> OxiResult<(String, String, String, PathBuf, Option<u16>)> {
    let spec = find_spec(software_id)?;
    let server_bins: &[&str] = match spec.id {
        "mysql" | "mariadb" => &["mysqld", "mariadbd"],
        "postgresql" => &["postgres"],
        "redis" => &["redis-server"],
        "nginx" => &["nginx"],
        "caddy" => &["caddy"],
        "minio" => &["minio"],
        "mongodb" => &["mongod"],
        _ => spec.bins,
    };

    let install_root = PathBuf::from(get_install_dir(data_dir).install_dir);
    let software_root = install_root.join(spec.id);
    let settings = load_settings(data_dir);

    let mut candidate_dirs: Vec<(String, PathBuf)> = Vec::new();
    if let Some(ver_raw) = version.map(str::trim).filter(|s| !s.is_empty()) {
        let clean = clean_version_folder(ver_raw);
        if let Some(recorded) = settings
            .installed_versions
            .get(spec.id)
            .and_then(|m| m.get(&clean))
        {
            candidate_dirs.push((clean.clone(), PathBuf::from(recorded)));
        }
        candidate_dirs.push((clean.clone(), software_root.join(&clean)));
    }
    if let Some(vers) = settings.installed_versions.get(spec.id) {
        for (v, p) in vers {
            candidate_dirs.push((v.clone(), PathBuf::from(p)));
        }
    }
    if let Ok(entries) = fs::read_dir(&software_root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let ver_name = p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("default")
                    .to_string();
                candidate_dirs.push((ver_name, p));
            }
        }
    }

    for (ver_label, dir) in candidate_dirs {
        if let Some(bin) = find_bin_in_dir(&dir, server_bins) {
            return Ok((
                spec.name.to_string(),
                spec.category.to_string(),
                clean_version_folder(&ver_label),
                bin,
                spec.default_port,
            ));
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(wid) = spec.winget_id {
            if let Some(bin) = find_winget_package_bin(wid, server_bins) {
                return Ok((
                    spec.name.to_string(),
                    spec.category.to_string(),
                    clean_version_folder(version.unwrap_or(spec.latest_version)),
                    bin,
                    spec.default_port,
                ));
            }
        }
        if let Some(bin) = find_common_windows_bin(spec) {
            if let Some(parent) = bin.parent() {
                if let Some(srv) = find_bin_in_dir(parent, server_bins) {
                    return Ok((
                        spec.name.to_string(),
                        spec.category.to_string(),
                        clean_version_folder(version.unwrap_or(spec.latest_version)),
                        srv,
                        spec.default_port,
                    ));
                }
            }
        }
    }

    Err(OxiError::NotFound(format!(
        "未检测到已安装的 {} 服务端主程序（{}），请先在「版本管理」中完成安装",
        spec.name,
        server_bins.join(" / ")
    )))
}
