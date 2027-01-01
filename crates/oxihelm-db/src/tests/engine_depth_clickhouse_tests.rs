use super::*;

fn to_nodes(res: &DbExplainResult) -> Vec<&DbExplainNode> {
    fn flatten<'a>(node: &'a DbExplainNode, out: &mut Vec<&'a DbExplainNode>) {
        out.push(node);
        for child in &node.children {
            flatten(child, out);
        }
    }
    let mut out = Vec::new();
    for node in &res.nodes {
        flatten(node, &mut out);
    }
    out
}

#[test]
fn test_parse_explain_plan_tree_hierarchy_and_table() {
    let lines: Vec<String> = [
        "Expression ((Projection + Before ORDER BY))",
        "  Aggregating",
        "    Expression (Before GROUP BY)",
        "      Filter (WHERE)",
        "        ReadFromMergeTree (default.hits)",
        "          Indexes:",
        "            PrimaryKey",
        "              Keys:",
        "                event_date",
        "            MinMax",
        "              Condition: true",
        "          Parts: 1",
        "          Marks: 2",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let roots = parse_explain_tree(&lines);
    assert_eq!(roots.len(), 1);
    let root = &roots[0];
    assert_eq!(root.operation, "Expression");
    assert_eq!(root.id, "ch-1");
    assert_eq!(root.children.len(), 1);
    let agg = &root.children[0];
    assert_eq!(agg.operation, "Aggregating");
    let read = &agg.children[0].children[0].children[0];
    assert_eq!(read.operation, "ReadFromMergeTree");
    assert_eq!(read.table_name.as_deref(), Some("default.hits"));
    assert_eq!(read.access_type.as_deref(), Some("MergeTree"));
    assert_eq!(read.children.len(), 3);
    assert_eq!(read.children[0].title, "Indexes:");
    assert_eq!(read.children[0].children[0].title, "PrimaryKey");
    assert_eq!(read.children[0].children[0].children[0].title, "Keys:");
    assert_eq!(
        read.children[0].children[0].children[0].children[0].title,
        "event_date"
    );
    // PrimaryKey 未出现 Condition: true，MinMax 的 true 不代表全表扫描
    assert_eq!(read.children[0].children[1].title, "MinMax");
    assert_eq!(
        read.children[0].children[1].children[0].title,
        "Condition: true"
    );
    assert!(!read.is_full_table_scan);

    let res = summarize_explain_result(
        "clickhouse",
        "EXPLAIN PLAN SELECT ...",
        12,
        roots,
        lines.join("\n"),
    );
    assert_eq!(res.engine, "clickhouse");
    assert_eq!(res.involved_tables, vec!["default.hits".to_string()]);
    assert!(!res.has_full_table_scan);
    assert_eq!(res.nodes.len(), 1);
}

#[test]
fn test_parse_explain_marks_full_scan_when_primary_key_condition_true() {
    let lines: Vec<String> = [
        "Expression ((Projection + Before ORDER BY))",
        "  ReadFromMergeTree (analytics.events)",
        "    Indexes:",
        "      PrimaryKey",
        "        Keys:",
        "          event_date",
        "        Condition: true",
        "      MinMax",
        "        Condition: true",
        "    Parts: 8",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let roots = parse_explain_tree(&lines);
    let res = summarize_explain_result("clickhouse", "EXPLAIN PLAN ...", 3, roots, String::new());
    assert!(res.has_full_table_scan);
    assert_eq!(res.involved_tables, vec!["analytics.events".to_string()]);
    assert_eq!(res.warnings.len(), 1);
    let nodes = to_nodes(&res);
    assert!(nodes[1].is_full_table_scan);
    assert!(nodes[1].warnings[0].contains("Condition: true"));
}

#[test]
fn test_parse_explain_pipeline_parenthesized_nodes() {
    let lines: Vec<String> = [
        "(Expression)",
        "ExpressionTransform",
        "  (Aggregating)",
        "  AggregatingTransform",
        "    (ReadFromMergeTree)",
        "    ReadFromMergeTreeSource",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let roots = parse_explain_tree(&lines);
    // 顶层 `(Expression)` 与 `ExpressionTransform` 同缩进 → 两个根
    assert_eq!(roots.len(), 2);
    assert_eq!(roots[0].operation, "Expression");
    assert_eq!(roots[1].operation, "ExpressionTransform");
    assert_eq!(roots[1].children.len(), 2);
    assert_eq!(roots[1].children[0].operation, "Aggregating");
    assert_eq!(roots[1].children[1].operation, "AggregatingTransform");
    let transform = &roots[1].children[1];
    assert_eq!(transform.children.len(), 2);
    assert_eq!(transform.children[0].operation, "ReadFromMergeTree");
    assert_eq!(transform.children[1].operation, "ReadFromMergeTreeSource");
    assert!(transform.children[0].table_name.is_none());
    // 单层 `ReadFrom` 无 PrimaryKey 证据时不臆断全表扫描
    assert!(!transform.children[0].is_full_table_scan);
}

#[test]
fn test_parse_explain_handles_tabs_empty_lines_and_deep_children() {
    let lines = vec![
        "".to_string(),
        "Expression".to_string(),
        "\tReadFromMergeTree (db.tbl)".to_string(),
        "\t\tIndexes:".to_string(),
        "\t\t\tPrimaryKey".to_string(),
    ];
    let roots = parse_explain_tree(&lines);
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].children.len(), 1);
    assert_eq!(roots[0].children[0].children[0].children.len(), 1);
    assert!(parse_explain_tree(&[]).is_empty());
}

#[test]
fn test_assemble_clickhouse_indexes() {
    let indexes = assemble_clickhouse_indexes(
        vec!["id".to_string()],
        vec!["event_date".to_string(), "id".to_string()],
        vec![
            (
                "idx_minmax".to_string(),
                "event_date".to_string(),
                Some("minmax".to_string()),
            ),
            ("".to_string(), "ignored".to_string(), None),
            ("idx_ngram".to_string(), "lower(url)".to_string(), None),
        ],
    );
    assert_eq!(indexes.len(), 4);
    assert!(indexes[0].is_primary);
    assert_eq!(indexes[0].name, "PRIMARY KEY");
    assert_eq!(indexes[1].index_type.as_deref(), Some("SORTING"));
    assert_eq!(indexes[2].name, "idx_minmax");
    assert_eq!(indexes[2].columns, vec!["event_date".to_string()]);
    assert_eq!(indexes[2].index_type.as_deref(), Some("minmax"));
    assert_eq!(indexes[3].name, "idx_ngram");
    assert!(indexes[3].index_type.is_none());
    assert!(assemble_clickhouse_indexes(vec![], vec![], vec![]).is_empty());
}

#[test]
fn test_build_clickhouse_ddl_fallback() {
    let columns = vec![
        DbColumnMeta {
            name: "id".to_string(),
            data_type: "UInt64".to_string(),
            nullable: false,
            is_primary_key: true,
            default_value: None,
            extra: Some("SORTING KEY".to_string()),
            comment: None,
        },
        DbColumnMeta {
            name: "name".to_string(),
            data_type: "Nullable(String)".to_string(),
            nullable: true,
            is_primary_key: false,
            default_value: Some("'unknown'".to_string()),
            extra: Some("DEFAULT".to_string()),
            comment: Some("display 'name'".to_string()),
        },
    ];
    let ddl = build_clickhouse_ddl(
        "default",
        "users",
        &columns,
        Some("ReplacingMergeTree"),
        Some("toYYYYMM(created_at)"),
        Some("(id, created_at)"),
        Some("id"),
    );
    assert_eq!(
        ddl,
        "CREATE TABLE `default`.`users`\n(\n    `id` UInt64,\n    `name` Nullable(String) DEFAULT 'unknown' COMMENT 'display \\'name\\''\n)\nENGINE = ReplacingMergeTree()\nPARTITION BY toYYYYMM(created_at)\nPRIMARY KEY id\nORDER BY (id, created_at)"
    );

    // 引擎缺失时回退 MergeTree()；标识符中的反引号按 ClickHouse 习惯双写转义
    let ddl_min = build_clickhouse_ddl("d`b", "t", &[], None, None, None, None);
    assert_eq!(
        ddl_min,
        "CREATE TABLE `d``b`.`t`\n(\n\n)\nENGINE = MergeTree()"
    );
    // 已是完整引擎表达式时不重复追加括号
    let ddl_expr = build_clickhouse_ddl(
        "db",
        "t",
        &[],
        Some("MergeTree ORDER BY id"),
        None,
        None,
        None,
    );
    assert!(ddl_expr.ends_with("ENGINE = MergeTree ORDER BY id"));
}
