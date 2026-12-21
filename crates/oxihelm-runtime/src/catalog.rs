//! 内置常用本地软件服务快捷模板清单（Docker 一键命令 / 本地托管进程 / 自动建连）。

use oxihelm_types::{ConnectionKind, ServiceTemplateItem};

/// 返回内置 6 个开发常用本地服务模板（不含任何硬编码真实密码，仅提供安全占位提示）。
pub fn builtin_service_templates() -> Vec<ServiceTemplateItem> {
    vec![
        ServiceTemplateItem {
            id: "mysql-84".to_string(),
            name: "MySQL 8.4 (Docker)".to_string(),
            category: "数据库".to_string(),
            description: "本地隔离 MySQL 8.4 实例，适合日常业务建表调试与 SQL 演练".to_string(),
            default_port: 3306,
            deploy_mode: "docker".to_string(),
            docker_command: Some(
                "docker run -d --name oxi-mysql -p 3306:3306 -e MYSQL_ROOT_PASSWORD=<你的密码> mysql:8.4"
                    .to_string(),
            ),
            default_command: None,
            default_args: vec![],
            connect_kind: Some(ConnectionKind::Mysql),
            default_username: Some("root".to_string()),
            default_database: Some("mysql".to_string()),
        },
        ServiceTemplateItem {
            id: "postgres-18".to_string(),
            name: "PostgreSQL 18 (Docker)".to_string(),
            category: "数据库".to_string(),
            description: "本地隔离 PostgreSQL 18 实例，支持 JSONB、NUMERIC 高精度与复杂查询"
                .to_string(),
            default_port: 5432,
            deploy_mode: "docker".to_string(),
            docker_command: Some(
                "docker run -d --name oxi-postgres -p 5432:5432 -e POSTGRES_PASSWORD=<你的密码> postgres:18"
                    .to_string(),
            ),
            default_command: None,
            default_args: vec![],
            connect_kind: Some(ConnectionKind::Postgres),
            default_username: Some("postgres".to_string()),
            default_database: Some("postgres".to_string()),
        },
        ServiceTemplateItem {
            id: "redis-8".to_string(),
            name: "Redis 8 (Docker)".to_string(),
            category: "缓存".to_string(),
            description: "本地隔离 Redis 8 实例，启用密码鉴权，配合开发工作台 SCAN 安全浏览"
                .to_string(),
            default_port: 6379,
            deploy_mode: "docker".to_string(),
            docker_command: Some(
                "docker run -d --name oxi-redis -p 6379:6379 redis:8 redis-server --requirepass <你的密码>"
                    .to_string(),
            ),
            default_command: None,
            default_args: vec![],
            connect_kind: Some(ConnectionKind::Redis),
            default_username: None,
            default_database: Some("0".to_string()),
        },
        ServiceTemplateItem {
            id: "nginx-alpine".to_string(),
            name: "Nginx Alpine (Docker)".to_string(),
            category: "Web 服务".to_string(),
            description: "轻量本地反向代理与静态资源预览服务器（默认映射 8080 端口）".to_string(),
            default_port: 8080,
            deploy_mode: "docker".to_string(),
            docker_command: Some(
                "docker run -d --name oxi-nginx -p 8080:80 nginx:alpine".to_string(),
            ),
            default_command: None,
            default_args: vec![],
            connect_kind: None,
            default_username: None,
            default_database: None,
        },
        ServiceTemplateItem {
            id: "python-http".to_string(),
            name: "Python 静态文件服务 (本地进程)".to_string(),
            category: "Web 服务".to_string(),
            description: "使用本机 Python 快速启动本地目录静态 HTTP 服务并托管实时日志".to_string(),
            default_port: 8000,
            deploy_mode: "local_process".to_string(),
            docker_command: None,
            default_command: Some("python".to_string()),
            default_args: vec![
                "-m".to_string(),
                "http.server".to_string(),
                "8000".to_string(),
                "--bind".to_string(),
                "127.0.0.1".to_string(),
            ],
            connect_kind: None,
            default_username: None,
            default_database: None,
        },
        ServiceTemplateItem {
            id: "node-echo".to_string(),
            name: "Node.js 轻服务 (本地进程)".to_string(),
            category: "研发辅助".to_string(),
            description: "使用本机 Node.js 启动环回 HTTP Echo 调试服务，可用于压测或抓包演示"
                .to_string(),
            default_port: 3001,
            deploy_mode: "local_process".to_string(),
            docker_command: None,
            default_command: Some("node".to_string()),
            default_args: vec![
                "-e".to_string(),
                "require('http').createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,path:req.url}));}).listen(3001,'127.0.0.1',()=>console.log('OxiHelm Node echo listening on 127.0.0.1:3001'))".to_string(),
            ],
            connect_kind: None,
            default_username: None,
            default_database: None,
        },
    ]
}
