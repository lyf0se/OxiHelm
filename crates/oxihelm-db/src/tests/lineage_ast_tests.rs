//! `lineage_ast`（sqlparser 视图定义与查询历史血缘）单元测试。

use super::*;

fn tables() -> (Vec<String>, BTreeMap<String, Vec<String>>) {
    let names = vec![
        "users".to_string(),
        "orders".to_string(),
        "products".to_string(),
        "order_items".to_string(),
    ];
    let mut cols = BTreeMap::new();
    cols.insert(
        "users".to_string(),
        vec!["id".into(), "email".into(), "name".into()],
    );
    cols.insert(
        "orders".to_string(),
        vec![
            "id".into(),
            "user_id".into(),
            "total".into(),
            "created_at".into(),
        ],
    );
    cols.insert(
        "products".to_string(),
        vec!["id".into(), "sku".into(), "price".into()],
    );
    cols.insert(
        "order_items".to_string(),
        vec!["order_id".into(), "product_id".into(), "qty".into()],
    );
    (names, cols)
}

#[test]
fn view_ast_maps_aliases_joins_and_expressions() {
    let (names, cols) = tables();
    let ddl = "CREATE VIEW order_summary AS \
        SELECT o.id AS order_id, u.email AS customer_email, o.total * 1.1 AS total_taxed, \
               COALESCE(p.sku, 'unknown') AS first_sku \
        FROM orders o \
        JOIN users u ON o.user_id = u.id \
        LEFT JOIN order_items oi ON oi.order_id = o.id \
        LEFT JOIN products p ON oi.product_id = p.id";
    let mappings = extract_view_lineage(ConnectionKind::Postgres, ddl, &names, &cols).unwrap();
    let find = |name: &str| {
        mappings
            .iter()
            .find(|m| m.view_column == name)
            .unwrap_or_else(|| panic!("缺少视图列映射 {name}: {mappings:?}"))
    };
    assert_eq!(
        find("order_id").sources,
        vec![ColumnRef {
            table: "orders".into(),
            column: "id".into()
        }]
    );
    assert_eq!(
        find("customer_email").sources,
        vec![ColumnRef {
            table: "users".into(),
            column: "email".into()
        }]
    );
    assert_eq!(
        find("total_taxed").sources,
        vec![ColumnRef {
            table: "orders".into(),
            column: "total".into()
        }]
    );
    assert_eq!(
        find("first_sku").sources,
        vec![ColumnRef {
            table: "products".into(),
            column: "sku".into()
        }]
    );
}

#[test]
fn view_ast_handles_wildcard_and_mysql_definer_prefix() {
    let (names, cols) = tables();
    // MySQL SHOW CREATE VIEW 带 DEFINER/ALGORITHM 前缀，走兜底 SELECT 解析
    let ddl = "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `v_orders` AS select `o`.`id` AS `id`, `o`.`user_id` AS `user_id` from `orders` `o`";
    let mappings = extract_view_lineage(ConnectionKind::Mysql, ddl, &names, &cols).unwrap();
    assert_eq!(mappings.len(), 2);
    assert_eq!(mappings[0].view_column, "id");
    assert_eq!(mappings[0].sources[0].table, "orders");
    assert_eq!(mappings[1].view_column, "user_id");

    // SELECT * 展开为全部基础表列
    let star = "CREATE VIEW v_products AS SELECT * FROM products";
    let star_mappings = extract_view_lineage(ConnectionKind::Sqlite, star, &names, &cols).unwrap();
    let names_out: Vec<&str> = star_mappings
        .iter()
        .map(|m| m.view_column.as_str())
        .collect();
    assert_eq!(names_out, vec!["id", "sku", "price"]);
    assert!(star_mappings
        .iter()
        .all(|m| m.sources.len() == 1 && m.sources[0].table == "products"));
}

#[test]
fn view_ast_explicit_column_list_overrides_expression_name() {
    let (names, cols) = tables();
    let ddl = "CREATE VIEW v_totals (uid, amount) AS SELECT user_id, SUM(total) FROM orders GROUP BY user_id";
    let mappings = extract_view_lineage(ConnectionKind::Postgres, ddl, &names, &cols).unwrap();
    assert_eq!(mappings.len(), 2);
    assert_eq!(mappings[0].view_column, "uid");
    assert_eq!(mappings[0].sources[0].column, "user_id");
    assert_eq!(mappings[1].view_column, "amount");
    assert_eq!(mappings[1].sources[0].column, "total");
}

#[test]
fn history_hints_extract_join_on_where_and_using() {
    let (names, cols) = tables();
    let sql = "SELECT o.id, u.email FROM orders o JOIN users u ON o.user_id = u.id \
               WHERE o.total > 100 AND u.id = o.user_id ORDER BY o.created_at DESC";
    let hints = extract_history_hints(ConnectionKind::Mysql, sql, &names, &cols).unwrap();
    assert_eq!(hints.len(), 1, "重复谓词应去重: {hints:?}");
    assert_eq!(hints[0].left.table, "orders");
    assert_eq!(hints[0].left.column, "user_id");
    assert_eq!(hints[0].right.table, "users");
    assert_eq!(hints[0].right.column, "id");

    let using_sql = "SELECT * FROM orders JOIN order_items USING (order_id)";
    let using_hints =
        extract_history_hints(ConnectionKind::Postgres, using_sql, &names, &cols).unwrap();
    assert_eq!(using_hints.len(), 1);
    assert_eq!(using_hints[0].left.table, "orders");
    assert_eq!(using_hints[0].right.table, "order_items");
    assert_eq!(using_hints[0].right.column, "order_id");
}

#[test]
fn view_ast_resolves_cte_columns_and_nested_cte_joins() {
    let (names, cols) = tables();
    let ddl = "CREATE VIEW v_recent_orders AS WITH recent AS (SELECT o.id AS order_id, o.user_id FROM orders o WHERE o.total > 100), enriched AS (SELECT r.order_id, u.email FROM recent r JOIN users u ON r.user_id = u.id) SELECT order_id, email FROM enriched";
    let mappings = extract_view_lineage(ConnectionKind::Postgres, ddl, &names, &cols).unwrap();
    let find = |name: &str| {
        mappings
            .iter()
            .find(|m| m.view_column == name)
            .unwrap_or_else(|| panic!("缺少 CTE 视图列映射 {name}: {mappings:?}"))
    };
    assert_eq!(
        find("order_id").sources,
        vec![ColumnRef {
            table: "orders".into(),
            column: "id".into()
        }]
    );
    assert_eq!(
        find("email").sources,
        vec![ColumnRef {
            table: "users".into(),
            column: "email".into()
        }]
    );

    // CTE 显式列别名 + SELECT * 穿过 CTE
    let star_ddl = "CREATE VIEW v_cte_star AS WITH recent (uid, amount) AS (SELECT user_id, total FROM orders) SELECT * FROM recent";
    let star = extract_view_lineage(ConnectionKind::Sqlite, star_ddl, &names, &cols).unwrap();
    let names_out: Vec<&str> = star.iter().map(|m| m.view_column.as_str()).collect();
    assert_eq!(names_out, vec!["uid", "amount"]);
    assert_eq!(star[0].sources[0].column, "user_id");
    assert_eq!(star[1].sources[0].column, "total");
}

#[test]
fn history_hints_resolve_through_cte_aliases() {
    let (names, cols) = tables();
    let sql = "WITH recent AS (SELECT id, user_id FROM orders WHERE total > 10) SELECT r.id, u.email FROM recent r JOIN users u ON r.user_id = u.id WHERE u.email = r.id";
    let hints = extract_history_hints(ConnectionKind::Postgres, sql, &names, &cols).unwrap();
    assert!(
        hints.iter().any(|hint| {
            hint.left.table == "orders"
                && hint.left.column == "user_id"
                && hint.right.table == "users"
                && hint.right.column == "id"
        }),
        "CTE JOIN ON 应穿透到基础表列: {hints:?}"
    );
    assert!(
        hints.iter().any(|hint| {
            (hint.left.table == "users"
                && hint.left.column == "email"
                && hint.right.table == "orders"
                && hint.right.column == "id")
                || (hint.left.table == "orders"
                    && hint.left.column == "id"
                    && hint.right.table == "users"
                    && hint.right.column == "email")
        }),
        "CTE WHERE 等值谓词应穿透到基础表列: {hints:?}"
    );
    assert!(hints
        .iter()
        .all(|hint| hint.left.table != "recent" && hint.right.table != "recent"));
}

#[test]
fn invalid_or_non_select_sql_returns_empty_or_error() {
    let (names, cols) = tables();
    assert!(extract_history_hints(ConnectionKind::Postgres, "", &names, &cols).is_err());
    let hints = extract_history_hints(
        ConnectionKind::Postgres,
        "UPDATE orders SET total = 0 WHERE id = 1",
        &names,
        &cols,
    )
    .unwrap();
    assert!(hints.is_empty());
    let err =
        extract_view_lineage(ConnectionKind::Postgres, "not a view", &names, &cols).unwrap_err();
    assert!(err.contains("CREATE VIEW"));
}
