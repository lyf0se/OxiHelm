//! 外部客户端配置导入（Navicat / DBeaver / DataGrip）纯函数与保险库写入测试。

use super::*;
use oxihelm_types::{ConnectionKind, DbSslMode};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_file(tag: &str, ext: &str, content: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "oxihelm_ext_import_{tag}_{}_{nanos}.{ext}",
        std::process::id()
    ));
    std::fs::write(&path, content).unwrap();
    path
}

#[test]
fn dbeaver_json_preview_maps_kinds_urls_and_never_leaks_password() {
    let json = r#"{
      "connections": {
        "c1": {
          "provider": "mysql",
          "name": "Orders MySQL",
          "configuration": {
            "host": "db.internal",
            "port": "3307",
            "database": "orders",
            "userName": "app_user",
            "password": "TOP-SECRET-PASSWORD",
            "ssl": true
          }
        },
        "c2": {
          "provider": "postgresql",
          "name": "Analytics PG",
          "configuration": {
            "url": "jdbc:postgresql://pg.internal:5433/analytics?sslmode=verify-ca",
            "user": "readonly"
          }
        },
        "c3": {
          "provider": "oracle",
          "name": "Legacy Oracle",
          "configuration": { "url": "jdbc:oracle:thin:@//ora.internal:1522/ORCLPDB1" }
        },
        "c4": { "provider": "unknown-db", "name": "Skip Me", "configuration": { "host": "x" } }
      }
    }"#;
    let path = temp_file("dbeaver", "json", json);
    let preview = preview_external_connection_file(&path.to_string_lossy()).unwrap();
    assert_eq!(preview.format, "dbeaver");
    assert_eq!(preview.candidates.len(), 3);
    assert_eq!(preview.warnings.len(), 1);
    assert!(preview.warnings[0].contains("Skip Me"));

    let mysql = &preview.candidates[0];
    assert_eq!(mysql.name, "Orders MySQL");
    assert_eq!(mysql.kind, ConnectionKind::Mysql);
    assert_eq!(mysql.host, "db.internal");
    assert_eq!(mysql.port, 3307);
    assert_eq!(mysql.username.as_deref(), Some("app_user"));
    assert_eq!(mysql.database.as_deref(), Some("orders"));
    assert_eq!(mysql.ssl_mode, Some(DbSslMode::Preferred));
    assert!(mysql.notices.iter().any(|n| n.contains("未导入密码")));

    let pg = &preview.candidates[1];
    assert_eq!(pg.kind, ConnectionKind::Postgres);
    assert_eq!(pg.host, "pg.internal");
    assert_eq!(pg.port, 5433);
    assert_eq!(pg.database.as_deref(), Some("analytics"));
    assert_eq!(pg.ssl_mode, Some(DbSslMode::VerifyCa));

    let ora = &preview.candidates[2];
    assert_eq!(ora.kind, ConnectionKind::Oracle);
    assert_eq!(ora.host, "ora.internal");
    assert_eq!(ora.port, 1522);
    assert_eq!(ora.database.as_deref(), Some("ORCLPDB1"));

    let serialized = serde_json::to_string(&preview).unwrap();
    assert!(!serialized.contains("TOP-SECRET-PASSWORD"));
    let _ = std::fs::remove_file(path);
}

#[test]
fn datagrip_xml_preview_maps_jdbc_url_and_drivers() {
    let xml = r#"<component name="DataSourceManagerImpl" format="xml" multifile-model="true">
      <data-source source="LOCAL" name="shop@localhost" uuid="1">
        <driver-ref>mysql.8</driver-ref>
        <jdbc-driver>com.mysql.cj.jdbc.Driver</jdbc-driver>
        <jdbc-url>jdbc:mysql://localhost:3306/shop?useSSL=false</jdbc-url>
        <user-name>root</user-name>
      </data-source>
      <data-source source="LOCAL" name="mssql-main" uuid="2">
        <driver-ref>mssql.jdbc</driver-ref>
        <jdbc-url>jdbc:sqlserver://sql.internal:1433;databaseName=erp;encrypt=true</jdbc-url>
        <user-name>sa</user-name>
      </data-source>
      <data-source source="LOCAL" name="local-sqlite" uuid="3">
        <driver-ref>sqlite</driver-ref>
        <jdbc-url>jdbc:sqlite:C:/data/app.db</jdbc-url>
      </data-source>
    </component>"#;
    let path = temp_file("datagrip", "xml", xml);
    let preview = preview_external_connection_file(&path.to_string_lossy()).unwrap();
    assert_eq!(preview.format, "datagrip");
    assert_eq!(preview.candidates.len(), 3);
    assert!(preview.warnings.is_empty());

    let mysql = &preview.candidates[0];
    assert_eq!(mysql.kind, ConnectionKind::Mysql);
    assert_eq!(mysql.name, "shop@localhost");
    assert_eq!(mysql.host, "localhost");
    assert_eq!(mysql.port, 3306);
    assert_eq!(mysql.database.as_deref(), Some("shop"));
    assert_eq!(mysql.username.as_deref(), Some("root"));
    assert_eq!(mysql.ssl_mode, Some(DbSslMode::Disabled));

    let mssql = &preview.candidates[1];
    assert_eq!(mssql.kind, ConnectionKind::Sqlserver);
    assert_eq!(mssql.host, "sql.internal");
    assert_eq!(mssql.port, 1433);
    assert_eq!(mssql.database.as_deref(), Some("erp"));
    assert_eq!(mssql.ssl_mode, Some(DbSslMode::Required));

    let sqlite = &preview.candidates[2];
    assert_eq!(sqlite.kind, ConnectionKind::Sqlite);
    assert_eq!(sqlite.host, "C:/data/app.db");
    assert_eq!(sqlite.port, 0);
    assert!(sqlite.notices.is_empty());
    let _ = std::fs::remove_file(path);
}

#[test]
fn navicat_ncx_preview_handles_nested_connections_and_ignores_password() {
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
    <ConnectionList>
      <Connection Name="Prod Maria" Type="MariaDB">
        <Connections>
          <Connection Host="maria.internal" Port="3308" UserName="dba" Password="NAVICAT-SECRET" Database="billing" SSL="true"/>
          <Connection Host="maria-ro.internal" Port="3308" UserName="ro" Password="NAVICAT-SECRET2" Database="billing"/>
        </Connections>
      </Connection>
      <Connection Name="Cache" Type="Redis">
        <Connections>
          <Connection Host="redis.internal" Port="6380" Database="2"/>
        </Connections>
      </Connection>
      <Connection Name="Pinned Unknown" Type="Cassandra">
        <Connections>
          <Connection Host="cass.internal" Port="9042"/>
        </Connections>
      </Connection>
    </ConnectionList>"#;
    let path = temp_file("navicat", "ncx", xml);
    let preview = preview_external_connection_file(&path.to_string_lossy()).unwrap();
    assert_eq!(preview.format, "navicat");
    assert_eq!(preview.candidates.len(), 3);
    assert_eq!(preview.warnings.len(), 1);
    assert!(preview.warnings[0].contains("Pinned Unknown"));

    assert_eq!(preview.candidates[0].kind, ConnectionKind::Mariadb);
    assert_eq!(preview.candidates[0].name, "Prod Maria #1");
    assert_eq!(preview.candidates[0].host, "maria.internal");
    assert_eq!(preview.candidates[0].port, 3308);
    assert_eq!(preview.candidates[0].username.as_deref(), Some("dba"));
    assert_eq!(preview.candidates[0].ssl_mode, Some(DbSslMode::Preferred));
    assert_eq!(preview.candidates[1].name, "Prod Maria #2");
    assert_eq!(preview.candidates[1].host, "maria-ro.internal");

    assert_eq!(preview.candidates[2].kind, ConnectionKind::Redis);
    assert_eq!(preview.candidates[2].host, "redis.internal");
    assert_eq!(preview.candidates[2].port, 6380);
    assert_eq!(preview.candidates[2].database.as_deref(), Some("2"));

    let serialized = serde_json::to_string(&preview).unwrap();
    assert!(!serialized.contains("NAVICAT-SECRET"));
    let _ = std::fs::remove_file(path);
}

#[test]
fn unknown_and_missing_files_return_explicit_errors() {
    let bad = temp_file("bad", "txt", "just plain text");
    let err = preview_external_connection_file(&bad.to_string_lossy()).unwrap_err();
    assert!(format!("{err}").contains("无法识别配置文件格式"), "{err}");
    let _ = std::fs::remove_file(bad);
    let err =
        preview_external_connection_file("Z:/definitely/missing/dataSources.xml").unwrap_err();
    assert!(format!("{err}").contains("配置文件不存在"), "{err}");
    assert!(preview_external_connection_file("  ").is_err());
}

#[test]
fn import_external_connections_creates_passwordless_connections_with_unique_names() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "oxihelm_ext_import_core_{}_{nanos}",
        std::process::id()
    ));
    let core = OxiHelmCore::open_at(&dir).unwrap();
    core.vault_initialize("ExtImport#Vault2026").unwrap();
    let candidate = ExternalConnectionCandidate {
        name: "Imported PG".into(),
        kind: ConnectionKind::Postgres,
        host: "pg.local".into(),
        port: 0,
        username: Some("reader".into()),
        database: Some("app".into()),
        ssl_mode: Some(DbSslMode::Required),
        source_format: "dbeaver".into(),
        source_detail: Some("postgresql".into()),
        notices: vec!["未导入密码".into()],
    };
    let first = core
        .import_external_connections(ExternalImportApplyInput {
            candidates: vec![candidate.clone(), candidate],
            env: None,
        })
        .unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(first[0].name, "Imported PG");
    assert_eq!(first[1].name, "Imported PG (导入 2)");
    assert_eq!(first[0].port, 5432, "缺失端口应按引擎默认端口补齐");
    assert_eq!(first[0].env, EnvironmentTag::Dev);
    assert!(!first[0].has_secret, "导入连接绝不携带密码");
    assert!(first[0].notes.as_deref().unwrap_or("").contains("DBeaver"));
    let listed = core.list_connections().unwrap();
    assert_eq!(listed.len(), 2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn urls_in_source_detail_are_redacted_and_utf8_probe_boundary_is_safe() {
    // DBeaver URL 携带 user:password@ 与 query password：
    let json = r#"{
      "connections": {
        "c1": {
          "name": "Secret URL",
          "configuration": {
            "url": "jdbc:mysql://alice:password@db.internal:3306/app?user=alice&password=QuerySecret&ssl=true"
          }
        }
      }
    }"#;
    let path = temp_file("redact_dbeaver", "json", json);
    let preview = preview_external_connection_file(&path.to_string_lossy()).unwrap();
    assert_eq!(preview.candidates.len(), 1);
    let c = &preview.candidates[0];
    assert_eq!(c.host, "db.internal");
    assert_eq!(c.port, 3306);
    assert_eq!(c.username.as_deref(), Some("alice"));
    let detail = c.source_detail.as_deref().unwrap_or("");
    assert!(detail.contains("db.internal"), "{detail}");
    let serialized = serde_json::to_string(&preview).unwrap();
    assert!(!serialized.contains("password@"));
    assert!(!serialized.contains("QuerySecret"));
    assert!(serialized.contains("password=***"), "{serialized}");
    let _ = std::fs::remove_file(path);

    // DataGrip SQL Server 分号参数中的 password 必须脱敏：
    let xml = r#"<component name="DataSourceManagerImpl">
      <data-source source="LOCAL" name="mssql">
        <driver-ref>mssql.jdbc</driver-ref>
        <jdbc-url>jdbc:sqlserver://sql.internal:1433;databaseName=erp;password=SemiSecret;encrypt=true</jdbc-url>
        <user-name>sa</user-name>
      </data-source>
    </component>"#;
    let path = temp_file("redact_datagrip", "xml", xml);
    let preview = preview_external_connection_file(&path.to_string_lossy()).unwrap();
    let serialized = serde_json::to_string(&preview).unwrap();
    assert!(!serialized.contains("SemiSecret"), "{serialized}");
    assert!(
        preview.candidates[0]
            .source_detail
            .as_deref()
            .unwrap_or("")
            .contains("password=***"),
        "{serialized}"
    );
    let _ = std::fs::remove_file(path);

    // 超过 2048 字节且 2048 落在多字节 UTF-8 字符中间的 XML 不得 panic
    let prefix = "<ConnectionList><Connection Name=\"中文\" ConnType=\"MySQL\"><Connections><Connection Host=\"h\" Port=\"3306\"/></Connections></Connection><!--";
    let mut xml = prefix.to_owned();
    while xml.len() < 2048 && (2048 - xml.len()).is_multiple_of(3) {
        xml.push('a');
    }
    xml.push_str(&"测".repeat(1000));
    xml.push_str("--></ConnectionList>");
    assert!(xml.len() > 2048);
    assert!(
        !xml.is_char_boundary(2048),
        "夹具必须让 2048 落在多字节字符中间"
    );
    let path = temp_file("utf8_boundary", "ncx", &xml);
    let preview = preview_external_connection_file(&path.to_string_lossy()).unwrap();
    assert_eq!(preview.format, "navicat");
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].kind, ConnectionKind::Mysql);
    let _ = std::fs::remove_file(path);
}

#[test]
fn navicat_prefers_inner_connection_name_conntype_and_ignores_ssh_subtags() {
    let xml = r#"<ConnectionList>
      <Connection Name="Outer Folder" Type="MySQL">
        <Connections>
          <Connection ConnectionName="真实连接名" ConnType="PostgreSQL" Host="pg.real" Port="5433" UserName="app" Database="sales">
            <SSH Host="ssh.bastion" Port="22" UserName="jump"/>
          </Connection>
        </Connections>
      </Connection>
      <Connection Name="Flat Conn" ConnType="MySQL">
        <Host>flat.db</Host><Port>3307</Port><UserName>u</UserName><Database>d</Database>
        <SSH Host="ssh.should-not-be-used" Port="22"/>
      </Connection>
    </ConnectionList>"#;
    let path = temp_file("navicat_fields", "ncx", xml);
    let preview = preview_external_connection_file(&path.to_string_lossy()).unwrap();
    assert_eq!(preview.candidates.len(), 2);
    let nested = &preview.candidates[0];
    assert_eq!(nested.name, "真实连接名");
    assert_eq!(nested.kind, ConnectionKind::Postgres);
    assert_eq!(nested.host, "pg.real");
    assert_eq!(nested.port, 5433);
    let flat = &preview.candidates[1];
    assert_eq!(flat.name, "Flat Conn");
    assert_eq!(flat.kind, ConnectionKind::Mysql);
    assert_eq!(flat.host, "flat.db");
    assert_eq!(flat.port, 3307);
    assert_ne!(flat.host, "ssh.should-not-be-used");
    let _ = std::fs::remove_file(path);
}
