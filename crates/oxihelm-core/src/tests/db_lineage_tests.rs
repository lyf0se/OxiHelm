//! 字段血缘关系去重与类型族兼容性单元测试。

use super::*;

#[test]
fn relation_collector_dedupes_undirected_pairs_keeping_highest_confidence() {
    let mut collector = RelationCollector::new();
    let fk = make_relation(
        "fk",
        ("orders", "user_id", "bigint"),
        ("users", "id", "bigint"),
        "foreignKey",
        "foreignKeys",
        "外键约束 fk_orders_user".into(),
    );
    let reversed_history = make_relation(
        "hist",
        ("users", "id", "bigint"),
        ("orders", "user_id", "bigint"),
        "historyHint",
        "historyHint",
        "本地查询历史等值谓词".into(),
    );
    let same_name_reverse = make_relation(
        "same",
        ("users", "id", "bigint"),
        ("orders", "user_id", "bigint"),
        "sameName",
        "sameName",
        "同名推测".into(),
    );
    collector.push(fk);
    assert!(collector.has_existing("users", "id", "orders", "user_id"));
    collector.push(reversed_history);
    collector.push(same_name_reverse);
    let relations = collector.into_relations();
    assert_eq!(
        relations.len(),
        1,
        "同一无向列对只能输出一条关系: {relations:?}"
    );
    assert_eq!(relations[0].confidence, "foreignKey");
    assert_eq!(relations[0].source_table, "orders");
    assert_eq!(relations[0].target_table, "users");

    // 后到的更高置信度证据可覆盖低置信度方向
    let mut collector = RelationCollector::new();
    collector.push(make_relation(
        "hist",
        ("users", "id", "bigint"),
        ("orders", "user_id", "bigint"),
        "historyHint",
        "historyHint",
        "历史".into(),
    ));
    collector.push(make_relation(
        "fk",
        ("orders", "user_id", "bigint"),
        ("users", "id", "bigint"),
        "foreignKey",
        "foreignKeys",
        "外键".into(),
    ));
    let relations = collector.into_relations();
    assert_eq!(relations.len(), 1);
    assert_eq!(relations[0].confidence, "foreignKey");
    assert_eq!(relations[0].source_table, "orders");
}

#[test]
fn type_families_match_frontend_compatibility() {
    assert!(are_column_types_compatible("BIGINT", "INTEGER"));
    assert!(are_column_types_compatible("varchar(32)", "TEXT"));
    assert!(are_column_types_compatible(
        "DECIMAL(10,2)",
        "double precision"
    ));
    assert!(are_column_types_compatible(
        "timestamp with time zone",
        "datetime"
    ));
    assert!(!are_column_types_compatible("VARCHAR(32)", "BIGINT"));
    assert!(!are_column_types_compatible("jsonb", "integer"));
    assert!(are_column_types_compatible("GEOMETRY", "geometry"));
    assert!(!are_column_types_compatible("GEOMETRY", "point"));
    assert!(!are_column_types_compatible("", "TEXT"));
}
