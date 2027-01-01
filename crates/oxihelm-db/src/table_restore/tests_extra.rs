use super::*;
use std::fs;
use std::sync::atomic::AtomicBool;

fn temp_dump(name: &str, content: &str) -> String {
    let dir = std::env::temp_dir().join(format!(
        "oxi_table_restore_extra_{}_{}_{}",
        std::process::id(),
        name,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("dump.sql");
    fs::write(&path, content).unwrap();
    path.to_string_lossy().into_owned()
}

#[test]
fn qualified_selection_does_not_match_bare_default_schema_statements_unless_public_or_dbo() {
    // PG 转储把 public 表输出为裸表名：选 sales.orders 不得把裸 orders（public）带入，
    // 选 public.orders 则应匹配裸 orders；未限定选择仍匹配全部同名表。
    let dump = "DROP TABLE IF EXISTS \"sales\".\"orders\";\nCREATE TABLE \"sales\".\"orders\" (id int);\nINSERT INTO \"sales\".\"orders\" VALUES (1);\nDROP TABLE IF EXISTS \"orders\";\nCREATE TABLE \"orders\" (id int);\nINSERT INTO \"orders\" VALUES (2);\n";
    let path = temp_dump("bare-public", dump);

    let sales =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["sales.orders".into()])
            .unwrap();
    assert!(sales.sql.contains("\"sales\".\"orders\""));
    assert!(
        !sales.sql.contains("CREATE TABLE \"orders\"")
            && !sales.sql.contains("INSERT INTO \"orders\""),
        "选 sales.orders 不得输出裸 orders（public）: {}",
        sales.sql
    );
    assert_eq!(sales.found_tables, vec!["sales.orders".to_owned()]);
    assert_eq!(sales.statement_count, 3);

    let public =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["public.orders".into()])
            .unwrap();
    assert!(public.sql.contains("CREATE TABLE \"orders\""));
    assert!(
        !public.sql.contains("\"sales\".\"orders\""),
        "选 public.orders 不得带入 sales.orders: {}",
        public.sql
    );
    assert_eq!(public.found_tables, vec!["public.orders".to_owned()]);

    let any =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["orders".into()]).unwrap();
    assert!(any.sql.contains("\"sales\".\"orders\""));
    assert!(any.sql.contains("CREATE TABLE \"orders\""));
    assert_eq!(any.statement_count, 6);
}

#[test]
fn mariadb_executable_comments_are_kept_and_use_transaction_statements_are_dropped() {
    // MariaDB `/*M! ... */` 可执行注释必须按引擎语义切分保留（选中的表）并过滤未选表
    let maria_dump = "/*M!100300 ALTER TABLE `orders` DISABLE KEYS */;\n/*M!100300 ALTER TABLE `users` DISABLE KEYS */;\nINSERT INTO `orders` VALUES (1);\n";
    let path = temp_dump("maria-exec", maria_dump);
    let out =
        extract_table_restore_sql(&path, ConnectionKind::Mariadb, &["orders".into()]).unwrap();
    assert!(
        out.sql
            .contains("/*M!100300 ALTER TABLE `orders` DISABLE KEYS */"),
        "MariaDB 可执行注释不得被静默丢弃: {}",
        out.sql
    );
    assert!(
        !out.sql.contains("users"),
        "未选表的可执行注释不得保留: {}",
        out.sql
    );
    assert_eq!(out.statement_count, 2);
    assert_eq!(out.skipped_statements, 1);

    // USE / BEGIN / COMMIT / ROLLBACK / SAVEPOINT / RELEASE 不随备份带入，避免切换导入库或提交导入事务
    let session_dump = "USE `otherdb`;\nSTART TRANSACTION;\nBEGIN;\nINSERT INTO `orders` VALUES (1);\nCOMMIT;\nROLLBACK;\nSAVEPOINT sp1;\nRELEASE SAVEPOINT sp1;\n";
    let path2 = temp_dump("session-skip", session_dump);
    let out2 =
        extract_table_restore_sql(&path2, ConnectionKind::Mysql, &["orders".into()]).unwrap();
    assert!(out2.sql.contains("INSERT INTO `orders` VALUES (1)"));
    for forbidden in [
        "USE ",
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
        "SAVEPOINT",
        "RELEASE",
        "START",
    ] {
        assert!(
            !out2.sql.to_ascii_uppercase().contains(forbidden),
            "不应保留会话/事务语句 {forbidden}: {}",
            out2.sql
        );
    }
    assert_eq!(out2.statement_count, 1);
}

#[test]
fn comment_on_column_respects_qualifier_and_never_leaks_other_schema() {
    let dump = "COMMENT ON COLUMN sales.orders.id IS 'sales col';\nCOMMENT ON COLUMN public.orders.id IS 'public col';\nCOMMENT ON COLUMN orders.note IS 'bare col';\nINSERT INTO \"sales\".\"orders\" VALUES (1);\n";
    let path = temp_dump("comment-column", dump);

    let sales =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["sales.orders".into()])
            .unwrap();
    assert!(sales.sql.contains("'sales col'"), "{}", sales.sql);
    assert!(
        !sales.sql.contains("public col"),
        "选 sales.orders 不得带入 public.orders 注释: {}",
        sales.sql
    );
    assert!(
        !sales.sql.contains("bare col"),
        "选 sales.orders 不得带入裸表注释: {}",
        sales.sql
    );

    let public =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["public.orders".into()])
            .unwrap();
    assert!(
        !public.sql.contains("sales col"),
        "选 public.orders 不得带入 sales.orders 注释: {}",
        public.sql
    );
    assert!(public.sql.contains("public col"), "{}", public.sql);
    assert!(
        public.sql.contains("bare col"),
        "public 选择应命中裸 COMMENT ON COLUMN: {}",
        public.sql
    );

    let any =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["orders".into()]).unwrap();
    assert!(any.sql.contains("sales col"));
    assert!(any.sql.contains("public col"));
    assert!(any.sql.contains("bare col"));
}

#[test]
fn mysql_qualified_selection_keeps_unqualified_show_create_table_ddl() {
    // MySQL 结构来自 SHOW CREATE TABLE（表名不带库限定），DROP/INSERT 带 `shop`.；
    // 选 shop.orders 必须同时保留裸 CREATE TABLE 与限定 DROP/INSERT。
    let dump = "DROP TABLE IF EXISTS `shop`.`orders`;\nCREATE TABLE `orders` (`id` int);\nINSERT INTO `shop`.`orders` VALUES (1);\nCREATE TABLE `users` (`id` int);\n";
    let path = temp_dump("mysql-bare-create", dump);
    let out =
        extract_table_restore_sql(&path, ConnectionKind::Mysql, &["shop.orders".into()]).unwrap();
    assert!(
        out.sql.contains("DROP TABLE IF EXISTS `shop`.`orders`"),
        "{}",
        out.sql
    );
    assert!(
        out.sql.contains("CREATE TABLE `orders`"),
        "缺少裸 CREATE TABLE DDL: {}",
        out.sql
    );
    assert!(
        out.sql.contains("INSERT INTO `shop`.`orders`"),
        "{}",
        out.sql
    );
    assert!(!out.sql.contains("`users`"), "{}", out.sql);
    assert_eq!(out.statement_count, 3);
    assert_eq!(out.found_tables, vec!["shop.orders".to_owned()]);

    // 未选中的其它表裸 CREATE 不得混入
    let none =
        extract_table_restore_sql(&path, ConnectionKind::Mysql, &["shop.ghost".into()]).unwrap();
    assert!(none.found_tables.is_empty());
    assert_eq!(none.statement_count, 0);
}

#[test]
fn lock_and_unlock_tables_from_mysqldump_are_dropped_for_staging_restore() {
    // 标准 mysqldump 的 LOCK TABLES 原表后，暂存表恢复会把 ALTER/INSERT 改写到暂存表，
    // 保留 LOCK TABLES 会导致 MySQL 报「表未加锁」；锁语句必须被丢弃。
    let dump = "LOCK TABLES `orders` WRITE;\nALTER TABLE `orders` DISABLE KEYS;\nINSERT INTO `orders` VALUES (1);\nUNLOCK TABLES;\n";
    let path = temp_dump("lock-tables", dump);
    let plan = plan_mysql_staging_tables(&["shop.orders".into()], "ab12cd34").unwrap();
    let cancel = AtomicBool::new(false);
    let mut buf: Vec<u8> = Vec::new();
    let summary = stream_table_restore_sql(
        &path,
        &TableRestoreOptions {
            kind: ConnectionKind::Mysql,
            tables: &["shop.orders".into()],
            renames: Some(&plan),
            cancel: &cancel,
        },
        &mut buf,
        &mut |_| {},
    )
    .unwrap();
    let sql = String::from_utf8(buf).unwrap();
    assert!(
        !sql.to_ascii_uppercase().contains("LOCK TABLES"),
        "不得保留 LOCK TABLES: {sql}"
    );
    assert!(
        !sql.to_ascii_uppercase().contains("UNLOCK TABLES"),
        "不得保留 UNLOCK TABLES: {sql}"
    );
    assert!(
        sql.contains("ALTER TABLE `orders__oxi_restore_ab12cd34` DISABLE KEYS"),
        "{sql}"
    );
    assert!(
        sql.contains("INSERT INTO `orders__oxi_restore_ab12cd34` VALUES (1)"),
        "{sql}"
    );
    assert_eq!(summary.statement_count, 2);
}
