use super::*;
use std::fs;
use std::sync::atomic::AtomicBool;

fn temp_dump(name: &str, content: &str) -> String {
    let dir = std::env::temp_dir().join(format!(
        "oxi_table_restore_{}_{}_{}",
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

const MYSQL_DUMP: &str = "-- MySQL dump\nSET NAMES utf8mb4;\nDROP TABLE IF EXISTS `shop`.`orders`;\nCREATE TABLE `shop`.`orders` (\n  `id` bigint NOT NULL,\n  `note` varchar(64) DEFAULT 'DROP TABLE x;',\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB;\nINSERT INTO `shop`.`orders` (`id`, `note`) VALUES\n  (1, 'a;b'),\n  (2, 'c');\nCREATE INDEX `idx_note` ON `shop`.`orders` (`note`);\nDROP TABLE IF EXISTS `shop`.`users`;\nCREATE TABLE `shop`.`users` (`id` int);\nINSERT INTO `shop`.`users` VALUES (9);\n";

#[test]
fn extracts_only_selected_table_statements_for_mysql() {
    let path = temp_dump("mysql", MYSQL_DUMP);
    let out = extract_table_restore_sql(&path, ConnectionKind::Mysql, &["orders".into()]).unwrap();
    assert!(out.sql.contains("DROP TABLE IF EXISTS `shop`.`orders`"));
    assert!(out.sql.contains("INSERT INTO `shop`.`orders`"));
    assert!(out
        .sql
        .contains("CREATE INDEX `idx_note` ON `shop`.`orders`"));
    assert!(out.sql.contains("SET NAMES utf8mb4"));
    assert!(!out.sql.contains("`users`"));
    // 字符串字面量内的分号与关键字不破坏切分，原样保留
    assert!(out.sql.contains("DEFAULT 'DROP TABLE x;'"));
    assert_eq!(out.found_tables, vec!["orders".to_string()]);
    assert_eq!(out.statement_count, 5);
    assert_eq!(out.skipped_statements, 3);
}

#[test]
fn qualified_selection_does_not_leak_other_schema_and_unqualified_matches_all() {
    let dump = "DROP TABLE IF EXISTS `sales`.`orders`;\nCREATE TABLE `sales`.`orders` (`id` int);\nINSERT INTO `sales`.`orders` VALUES (1);\nDROP TABLE IF EXISTS `public`.`orders`;\nCREATE TABLE `public`.`orders` (`id` int);\nINSERT INTO `public`.`orders` VALUES (2);\nCREATE TABLE `other_t` (`id` int);\n";
    let path = temp_dump("ns", dump);

    let qualified =
        extract_table_restore_sql(&path, ConnectionKind::Mysql, &["sales.orders".into()]).unwrap();
    assert!(qualified.sql.contains("`sales`.`orders`"));
    assert!(
        !qualified.sql.contains("`public`.`orders`"),
        "不得带入其它 schema 同名表: {}",
        qualified.sql
    );
    assert!(!qualified.sql.contains("other_t"));
    assert_eq!(qualified.found_tables, vec!["sales.orders".to_string()]);
    assert_eq!(qualified.statement_count, 3);
    assert_eq!(qualified.skipped_statements, 4);

    // 未限定选择按表名匹配任意 schema 的同名目标
    let unqualified =
        extract_table_restore_sql(&path, ConnectionKind::Mysql, &["orders".into()]).unwrap();
    assert!(unqualified.sql.contains("`sales`.`orders`"));
    assert!(unqualified.sql.contains("`public`.`orders`"));
    assert_eq!(unqualified.statement_count, 6);

    // 同时选择未限定与限定：同一语句只输出一次，两张选择都记为已找到
    let both = extract_table_restore_sql(
        &path,
        ConnectionKind::Mysql,
        &["orders".into(), "sales.orders".into()],
    )
    .unwrap();
    assert_eq!(both.statement_count, 6);
    assert_eq!(
        both.found_tables,
        vec!["orders".to_string(), "sales.orders".to_string()]
    );
    assert_eq!(both.sql.matches("`sales`.`orders`").count(), 3);
}

#[test]
fn executable_comments_are_parsed_and_filtered_by_table() {
    let dump = "/*!40000 ALTER TABLE `users` DISABLE KEYS */;\n/*!40000 ALTER TABLE `orders` DISABLE KEYS */;\n/*!40101 SET NAMES utf8mb4 */;\nINSERT INTO `orders` VALUES (1);\n";
    let path = temp_dump("execomment", dump);
    let out = extract_table_restore_sql(&path, ConnectionKind::Mysql, &["orders".into()]).unwrap();
    assert!(
        !out.sql.contains("users"),
        "未选表的可执行注释不得保留: {}",
        out.sql
    );
    assert!(out
        .sql
        .contains("/*!40000 ALTER TABLE `orders` DISABLE KEYS */"));
    assert!(out.sql.contains("/*!40101 SET NAMES utf8mb4 */"));
    assert_eq!(out.statement_count, 3);
    assert_eq!(out.skipped_statements, 1);

    // 可执行注释内的 DROP/ALTER 也参与匹配与暂存表改名
    let dump2 = "/*!40000 ALTER TABLE `shop`.`orders` DISABLE KEYS */;\n";
    let path2 = temp_dump("execomment2", dump2);
    let plan = plan_mysql_staging_tables(&["shop.orders".into()], "ab12cd34").unwrap();
    let cancel = AtomicBool::new(false);
    let mut buf: Vec<u8> = Vec::new();
    stream_table_restore_sql(
        &path2,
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
        sql.contains("`shop`.`orders__oxi_restore_ab12cd34`"),
        "{sql}"
    );
    assert!(!sql.contains("`shop`.`orders`"));
}

#[test]
fn multi_target_drop_and_truncate_are_pruned_to_selected() {
    let dump = "DROP TABLE IF EXISTS `sales`.`orders`, `public`.`orders`, `sales`.`tmp`;\nTRUNCATE TABLE `sales`.`orders`, `sales`.`tmp`;\nDROP TABLE IF EXISTS `only_other`;\n";
    let path = temp_dump("multi", dump);
    let out =
        extract_table_restore_sql(&path, ConnectionKind::Mysql, &["sales.orders".into()]).unwrap();
    assert!(
        out.sql.contains("DROP TABLE IF EXISTS `sales`.`orders`;"),
        "{}",
        out.sql
    );
    assert!(!out.sql.contains("public"), "{}", out.sql);
    assert!(!out.sql.contains("tmp"), "{}", out.sql);
    assert!(
        out.sql.contains("TRUNCATE TABLE `sales`.`orders`;"),
        "{}",
        out.sql
    );
    assert!(!out.sql.contains("only_other"));
    assert_eq!(out.statement_count, 2);
    assert_eq!(out.skipped_statements, 1);

    // 多目标部分命中：仅保留选中目标并保留原引号风格
    let partial = extract_table_restore_sql(
        &path,
        ConnectionKind::Mysql,
        &["sales.orders".into(), "sales.tmp".into()],
    )
    .unwrap();
    assert!(partial
        .sql
        .contains("DROP TABLE IF EXISTS `sales`.`orders`, `sales`.`tmp`;"));
    assert!(!partial.sql.contains("public"), "{}", partial.sql);

    // 多目标全部命中且无改名时原样保留
    let all = extract_table_restore_sql(
        &path,
        ConnectionKind::Mysql,
        &[
            "sales.orders".into(),
            "public.orders".into(),
            "sales.tmp".into(),
        ],
    )
    .unwrap();
    assert!(all
        .sql
        .contains("DROP TABLE IF EXISTS `sales`.`orders`, `public`.`orders`, `sales`.`tmp`;"));
}

#[test]
fn staging_rename_rewrites_statements_and_keeps_quote_style() {
    let dump = "DROP TABLE IF EXISTS `shop`.`orders`;\nCREATE TABLE `shop`.`orders` (`id` int, PRIMARY KEY (`id`));\nINSERT INTO `shop`.`orders` VALUES (1);\nCREATE INDEX `idx_orders` ON `shop`.`orders` (`id`);\nALTER TABLE `shop`.`orders` ADD COLUMN `note` varchar(10);\nINSERT INTO `other` VALUES (2);\n";
    let path = temp_dump("staging", dump);
    let tables = vec!["shop.orders".to_string()];
    let plan = plan_mysql_staging_tables(&tables, "ab12cd34").unwrap();
    assert_eq!(plan[0].staging_name, "orders__oxi_restore_ab12cd34");
    assert_eq!(plan[0].backup_name, "orders__oxi_old_ab12cd34");
    assert_eq!(plan[0].original_name, "orders");
    let cancel = AtomicBool::new(false);
    let mut buf: Vec<u8> = Vec::new();
    let summary = stream_table_restore_sql(
        &path,
        &TableRestoreOptions {
            kind: ConnectionKind::Mysql,
            tables: &tables,
            renames: Some(&plan),
            cancel: &cancel,
        },
        &mut buf,
        &mut |_| {},
    )
    .unwrap();
    let sql = String::from_utf8(buf).unwrap();
    assert_eq!(summary.rewritten_statements, 5);
    assert!(
        !sql.contains("`shop`.`orders`"),
        "原名必须全部改写为暂存表: {sql}"
    );
    assert_eq!(
        sql.matches("`shop`.`orders__oxi_restore_ab12cd34`").count(),
        5
    );
    assert!(sql.contains("CREATE INDEX `idx_orders` ON `shop`.`orders__oxi_restore_ab12cd34`"));
    assert!(!sql.contains("INSERT INTO `other`"));
}

#[test]
fn line_numbers_are_preserved_with_padding() {
    let dump = "-- header\nINSERT INTO users VALUES (1);\n\nINSERT INTO orders VALUES (1);\n-- mid comment\nINSERT INTO orders VALUES (2);\n";
    let path = temp_dump("lines", dump);
    let cancel = AtomicBool::new(false);
    let mut buf: Vec<u8> = Vec::new();
    stream_table_restore_sql(
        &path,
        &TableRestoreOptions {
            kind: ConnectionKind::Postgres,
            tables: &["orders".into()],
            renames: None,
            cancel: &cancel,
        },
        &mut buf,
        &mut |_| {},
    )
    .unwrap();
    let sql = String::from_utf8(buf).unwrap();
    let lines: Vec<&str> = sql.lines().collect();
    assert_eq!(lines.len(), 6);
    assert_eq!(lines[3], "INSERT INTO orders VALUES (1);");
    assert_eq!(lines[5], "INSERT INTO orders VALUES (2);");
    assert_eq!(lines[0], "");
    assert_eq!(lines[1], "");
}

#[test]
fn progress_reports_multiple_updates_and_cancel_aborts() {
    let path = temp_dump("progress", MYSQL_DUMP);
    let cancel = AtomicBool::new(false);
    let mut buf: Vec<u8> = Vec::new();
    let mut progress_count = 0usize;
    let mut last = None;
    stream_table_restore_sql(
        &path,
        &TableRestoreOptions {
            kind: ConnectionKind::Mysql,
            tables: &["orders".into()],
            renames: None,
            cancel: &cancel,
        },
        &mut buf,
        &mut |p| {
            progress_count += 1;
            last = Some(p);
        },
    )
    .unwrap();
    assert!(progress_count >= 5, "进度回调应多次触发: {progress_count}");
    let last = last.unwrap();
    assert!(last.bytes_read > 0 && last.bytes_read == last.total_bytes);
    assert_eq!(last.statements_kept, 5);

    // 取消：首行后触发取消 → 返回取消错误且无半成品输出
    let cancel2 = AtomicBool::new(false);
    let mut out2: Vec<u8> = Vec::new();
    let err = stream_table_restore_sql(
        &path,
        &TableRestoreOptions {
            kind: ConnectionKind::Mysql,
            tables: &["orders".into()],
            renames: None,
            cancel: &cancel2,
        },
        &mut out2,
        &mut |_| {
            cancel2.store(true, std::sync::atomic::Ordering::SeqCst);
        },
    )
    .unwrap_err();
    assert!(err.to_string().contains("已取消按表恢复筛选"), "{err}");
}

#[test]
fn remap_import_error_lines_maps_temp_lines_back_to_original() {
    let line_map = vec![
        LineRemap {
            temp_line: 10,
            original_line: 5,
        },
        LineRemap {
            temp_line: 20,
            original_line: 12,
        },
    ];
    let msg = "第 10 行语句 #1: boom（INSERT ...）";
    assert_eq!(
        remap_import_error_lines(msg, &line_map),
        "第 5 行语句 #1: boom（INSERT ...）"
    );
    assert_eq!(
        remap_import_error_lines("第 13 行语句 #2: x", &line_map),
        "第 8 行语句 #2: x"
    );
    assert_eq!(
        remap_import_error_lines("第 21 行语句 #3: y", &line_map),
        "第 13 行语句 #3: y"
    );
    assert_eq!(remap_import_error_lines(msg, &[]), msg);
}

#[test]
fn parse_selected_tables_validation_dedup_and_original_case() {
    assert!(parse_selected_tables(&[]).is_err());
    assert!(parse_selected_tables(&["  ".into()]).is_err());
    assert!(parse_selected_tables(&["a b".into()]).is_err());
    let parsed =
        parse_selected_tables(&["Orders".into(), "shop.Orders".into(), "orders".into()]).unwrap();
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].original_name, "Orders");
    assert_eq!(parsed[0].name, "orders");
    assert_eq!(parsed[0].qualifier, None);
    assert_eq!(parsed[1].qualifier.as_deref(), Some("shop"));
    assert_eq!(parsed[1].original_name, "Orders");

    // 暂存表名：后段清理、截断保证 ≤ 64 字节、与所选表一一对应
    let long_name = "t".repeat(60);
    let plan = plan_mysql_staging_tables(std::slice::from_ref(&long_name), "12ab34cd").unwrap();
    assert!(
        plan[0].staging_name.len() <= 64,
        "{}",
        plan[0].staging_name.len()
    );
    assert!(plan[0].staging_name.ends_with("__oxi_restore_12ab34cd"));
    assert!(plan_mysql_staging_tables(&["orders".into()], "ab").is_err());
}

#[test]
fn postgres_quotes_dollar_strings_and_missing_tables() {
    let dump = "CREATE TABLE public.\"Orders\" (id int, body text);\nINSERT INTO public.\"Orders\" (id, body) VALUES (1, $$ SELECT 1; DROP TABLE public.other; $$);\nINSERT INTO public.other (id) VALUES (2);\nCOMMENT ON TABLE public.\"Orders\" IS 'x';\n";
    let path = temp_dump("pg", dump);
    let out =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["orders".into()]).unwrap();
    assert!(out.sql.contains("$$ SELECT 1; DROP TABLE public.other; $$"));
    assert!(out.sql.contains("COMMENT ON TABLE public.\"Orders\""));
    assert!(!out.sql.contains("INSERT INTO public.other"));
    assert_eq!(out.found_tables, vec!["orders".to_string()]);
    assert_eq!(out.statement_count, 3);

    let missing =
        extract_table_restore_sql(&path, ConnectionKind::Postgres, &["ghost".into()]).unwrap();
    assert!(missing.found_tables.is_empty());
    assert_eq!(missing.statement_count, 0);
    assert_eq!(missing.sql, "");
}

#[tokio::test]
async fn sqlite_schema_only_dump_uses_snapshot_session_and_same_conn_structure() {
    use crate::sql_dump::dump_sql_file;
    use oxihelm_types::{ConnectionKind, ConnectionSummary, DbDumpSqlInput, EnvironmentTag};
    use std::sync::Arc;
    let base = std::env::temp_dir().join(format!(
        "oxihelm_sql_dump_schema_only_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let src_db = base.with_extension("src.db");
    let dump_file = base.with_extension("sql");
    {
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT);\nINSERT INTO orders VALUES (1, 'x');",
        )
        .unwrap();
    }
    let src_conn = ConnectionSummary {
        id: "dump-schema-only".into(),
        name: "schema-only".into(),
        kind: ConnectionKind::Sqlite,
        env: EnvironmentTag::Dev,
        host: src_db.to_str().unwrap().to_owned(),
        port: 0,
        username: None,
        database: Some("main".into()),
        color: None,
        notes: None,
        ssh_tunnel_connection_id: None,
        ssl_mode: None,
        read_only: false,
        ssl_ca_pem: None,
        ssl_cert_pem: None,
        ssl_key_pem: None,
        has_secret: false,
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let res = dump_sql_file(
        &src_conn,
        None,
        &DbDumpSqlInput {
            connection_id: src_conn.id.clone(),
            database: Some("main".into()),
            tables: vec![],
            output_path: dump_file.to_str().unwrap().to_owned(),
            include_schema: true,
            include_data: false,
            drop_if_exists: true,
        },
        "dump-schema-only",
        cancel,
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(res.tables_exported, 1, "表清单须在同一快照会话内列出");
    assert_eq!(res.rows_exported, 0);
    let sql_text = std::fs::read_to_string(&dump_file).unwrap();
    assert!(
        sql_text.contains("-- Snapshot: BEGIN DEFERRED"),
        "schema-only 导出也必须声明并开启快照会话:\n{sql_text}"
    );
    assert!(sql_text.contains("CREATE TABLE orders"), "{sql_text}");
    assert!(!sql_text.contains("INSERT INTO"), "{sql_text}");
    let _ = fs::remove_file(src_db);
    let _ = fs::remove_file(dump_file);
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
