//! 本文件由原模块内联测试拆出（`#[path]` 挂回原模块），避免大文件继续膨胀。

use super::*;

#[test]
fn test_oracle_value_conversion_and_owner_sanitization() {
    assert_eq!(oracle_value_to_json(&Value::Null), JsonValue::Null);
    assert_eq!(
        oracle_value_to_json(&Value::Integer(42)),
        serde_json::json!(42)
    );
    assert_eq!(
        oracle_value_to_json(&Value::Boolean(true)),
        serde_json::json!(true)
    );
    assert_eq!(
        oracle_value_to_json(&Value::String("hi".into())),
        JsonValue::String("hi".into())
    );
    assert_eq!(oracle_meta::sanitize_owner("scott").unwrap(), "SCOTT");
    assert!(oracle_meta::sanitize_owner("scott'; DROP TABLE users--").is_err());
    assert!(oracle_meta::sanitize_owner("").is_err());
}
#[test]
fn oracle_kill_session_target_is_sanitized_and_sql_built() {
    assert_eq!(
        sanitize_oracle_kill_target(" 123,456 "),
        Some("123,456".into())
    );
    assert_eq!(sanitize_oracle_kill_target("123"), None);
    assert_eq!(
        sanitize_oracle_kill_target("123,456'; DROP TABLE t--"),
        None
    );
    assert_eq!(sanitize_oracle_kill_target("12a,45"), None);
    assert_eq!(sanitize_oracle_kill_target(""), None);
    assert_eq!(
        build_kill_session_sql("123,456"),
        "ALTER SYSTEM KILL SESSION '123,456' IMMEDIATE"
    );
}
