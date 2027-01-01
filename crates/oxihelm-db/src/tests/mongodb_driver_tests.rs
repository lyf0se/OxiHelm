//! 本文件由原模块内联测试拆出（`#[path]` 挂回原模块），避免大文件继续膨胀。

use super::*;
use oxihelm_types::{ConnectionKind, EnvironmentTag};

#[test]
fn test_build_mongo_uri_and_encoding() {
    let conn = ConnectionSummary {
        id: "mg-1".to_string(),
        name: "local_mongo".to_string(),
        kind: ConnectionKind::Mongodb,
        env: EnvironmentTag::Dev,
        host: "127.0.0.1".to_string(),
        port: 27017,
        username: Some("admin".to_string()),
        database: None,
        color: None,
        notes: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: true,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };
    let uri = build_mongo_uri(&conn, Some("p@ss/123")).unwrap();
    assert_eq!(
        uri,
        "mongodb://admin:p%40ss%2F123@127.0.0.1:27017/?authSource=admin"
    );

    let mut srv = conn.clone();
    srv.host = "mongodb+srv://cluster.example.net/shop".to_string();
    assert_eq!(
        build_mongo_uri(&srv, None).unwrap(),
        "mongodb+srv://cluster.example.net/shop"
    );
}

#[test]
fn test_parse_json_to_bson_object_id_and_risk_cmd() {
    let oid_hex = "507f1f77bcf86cd799439011";
    let d = parse_json_to_bson_doc(&format!(r#"{{"_id": "{oid_hex}"}}"#), true).unwrap();
    assert!(matches!(d.get("_id"), Some(Bson::ObjectId(_))));

    let ext =
        parse_json_to_bson_doc(&format!(r#"{{"_id": {{"$oid": "{oid_hex}"}}}}"#), true).unwrap();
    assert!(matches!(ext.get("_id"), Some(Bson::ObjectId(_))));

    let j = bson_doc_to_json(&d);
    assert_eq!(j["_id"]["$oid"], serde_json::json!(oid_hex));

    // 有条件更新/删除走带 WHERE 的风控命令，无条件自动升级无 WHERE 高危命令
    let del_safe = build_mongo_risk_command("delete", "shop", "orders", Some(r#"{"_id": 1}"#));
    assert!(del_safe.contains("WHERE"));
    let del_all = build_mongo_risk_command("delete", "shop", "orders", Some("{}"));
    assert!(!del_all.contains("WHERE"));
}
