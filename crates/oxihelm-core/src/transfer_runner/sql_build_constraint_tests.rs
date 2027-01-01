//! 自动建表约束/类型收窄/外键归一化/命名限长与 MySQL 单趟切批的纯函数单测（自 `sql_build_auto_create_tests.rs` 拆出）。

use super::*;

#[test]
fn mysql_and_sqlserver_constrained_columns_use_bounded_types_and_valid_defaults() {
    use oxihelm_types::{DbForeignKeyMeta, DbIndexMeta};

    let src = DbTableStructure {
        database: "main".into(),
        table: "items".into(),
        columns: vec![
            col("id", "INTEGER", false, true),
            col("code", "TEXT", true, false),
            col("parent_code", "TEXT", true, false),
            col("title", "TEXT", true, false),
            col("body", "TEXT", true, false),
            col("raw", "BLOB", true, false),
        ],
        indexes: vec![
            DbIndexMeta {
                name: "ux_items_code".into(),
                columns: vec!["code".into()],
                is_unique: true,
                is_primary: false,
                index_type: None,
                include_columns: Vec::new(),
                filter: None,
            },
            DbIndexMeta {
                name: "idx_items_raw".into(),
                columns: vec!["raw".into()],
                is_unique: false,
                is_primary: false,
                index_type: None,
                include_columns: Vec::new(),
                filter: None,
            },
        ],
        foreign_keys: vec![DbForeignKeyMeta {
            name: "fk_items_parent".into(),
            columns: vec!["parent_code".into()],
            referenced_table: "parents".into(),
            referenced_columns: vec!["code".into()],
            on_update: None,
            on_delete: Some("CASCADE".into()),
        }],
        ddl: None,
    };
    let mut src = src;
    src.columns[3].default_value = Some("'untitled'".into());

    // MySQL：索引/外键/带字面量默认值的 TEXT → VARCHAR(255)、BLOB → VARBINARY(255)；未约束的 body 仍为 LONGTEXT
    let my = map_structure_for_target(ConnectionKind::Mysql, &src).unwrap();
    assert_eq!(my[1].data_type, "VARCHAR(255)");
    assert_eq!(my[2].data_type, "VARCHAR(255)");
    assert_eq!(my[3].data_type, "VARCHAR(255)");
    assert_eq!(my[3].default_value.as_deref(), Some("'untitled'"));
    assert_eq!(my[4].data_type, "LONGTEXT");
    assert_eq!(my[5].data_type, "VARBINARY(255)");
    let my_stmts = build_auto_create_statements(
        ConnectionKind::Mysql,
        Some("app"),
        "items_copy",
        &my,
        &src.indexes,
        &src.foreign_keys,
        &|_| true,
    )
    .unwrap();
    assert!(
        my_stmts[0].contains("`title` VARCHAR(255) DEFAULT 'untitled'"),
        "{:?}",
        my_stmts[0]
    );
    assert!(my_stmts[0].contains("`body` LONGTEXT"), "{:?}", my_stmts[0]);
    assert!(
        my_stmts[0].contains("FOREIGN KEY (`parent_code`) REFERENCES `parents` (`code`)"),
        "{:?}",
        my_stmts[0]
    );
    assert!(!my_stmts[0].contains("LONGTEXT DEFAULT"), "{}", my_stmts[0]);
    assert_eq!(my_stmts.len(), 3, "应有 2 条索引语句: {my_stmts:?}");
    assert!(
        my_stmts[1].contains("INDEX `items_copy__ux_items_code` ON `app`.`items_copy` (`code`)"),
        "{:?}",
        my_stmts[1]
    );
    assert!(my_stmts[2].contains("(`raw`)"), "{:?}", my_stmts[2]);

    // SQL Server：索引/外键列收窄为 NVARCHAR(450)/VARBINARY(450)；仅带默认值的 title 可保持 NVARCHAR(MAX)
    let ms = map_structure_for_target(ConnectionKind::Sqlserver, &src).unwrap();
    assert_eq!(ms[1].data_type, "NVARCHAR(450)");
    assert_eq!(ms[2].data_type, "NVARCHAR(450)");
    assert_eq!(ms[3].data_type, "NVARCHAR(MAX)");
    assert_eq!(ms[4].data_type, "NVARCHAR(MAX)");
    assert_eq!(ms[5].data_type, "VARBINARY(450)");
    let ms_stmts = build_auto_create_statements(
        ConnectionKind::Sqlserver,
        None,
        "items_copy",
        &ms,
        &src.indexes,
        &src.foreign_keys,
        &|_| true,
    )
    .unwrap();
    assert!(
        ms_stmts[0].contains("[title] NVARCHAR(MAX) DEFAULT 'untitled'"),
        "{:?}",
        ms_stmts[0]
    );
    assert!(
        ms_stmts[0].contains("[body] NVARCHAR(MAX)"),
        "{:?}",
        ms_stmts[0]
    );
    assert!(
        ms_stmts[0].contains("FOREIGN KEY ([parent_code]) REFERENCES [parents] ([code])"),
        "{:?}",
        ms_stmts[0]
    );
}

#[test]
fn mysql_json_columns_skip_unsupported_defaults_indexes_and_foreign_keys() {
    use oxihelm_types::{DbForeignKeyMeta, DbIndexMeta};

    let src = DbTableStructure {
        database: "main".into(),
        table: "docs".into(),
        columns: vec![
            col("id", "INTEGER", false, true),
            col("meta", "JSONB", true, false),
        ],
        indexes: vec![DbIndexMeta {
            name: "idx_docs_meta".into(),
            columns: vec!["meta".into()],
            is_unique: false,
            is_primary: false,
            index_type: None,
            include_columns: Vec::new(),
            filter: None,
        }],
        foreign_keys: vec![DbForeignKeyMeta {
            name: "fk_docs_meta".into(),
            columns: vec!["meta".into()],
            referenced_table: "parents".into(),
            referenced_columns: vec!["id".into()],
            on_update: None,
            on_delete: None,
        }],
        ddl: None,
    };
    let mut src = src;
    src.columns[1].default_value = Some("'{}'".into());

    let mapped = map_structure_for_target(ConnectionKind::Mysql, &src).unwrap();
    assert_eq!(mapped[1].data_type, "JSON");
    assert!(
        mapped[1].default_value.is_none(),
        "MySQL JSON 列不得生成字面量默认值（ERROR 1101）"
    );
    let stmts = build_auto_create_statements(
        ConnectionKind::Mysql,
        Some("app"),
        "docs_copy",
        &mapped,
        &src.indexes,
        &src.foreign_keys,
        &|_| true,
    )
    .unwrap();
    assert_eq!(
        stmts.len(),
        1,
        "MySQL JSON 列的索引与外键均应跳过，仅保留建表语句: {stmts:?}"
    );
    assert!(!stmts[0].contains("FOREIGN KEY"), "{}", stmts[0]);
}

#[test]
fn temporal_defaults_are_dialect_aware() {
    let mut src = DbTableStructure {
        database: "main".into(),
        table: "events".into(),
        columns: vec![
            col("id", "INTEGER", false, true),
            col("d", "DATE", true, false),
            col("t", "TIME", true, false),
            col("ts", "TIMESTAMP", true, false),
        ],
        indexes: vec![],
        foreign_keys: vec![],
        ddl: None,
    };
    src.columns[1].default_value = Some("CURRENT_DATE".into());
    src.columns[2].default_value = Some("CURRENT_TIME".into());
    src.columns[3].default_value = Some("CURRENT_TIMESTAMP".into());

    let pg = map_structure_for_target(ConnectionKind::Postgres, &src).unwrap();
    assert_eq!(pg[1].default_value.as_deref(), Some("CURRENT_DATE"));
    assert_eq!(pg[2].default_value.as_deref(), Some("CURRENT_TIME"));
    assert_eq!(pg[3].default_value.as_deref(), Some("CURRENT_TIMESTAMP"));

    let sqlite = map_structure_for_target(ConnectionKind::Sqlite, &src).unwrap();
    assert_eq!(sqlite[1].default_value.as_deref(), Some("CURRENT_DATE"));
    assert_eq!(
        sqlite[3].default_value.as_deref(),
        Some("CURRENT_TIMESTAMP")
    );

    // MySQL/MariaDB 使用带括号的表达式默认值，避免裸 CURRENT_DATE 语法错误
    let my = map_structure_for_target(ConnectionKind::Mysql, &src).unwrap();
    assert_eq!(my[1].default_value.as_deref(), Some("(CURRENT_DATE)"));
    assert_eq!(my[2].default_value.as_deref(), Some("(CURRENT_TIME)"));
    assert_eq!(my[3].default_value.as_deref(), Some("(CURRENT_TIMESTAMP)"));
    let maria = map_structure_for_target(ConnectionKind::Mariadb, &src).unwrap();
    assert_eq!(maria[1].default_value.as_deref(), Some("(CURRENT_DATE)"));

    // SQL Server 无 CURRENT_DATE / CURRENT_TIME 关键字 → 跳过；CURRENT_TIMESTAMP 保留
    let ms = map_structure_for_target(ConnectionKind::Sqlserver, &src).unwrap();
    assert!(ms[1].default_value.is_none());
    assert!(ms[2].default_value.is_none());
    assert_eq!(ms[3].default_value.as_deref(), Some("CURRENT_TIMESTAMP"));
}

#[test]
fn pg_fk_references_are_normalized_for_self_refs_and_other_dialects() {
    // 非 PG 目标去掉 schema 前缀；PG 目标保留 schema，自引用统一改写为目标表名
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Sqlite, "users", "public.orgs"),
        "orgs"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Mysql, "users", "public.orgs"),
        "orgs"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Mariadb, "users", "public.orgs"),
        "orgs"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Sqlserver, "users", "public.orgs"),
        "orgs"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Postgres, "users", "public.orgs"),
        "public.orgs"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Postgres, "users", "public.users"),
        "users"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Postgres, "public.users", "users"),
        "public.users"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Postgres, "public.users", "public.users"),
        "public.users"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Postgres, "myschema.users", "public.users"),
        "public.users",
        "不同 schema 的同名表不是自引用"
    );
    // Oracle 显式目标 Schema 时保留 / 补齐 OWNER. 限定，避免指向当前用户 Schema
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Oracle, "HR.USERS", "ORGS"),
        "HR.ORGS"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Oracle, "HR.USERS", "OTHER.ORGS"),
        "OTHER.ORGS"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Oracle, "HR.USERS", "USERS"),
        "HR.USERS"
    );
    assert_eq!(
        normalize_fk_ref_table(ConnectionKind::Oracle, "USERS", "ORGS"),
        "ORGS",
        "未指定目标 Schema 时保持未限定引用"
    );

    use oxihelm_types::{DbForeignKeyMeta, DbIndexMeta};
    let src = DbTableStructure {
        database: "main".into(),
        table: "users".into(),
        columns: vec![
            col("id", "INTEGER", false, true),
            col("org_id", "INTEGER", true, false),
            col("parent_id", "INTEGER", true, false),
        ],
        indexes: Vec::<DbIndexMeta>::new(),
        foreign_keys: vec![
            DbForeignKeyMeta {
                name: "fk_users_org".into(),
                columns: vec!["org_id".into()],
                referenced_table: "public.orgs".into(),
                referenced_columns: vec!["id".into()],
                on_update: None,
                on_delete: None,
            },
            DbForeignKeyMeta {
                name: "fk_users_parent".into(),
                columns: vec!["parent_id".into()],
                referenced_table: "public.users".into(),
                referenced_columns: vec!["id".into()],
                on_update: None,
                on_delete: None,
            },
        ],
        ddl: None,
    };

    // PG → SQLite：引用表去掉 public. 前缀
    let lite = map_structure_for_target(ConnectionKind::Sqlite, &src).unwrap();
    let lite_stmts = build_auto_create_statements(
        ConnectionKind::Sqlite,
        None,
        "users_copy",
        &lite,
        &src.indexes,
        &src.foreign_keys,
        &|_| true,
    )
    .unwrap();
    assert!(
        lite_stmts[0].contains("REFERENCES \"orgs\" (\"id\")"),
        "{:?}",
        lite_stmts[0]
    );
    assert!(
        !lite_stmts[0].contains("public.orgs"),
        "{:?}",
        lite_stmts[0]
    );

    // PG → PG：自引用外键（源 public.users，目标表名 users）归一化为 REFERENCES "users"
    let pg = map_structure_for_target(ConnectionKind::Postgres, &src).unwrap();
    let pg_stmts = build_auto_create_statements(
        ConnectionKind::Postgres,
        None,
        "users_copy_target",
        &pg,
        &src.indexes,
        &src.foreign_keys,
        &|ref_table| ref_table == "public.orgs",
    )
    .unwrap();
    assert!(
        pg_stmts[0].contains("REFERENCES \"public\".\"orgs\" (\"id\")"),
        "{:?}",
        pg_stmts[0]
    );
    assert!(
        !pg_stmts[0].contains("fk_users_parent"),
        "未允许的自引用不应生成: {:?}",
        pg_stmts[0]
    );

    // 自引用放行时：目标表 users，源引用 public.users → 生成 REFERENCES "users"
    let self_src = DbTableStructure {
        table: "users".into(),
        columns: pg[..2].to_vec(),
        indexes: vec![],
        foreign_keys: vec![DbForeignKeyMeta {
            name: "fk_users_parent".into(),
            columns: vec!["org_id".into()],
            referenced_table: "public.users".into(),
            referenced_columns: vec!["id".into()],
            on_update: None,
            on_delete: None,
        }],
        ..src.clone()
    };
    let self_mapped = map_structure_for_target(ConnectionKind::Postgres, &self_src).unwrap();
    let self_stmts = build_auto_create_statements(
        ConnectionKind::Postgres,
        None,
        "users",
        &self_mapped,
        &[],
        &self_src.foreign_keys,
        &|ref_table| ref_table == "users",
    )
    .unwrap();
    assert!(
        self_stmts[0].contains("REFERENCES \"users\" (\"id\")"),
        "PG 自引用应改写为目标表自身: {:?}",
        self_stmts[0]
    );
}

#[test]
fn scoped_index_names_are_truncated_within_dialect_identifier_limits() {
    use oxihelm_types::DbIndexMeta;

    let cols = vec![
        col("id", "INTEGER", false, true),
        col("note", "TEXT", true, false),
    ];
    let long_index = format!("idx_{}", "x".repeat(120));
    let indexes = vec![DbIndexMeta {
        name: long_index.clone(),
        columns: vec!["note".into()],
        is_unique: false,
        is_primary: false,
        index_type: None,
        include_columns: Vec::new(),
        filter: None,
    }];
    let body = DbTableStructure {
        database: "main".into(),
        table: "t".into(),
        columns: cols,
        indexes,
        foreign_keys: vec![],
        ddl: None,
    };
    for (kind, limit, marker) in [
        (ConnectionKind::Postgres, 63usize, '"'),
        (ConnectionKind::Mysql, 64usize, '`'),
    ] {
        let mapped = map_structure_for_target(kind, &body).unwrap();
        let stmts = build_auto_create_statements(
            kind,
            None,
            "very_long_target_table_name",
            &mapped,
            &body.indexes,
            &[],
            &|_| true,
        )
        .unwrap();
        let sql = &stmts[1];
        let start = sql.find(marker).unwrap() + 1;
        let end = sql[start..].find(marker).unwrap() + start;
        let ident = &sql[start..end];
        assert!(
            ident.chars().count() <= limit,
            "标识符超长: {ident} ({})",
            ident.chars().count()
        );
        assert!(ident.contains('_'), "截断名应保留哈希后缀: {ident}");
        assert_ne!(ident, long_index);
    }
}

#[test]
fn mysql_insert_chunks_split_single_pass_by_serialized_bytes() {
    let metas = vec![
        col("id", "BIGINT", false, true),
        col("body", "LONGTEXT", true, false),
    ];
    let cols = vec!["id".to_string(), "body".to_string()];
    let spec = InsertSqlSpec {
        kind: ConnectionKind::Mysql,
        database: Some("app"),
        table: "wide",
        target_cols: &cols,
        target_metas: &metas,
        pk_cols: &[],
        mode: TransferMode::Append,
    };
    let rows: Vec<Vec<ExportCell>> = (1..=5)
        .map(|id| {
            vec![
                ExportCell::Json(json!(id)),
                ExportCell::Json(json!("x".repeat(400))),
            ]
        })
        .collect();
    let chunks = build_mysql_insert_chunks(&spec, &rows, 1_000).unwrap();
    assert!(
        chunks.len() >= 2,
        "宽行必须按字节上限拆成多批: {:?}",
        chunks.iter().map(|(s, _)| s.len()).collect::<Vec<_>>()
    );
    let total_rows: usize = chunks.iter().map(|(_, n)| *n).sum();
    assert_eq!(total_rows, 5, "拆分后总行数必须守恒");
    for (sql, rows_in_chunk) in &chunks {
        assert!(
            sql.starts_with("INSERT INTO `app`.`wide` (`id`, `body`) VALUES ("),
            "{sql}"
        );
        assert!(sql.ends_with(");"), "{sql}");
        // 每批元组数与声明行数一致（每行形如 (id, 'xxx')）
        assert_eq!(sql.matches("), (").count() + 1, *rows_in_chunk);
        if *rows_in_chunk > 1 {
            assert!(
                sql.len() <= 1_000,
                "多行批次不得超过字节上限: {} > 1000",
                sql.len()
            );
        }
    }

    // 单行本身超限时不可再拆：独立成批并保持完整性
    let huge = vec![vec![
        ExportCell::Json(json!(1)),
        ExportCell::Json(json!("y".repeat(1_500))),
    ]];
    let single = build_mysql_insert_chunks(&spec, &huge, 1_000).unwrap();
    assert_eq!(single.len(), 1);
    assert_eq!(single[0].1, 1);
    assert!(single[0].0.len() > 1_000);
}
