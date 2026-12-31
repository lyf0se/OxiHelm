//! 导入 SQL 文件风控预扫描分引擎回归测试（MariaDB /*M! 与 MySQL /*! / /*M!）。

use std::path::PathBuf;

use oxihelm_types::{
    ActionDomain, ConnectionKind, DbImportSqlInput, EnvironmentTag, OxiError, RiskAssessInput,
    RiskLevel, SaveConnectionInput,
};

use crate::OxiHelmCore;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_core_{tag}_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn save_network_conn(
    core: &OxiHelmCore,
    kind: ConnectionKind,
    name: &str,
    read_only: bool,
) -> String {
    core.save_connection(SaveConnectionInput {
        id: None,
        name: name.to_string(),
        kind,
        env: EnvironmentTag::Dev,
        host: "127.0.0.1".to_string(),
        port: 3306,
        username: Some("root".to_string()),
        database: Some("app".to_string()),
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        secret_payload: None,
    })
    .unwrap()
    .id
}

#[tokio::test]
async fn test_import_sql_pre_scan_distinguishes_mariadb_and_mysql_executable_comments() {
    let dir = temp_dir("import_engine_scan");
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("EngineScan#2026").unwrap();
    let maria_id = save_network_conn(&core, ConnectionKind::Mariadb, "MariaDB 生产库", false);
    let mysql_id = save_network_conn(&core, ConnectionKind::Mysql, "MySQL 开发库", false);
    let ro_maria_id = save_network_conn(&core, ConnectionKind::Mariadb, "MariaDB 只读库", true);

    let maria_file = dir.join("maria_drop.sql");
    std::fs::write(&maria_file, "/*M!100300 DROP TABLE users */;\n").unwrap();
    let maria_path = maria_file.to_string_lossy().to_string();
    let mysql_comment_file = dir.join("mysql_m_comment.sql");
    std::fs::write(&mysql_comment_file, "/*M!100300 DROP TABLE users */;\n").unwrap();
    let mysql_comment_path = mysql_comment_file.to_string_lossy().to_string();
    let mysql_bang_file = dir.join("mysql_bang_drop.sql");
    std::fs::write(&mysql_bang_file, "/*!50003 DROP TABLE users */;\n").unwrap();
    let mysql_bang_path = mysql_bang_file.to_string_lossy().to_string();

    // MariaDB 预扫描必须穿透 /*M! 可执行注释识别 DROP → L2
    let (maria_conn, _) = core.load_conn_with_secret(&maria_id).unwrap();
    let (maria_scan, _) = core.assess_sql_file_risk(&maria_conn, &maria_path).unwrap();
    assert_eq!(
        maria_scan.level,
        RiskLevel::L2Destructive,
        "MariaDB /*M! DROP 文件预扫描必须判 L2"
    );

    // MySQL 将 /*M! ... */ 当普通注释忽略，但标准 /*! ... */ 仍可执行
    let (mysql_conn, _) = core.load_conn_with_secret(&mysql_id).unwrap();
    let (mysql_scan, _) = core
        .assess_sql_file_risk(&mysql_conn, &mysql_comment_path)
        .unwrap();
    assert_eq!(
        mysql_scan.level,
        RiskLevel::L0ReadOnly,
        "MySQL 预扫描应忽略 /*M! 注释内容"
    );
    let (mysql_bang_scan, _) = core
        .assess_sql_file_risk(&mysql_conn, &mysql_bang_path)
        .unwrap();
    assert_eq!(mysql_bang_scan.level, RiskLevel::L2Destructive);

    // 前端预评估伪命令：dialect=mariadb 触发 L2，dialect=mysql 保持 L0
    let maria_pseudo = core.assess_risk(
        RiskAssessInput::new(
            ActionDomain::Sql,
            format!("IMPORT SQL FILE {maria_path}"),
            EnvironmentTag::Dev,
            "MariaDB 生产库",
        )
        .with_dialect("mariadb"),
    );
    assert_eq!(maria_pseudo.level, RiskLevel::L2Destructive);
    let mysql_pseudo = core.assess_risk(
        RiskAssessInput::new(
            ActionDomain::Sql,
            format!("IMPORT SQL FILE {maria_path}"),
            EnvironmentTag::Dev,
            "MySQL 开发库",
        )
        .with_dialect("mysql"),
    );
    assert_eq!(mysql_pseudo.level, RiskLevel::L0ReadOnly);

    // db_import_sql：MariaDB 高危 /*M! 文件在触发连接前即被 L2 风控拦截
    let blocked = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: maria_id.clone(),
                database: None,
                file_path: maria_path.clone(),
                continue_on_error: false,
                confirmed: false,
                confirm_phrase: None,
            },
            "t-maria-scan".into(),
            |_| {},
        )
        .await;
    assert!(
        matches!(blocked, Err(OxiError::RiskBlocked(_))),
        "MariaDB /*M! DROP 导入必须在预扫描阶段被拦截: {:?}",
        blocked.map(|r| r.message)
    );

    // 只读 MariaDB 连接即使输入正确确认口令也必须被只读拦截封死
    let (ro_conn, _) = core.load_conn_with_secret(&ro_maria_id).unwrap();
    let ro_blocked = core
        .db_import_sql(
            DbImportSqlInput {
                connection_id: ro_maria_id.clone(),
                database: None,
                file_path: maria_path.clone(),
                continue_on_error: false,
                confirmed: true,
                confirm_phrase: Some(ro_conn.name.clone()),
            },
            "t-maria-ro".into(),
            |_| {},
        )
        .await;
    assert!(matches!(ro_blocked, Err(OxiError::RiskBlocked(_))));
    let ro_msg = ro_blocked.unwrap_err().to_string();
    assert!(ro_msg.contains("只读"), "只读连接应被拦截: {ro_msg}");

    let _ = std::fs::remove_dir_all(&dir);
}
