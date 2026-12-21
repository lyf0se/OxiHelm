//! 39 款本地开发软件与服务目录管理、并发静默探测、安装目录持久化、安全安装与配置读写。
//!
//! 安全边界：
//! - Windows 下所有子进程均附加 `CREATE_NO_WINDOW`（`0x0800_0000`），绝不闪窗或抢占焦点；
//! - 安装与官网跳转严格校验白名单 `software_id`，绝不拼接 shell 执行任意字符串；
//! - 配置文件读写路径完全由 Rust 按 `software_id` 固定映射，拒绝任意外部路径穿越。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use oxihelm_types::{
    ConnectionKind, ManagedServiceStatus, OxiError, OxiResult, SoftwareCatalogItem,
    SoftwareConfigFile, SoftwareInstallDirInfo, SoftwareInstallResult, SoftwareVersionOption,
};
use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::task::JoinSet;

/// 单项环境探测超时时间。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// 软件包管理器真实安装最大超时时间。
const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);

/// 软件安装目录设置文件。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SoftServicesSettings {
    install_dir: Option<String>,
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
        latest_version: "v2.4.71",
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
            VersionSpec { version: "v2.4.71", label: "2.4.71（推荐）", package_version: None },
            VersionSpec { version: "v2.4.62", label: "2.4.62（稳定）", package_version: Some("2.4.62") },
        ],
    },
    SoftwareSpec {
        id: "caddy",
        name: "Caddy",
        category: "Web 服务器",
        description: "自带自动 HTTPS 的现代 Web 服务器",
        homepage: "https://caddyserver.com/",
        kind: "server",
        latest_version: "v2.11.9",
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
            VersionSpec { version: "v2.11.9", label: "2.11.9（推荐）", package_version: None },
            VersionSpec { version: "v2.9.1", label: "2.9.1（LTS）", package_version: Some("2.9.1") },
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
        config: ConfigLocator::None,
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
        latest_version: "v1.31.10",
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
            VersionSpec { version: "v1.31.10", label: "1.31.10（主线）", package_version: None },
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
        latest_version: "v11.0.29",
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
            VersionSpec { version: "v11.0.29", label: "11.0.29（推荐）", package_version: None },
            VersionSpec { version: "v10.1.36", label: "10.1.36（LTS）", package_version: Some("10.1.36") },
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
        latest_version: "v9.2.0",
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
            VersionSpec { version: "v9.2.0", label: "9.2.0（创新版）", package_version: None },
            VersionSpec { version: "v8.4.4", label: "8.4.4（LTS 推荐）", package_version: Some("8.4.4") },
            VersionSpec { version: "v8.0.41", label: "8.0.41（经典）", package_version: Some("8.0.41") },
        ],
    },
    SoftwareSpec {
        id: "mariadb",
        name: "MariaDB",
        category: "数据库服务器",
        description: "MySQL 社区分支关系型数据库",
        homepage: "https://mariadb.org/",
        kind: "server",
        latest_version: "v13.2.1",
        bins: &["mariadbd", "mariadb"],
        version_args: &["--version"],
        winget_id: Some("MariaDB.Server"),
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: Some("mariadb"),
        docker_command: Some("docker run -d --name oxi-mariadb -p 3307:3306 -e MARIADB_ROOT_PASSWORD=<你的密码> mariadb:11"),
        default_port: Some(3307),
        connect_kind: Some(ConnectionKind::Mysql),
        config: ConfigLocator::InstallDir {
            rel: "my.ini",
            lang: "ini",
            template: "[mysqld]\nport=3307\ncharacter-set-server=utf8mb4\n",
        },
        versions: &[
            VersionSpec { version: "v13.2.1", label: "13.2.1（推荐）", package_version: None },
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
        latest_version: "v19.0",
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
            VersionSpec { version: "v19.0", label: "19.0（最新）", package_version: None },
            VersionSpec { version: "v17.4", label: "17.4（稳定）", package_version: Some("17.4") },
            VersionSpec { version: "v16.8", label: "16.8（兼容）", package_version: Some("16.8") },
        ],
    },
    SoftwareSpec {
        id: "mongodb",
        name: "MongoDB",
        category: "数据库服务器",
        description: "流行开源文档型 NoSQL 数据库",
        homepage: "https://www.mongodb.com/",
        kind: "server",
        latest_version: "v9.0.8",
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
            VersionSpec { version: "v9.0.8", label: "9.0.8（推荐）", package_version: None },
            VersionSpec { version: "v8.0.5", label: "8.0.5（稳定）", package_version: Some("8.0.5") },
        ],
    },
    SoftwareSpec {
        id: "neo4j",
        name: "Neo4j",
        category: "数据库服务器",
        description: "高性能原生图数据库（HTTP :7474 / Bolt :7687）",
        homepage: "https://neo4j.com/",
        kind: "server",
        latest_version: "v2026.10.2",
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
            VersionSpec { version: "v2026.10.2", label: "2026.10.2（推荐）", package_version: None },
            VersionSpec { version: "v5.26.0", label: "5.26.0（LTS）", package_version: Some("5.26.0") },
        ],
    },
    SoftwareSpec {
        id: "qdrant",
        name: "Qdrant",
        category: "数据库服务器",
        description: "AI 应用专用高性能向量搜索引擎（:6333）",
        homepage: "https://qdrant.tech/",
        kind: "server",
        latest_version: "v1.20.3",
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
            VersionSpec { version: "v1.20.3", label: "1.20.3（推荐）", package_version: None },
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
        latest_version: "v8.12.1",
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
            VersionSpec { version: "v8.12.1", label: "8.12.1（推荐）", package_version: None },
            VersionSpec { version: "v7.4.2", label: "7.4.2（稳定）", package_version: Some("7.4.2") },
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
        latest_version: "v4.4.1",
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
            VersionSpec { version: "v4.4.1", label: "4.4.1（推荐）", package_version: None },
            VersionSpec { version: "v3.13.7", label: "3.13.7（兼容）", package_version: Some("3.13.7") },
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
        latest_version: "v24.22.0",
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
            VersionSpec { version: "v24.22.0", label: "24.22.0（最新）", package_version: None },
            VersionSpec { version: "v22.14.0", label: "22.14.0（LTS）", package_version: Some("22.14.0") },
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
        latest_version: "v21.0.10",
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
            VersionSpec { version: "v21.0.10", label: "JDK 21（LTS 推荐）", package_version: None },
            VersionSpec { version: "v17.0.14", label: "JDK 17（LTS）", package_version: Some("17.0.14") },
            VersionSpec { version: "v25.0.0", label: "JDK 25（最新）", package_version: None },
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
        latest_version: "v3.12.15",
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
            VersionSpec { version: "v3.12.15", label: "3.12.15（推荐）", package_version: None },
            VersionSpec { version: "v3.13.2", label: "3.13.2（最新）", package_version: Some("3.13.2") },
            VersionSpec { version: "v3.11.11", label: "3.11.11（兼容）", package_version: Some("3.11.11") },
        ],
    },
    SoftwareSpec {
        id: "php",
        name: "PHP",
        category: "语言 & 运行时",
        description: "流行 Web 服务端脚本语言（NTS x64）",
        homepage: "https://www.php.net/",
        kind: "runtime",
        latest_version: "v8.6.0",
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
            VersionSpec { version: "v8.6.0", label: "8.6.0（最新）", package_version: None },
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
            VersionSpec { version: "v1.2.5", label: "1.2.5（推荐）", package_version: None },
            VersionSpec { version: "v1.1.45", label: "1.1.45（稳定）", package_version: Some("1.1.45") },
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
            VersionSpec { version: "v2.2.4", label: "2.2.4（推荐）", package_version: None },
            VersionSpec { version: "v2.1.10", label: "2.1.10（稳定）", package_version: Some("2.1.10") },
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
        latest_version: "v9.9.3",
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
            VersionSpec { version: "v9.9.3", label: "9.9.3（推荐）", package_version: None },
            VersionSpec { version: "v8.12.1", label: "8.12.1（兼容）", package_version: Some("8.12.1") },
        ],
    },
    SoftwareSpec {
        id: "erlang",
        name: "Erlang",
        category: "语言 & 运行时",
        description: "高并发分布式函数式语言运行时（RabbitMQ 依赖）",
        homepage: "https://www.erlang.org/",
        kind: "runtime",
        latest_version: "v29.1.3",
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
            VersionSpec { version: "v29.1.3", label: "OTP 29（最新）", package_version: None },
            VersionSpec { version: "v27.2", label: "OTP 27（稳定）", package_version: Some("27.2") },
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
            VersionSpec { version: "v3.29.2", label: "3.29.2（稳定）", package_version: None },
            VersionSpec { version: "v3.27.4", label: "3.27.4（兼容）", package_version: Some("3.27.4") },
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
        latest_version: "v4.0.10-1",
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
            VersionSpec { version: "v4.0.10-1", label: "4.0.10-1（推荐）", package_version: None },
            VersionSpec { version: "v3.4.2", label: "3.4.2（稳定）", package_version: Some("3.4.2") },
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
        bins: &["rustc"],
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
        latest_version: "v2.56.0",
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
            VersionSpec { version: "v2.56.0", label: "2.56.0（推荐）", package_version: None },
            VersionSpec { version: "v2.48.1", label: "2.48.1（稳定）", package_version: Some("2.48.1") },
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
        config: ConfigLocator::None,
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
        latest_version: "v1.0.7",
        bins: &["rustfs"],
        version_args: &["--version"],
        winget_id: None,
        npm_pkg: None,
        pip_pkg: None,
        brew_formula: None,
        docker_command: Some("docker run -d --name oxi-rustfs -p 9000:9000 -p 9001:9001 rustfs/rustfs:latest"),
        default_port: Some(9000),
        connect_kind: None,
        config: ConfigLocator::None,
        versions: &[
            VersionSpec { version: "v1.0.7", label: "1.0.7（推荐）", package_version: None },
            VersionSpec { version: "v1.0.0", label: "1.0.0（稳定）", package_version: Some("1.0.0") },
        ],
    },
];

fn settings_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("soft_services_settings.json")
}

/// 返回默认安装目录 `<data_dir>/soft-services/apps`。
pub fn default_install_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("soft-services").join("apps")
}

/// 读取当前生效的安装目录配置。
pub fn get_install_dir(data_dir: &Path) -> SoftwareInstallDirInfo {
    let default_dir = default_install_dir(data_dir);
    let custom = fs::read_to_string(settings_file_path(data_dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<SoftServicesSettings>(&raw).ok())
        .and_then(|s| s.install_dir)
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

/// 更新并持久化本地软件安装目录（自动创建目录）。
pub fn set_install_dir(data_dir: &Path, new_dir: &str) -> OxiResult<SoftwareInstallDirInfo> {
    let trimmed = new_dir.trim();
    if trimmed.is_empty() {
        return Err(OxiError::Validation("安装目录不能为空".to_string()));
    }
    let target = PathBuf::from(trimmed);
    fs::create_dir_all(&target).map_err(|e| {
        OxiError::Execution(format!("创建安装目录失败 ({}): {e}", target.display()))
    })?;
    fs::create_dir_all(data_dir)
        .map_err(|e| OxiError::Storage(format!("创建数据目录失败: {e}")))?;

    let settings = SoftServicesSettings {
        install_dir: Some(target.to_string_lossy().to_string()),
    };
    let json = serde_json::to_string_pretty(&settings)
        .map_err(|e| OxiError::Storage(format!("序列化安装目录配置失败: {e}")))?;
    fs::write(settings_file_path(data_dir), json)
        .map_err(|e| OxiError::Storage(format!("保存安装目录配置失败: {e}")))?;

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

/// 从命令行 `--version` 等输出中提取简洁版本号（如 `v24.22.0`、`v2.56.0.windows.2`）。
pub fn parse_concise_version(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "latest".to_string();
    }
    for token in trimmed.split_whitespace() {
        let cleaned =
            token.trim_matches(|c: char| matches!(c, ',' | ';' | '(' | ')' | '[' | ']' | '"'));
        let no_v = cleaned
            .strip_prefix("go")
            .or_else(|| cleaned.strip_prefix('v'))
            .or_else(|| cleaned.strip_prefix('V'))
            .unwrap_or(cleaned);
        if no_v.chars().next().is_some_and(|c| c.is_ascii_digit()) && no_v.contains('.') {
            return format!("v{no_v}");
        }
    }
    trimmed.chars().take(32).collect()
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

    for dir in dirs_to_check {
        for ext in exts {
            out.push(dir.join(format!("{bin}{ext}")));
        }
    }
    out
}

async fn locate_binary(install_dir: &Path, software_id: &str, bin: &str) -> Option<String> {
    for candidate in candidate_local_paths(install_dir, software_id, bin) {
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    #[cfg(target_os = "windows")]
    {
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

async fn probe_spec(
    spec: &'static SoftwareSpec,
    install_dir: PathBuf,
    data_dir: PathBuf,
    matched_service: Option<(String, bool)>,
) -> SoftwareCatalogItem {
    let mut executable_path: Option<String> = None;
    let mut installed_version: Option<String> = None;

    for bin in spec.bins {
        if let Some(found) = locate_binary(&install_dir, spec.id, bin).await {
            let ver_line = run_quiet_first_line(&found, spec.version_args).await;
            installed_version = ver_line
                .as_deref()
                .map(parse_concise_version)
                .or_else(|| Some("已安装".to_string()));
            executable_path = Some(found);
            break;
        }
    }

    let installed = executable_path.is_some();
    let config_info = resolve_config_path(&data_dir, spec);
    let (managed_service_id, running) = match matched_service {
        Some((id, is_running)) => (Some(id), is_running),
        None => (None, false),
    };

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
        docker_command: spec.docker_command.map(str::to_string),
        available_versions: spec
            .versions
            .iter()
            .map(|v| SoftwareVersionOption {
                version: v.version.to_string(),
                label: v.label.to_string(),
                package_version: v.package_version.map(str::to_string),
            })
            .collect(),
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

/// 通过本机包管理器安全静默安装白名单中的软件条目（Windows 绝不闪窗）。
pub async fn install_software(
    _data_dir: &Path,
    software_id: &str,
    version: Option<&str>,
) -> OxiResult<SoftwareInstallResult> {
    let spec = find_spec(software_id)?;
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
        let args = vec!["install", "-g", target_spec.as_str()];
        return run_installer_cmd(spec.id, spec.name, program, &args).await;
    }

    // 2. Python / uv 工具安装的 CLI（如 Kimi CLI）
    if let Some(pkg) = spec.pip_pkg {
        let uv_exists = run_quiet_first_line("uv", &["--version"]).await.is_some();
        if uv_exists {
            return run_installer_cmd(spec.id, spec.name, "uv", &["tool", "install", pkg]).await;
        }
        let pip_bin = if cfg!(target_os = "windows") {
            "pip"
        } else {
            "pip3"
        };
        return run_installer_cmd(spec.id, spec.name, pip_bin, &["install", "--user", pkg]).await;
    }

    // 3. Windows winget 静默安装
    #[cfg(target_os = "windows")]
    if let Some(winget_id) = spec.winget_id {
        let mut args: Vec<String> = vec![
            "install".to_string(),
            "--id".to_string(),
            winget_id.to_string(),
            "-e".to_string(),
            "--accept-package-agreements".to_string(),
            "--accept-source-agreements".to_string(),
            "--silent".to_string(),
        ];
        if let Some(ver) = selected_pkg_ver {
            args.push("--version".to_string());
            args.push(ver.to_string());
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        return run_installer_cmd(spec.id, spec.name, "winget", &arg_refs).await;
    }

    // 4. macOS Homebrew 安装
    #[cfg(target_os = "macos")]
    if let Some(formula) = spec.brew_formula {
        return run_installer_cmd(spec.id, spec.name, "brew", &["install", formula]).await;
    }

    // 5. 当前平台暂无内置包管理器安装项：返回友好的指引说明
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

async fn run_installer_cmd(
    software_id: &str,
    software_name: &str,
    program: &str,
    args: &[&str],
) -> OxiResult<SoftwareInstallResult> {
    let display_cmd = format!("{program} {}", args.join(" "));
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let output = tokio::time::timeout(INSTALL_TIMEOUT, cmd.output())
        .await
        .map_err(|_| OxiError::Execution(format!("安装 {software_name} 超时（180 秒）")))?
        .map_err(|e| OxiError::Execution(format!("调用 `{program}` 失败：{e}")))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = [stdout.trim(), stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let ok = output.status.success();
    let message = if ok {
        format!("{software_name} 安装完成")
    } else {
        format!(
            "{software_name} 安装未成功（退出码 {:?}）",
            output.status.code()
        )
    };

    Ok(SoftwareInstallResult {
        software_id: software_id.to_string(),
        ok,
        command: display_cmd,
        output: combined,
        message,
    })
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
        template
    };
    Ok(SoftwareConfigFile {
        software_id: spec.id.to_string(),
        file_path: path.to_string_lossy().to_string(),
        exists,
        content,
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
    let (path, language, _) = resolve_config_path(data_dir, spec)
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
        language,
    })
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
