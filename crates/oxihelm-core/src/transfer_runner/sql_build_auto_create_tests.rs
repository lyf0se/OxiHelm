//! 自动建表（默认值 / 索引 / 外键）与 PostgreSQL COPY 编码的纯函数单测（自 `sql_build_tests.rs` 拆出）。

use super::*;

#[test]
fn auto_create_maps_portable_defaults_indexes_and_foreign_keys() {
    use oxihelm_types::{DbForeignKeyMeta, DbIndexMeta};

    let src = DbTableStructure {
        database: "main".into(),
        table: "users".into(),
        columns: vec![
            col("id", "INTEGER", false, true),
            col("org_id", "INTEGER", true, false),
            col("status", "TEXT", true, false),
            col("active", "BOOLEAN", false, false),
            col("created_at", "TIMESTAMP", true, false),
            col("weird", "TEXT", true, false),
        ],
        indexes: vec![
            DbIndexMeta {
                name: "PRIMARY".into(),
                columns: vec!["id".into()],
                is_unique: true,
                is_primary: true,
                index_type: Some("BTREE".into()),
                include_columns: Vec::new(),
                filter: None,
            },
            DbIndexMeta {
                name: "idx_users_status".into(),
                columns: vec!["status".into()],
                is_unique: false,
                is_primary: false,
                index_type: Some("BTREE".into()),
                include_columns: Vec::new(),
                filter: None,
            },
            DbIndexMeta {
                name: "ux_users_status_active".into(),
                columns: vec!["status".into(), "active".into()],
                is_unique: true,
                is_primary: false,
                index_type: Some("BTREE".into()),
                include_columns: Vec::new(),
                filter: None,
            },
            DbIndexMeta {
                name: "sqlite_autoindex_users_1".into(),
                columns: vec!["status".into()],
                is_unique: true,
                is_primary: false,
                index_type: Some("BTREE".into()),
                include_columns: Vec::new(),
                filter: None,
            },
            DbIndexMeta {
                name: "idx_missing_col".into(),
                columns: vec!["no_such_col".into()],
                is_unique: false,
                is_primary: false,
                index_type: None,
                include_columns: Vec::new(),
                filter: None,
            },
        ],
        foreign_keys: vec![
            DbForeignKeyMeta {
                name: "fk_users_org".into(),
                columns: vec!["org_id".into()],
                referenced_table: "orgs".into(),
                referenced_columns: vec!["id".into()],
                on_update: None,
                on_delete: Some("CASCADE".into()),
            },
            DbForeignKeyMeta {
                name: "fk_users_bad_action".into(),
                columns: vec!["status".into()],
                referenced_table: "orgs".into(),
                referenced_columns: vec!["id".into()],
                on_update: Some("EXPLODE".into()),
                on_delete: None,
            },
        ],
        ddl: None,
    };
    let mut src = src;
    for column in &mut src.columns {
        match column.name.as_str() {
            "status" => column.default_value = Some("'new'".into()),
            "active" => column.default_value = Some("true".into()),
            "created_at" => column.default_value = Some("CURRENT_TIMESTAMP".into()),
            "weird" => column.default_value = Some("(datetime('now'))".into()),
            _ => {}
        }
    }

    // SQLite：内联外键 + 索引语句；可移植默认值（字面量/布尔/CURRENT_TIMESTAMP）复制，方言函数跳过
    let mapped = map_structure_for_target(ConnectionKind::Sqlite, &src).unwrap();
    let stmts = build_auto_create_statements(
        ConnectionKind::Sqlite,
        None,
        "users_copy",
        &mapped,
        &src.indexes,
        &src.foreign_keys,
        &|_| true,
    )
    .unwrap();
    assert_eq!(
        stmts[0],
        "CREATE TABLE IF NOT EXISTS \"users_copy\" (\"id\" INTEGER NOT NULL, \"org_id\" INTEGER, \"status\" TEXT DEFAULT 'new', \"active\" INTEGER DEFAULT 1 NOT NULL, \"created_at\" TEXT DEFAULT CURRENT_TIMESTAMP, \"weird\" TEXT, PRIMARY KEY (\"id\"), CONSTRAINT \"users_copy__fk_users_org\" FOREIGN KEY (\"org_id\") REFERENCES \"orgs\" (\"id\") ON DELETE CASCADE);"
    );
    assert_eq!(
        stmts[1..],
        vec![
            "CREATE INDEX \"users_copy__idx_users_status\" ON \"users_copy\" (\"status\");",
            "CREATE UNIQUE INDEX \"users_copy__ux_users_status_active\" ON \"users_copy\" (\"status\", \"active\");",
            "CREATE UNIQUE INDEX \"users_copy__idx_4\" ON \"users_copy\" (\"status\");",
        ]
    );

    // PostgreSQL：外键内联进 CREATE TABLE（CONSTRAINT ... FOREIGN KEY）；引用表不被允许（返回 false）时跳过
    let pg_mapped = map_structure_for_target(ConnectionKind::Postgres, &src).unwrap();
    let pg_stmt = &pg_mapped[3];
    assert_eq!(pg_stmt.default_value.as_deref(), Some("TRUE"));
    assert_eq!(pg_mapped[2].default_value.as_deref(), Some("'new'"));
    assert!(pg_mapped[5].default_value.is_none());
    let pg_stmts = build_auto_create_statements(
        ConnectionKind::Postgres,
        None,
        "users_copy",
        &pg_mapped,
        &src.indexes,
        &src.foreign_keys,
        &|ref_table| ref_table == "orgs",
    )
    .unwrap();
    assert!(
        pg_stmts[0].starts_with("CREATE TABLE IF NOT EXISTS \"users_copy\""),
        "{:?}",
        pg_stmts[0]
    );
    assert!(
        pg_stmts[0].contains("CONSTRAINT \"users_copy__fk_users_org\" FOREIGN KEY (\"org_id\") REFERENCES \"orgs\" (\"id\") ON DELETE CASCADE"),
        "{:?}",
        pg_stmts[0]
    );
    assert!(
        !pg_stmts[0].contains("fk_users_bad_action"),
        "不可移植动作的外键应跳过: {:?}",
        pg_stmts[0]
    );
    assert!(
        pg_stmts.iter().all(|stmt| !stmt.starts_with("ALTER TABLE")),
        "外键应内联在 CREATE TABLE，不得升级为 L2 ALTER TABLE: {pg_stmts:?}"
    );
    let pg_denied = build_auto_create_statements(
        ConnectionKind::Postgres,
        None,
        "users_copy",
        &pg_mapped,
        &[],
        &src.foreign_keys,
        &|_| false,
    )
    .unwrap();
    assert_eq!(
        pg_denied.len(),
        1,
        "引用表不可用时不得生成外键语句: {pg_denied:?}"
    );

    // MySQL：布尔默认值 TRUE/FALSE 且反引号引用
    let my_mapped = map_structure_for_target(ConnectionKind::Mysql, &src).unwrap();
    let my_stmts = build_auto_create_statements(
        ConnectionKind::Mysql,
        Some("app"),
        "users_copy",
        &my_mapped,
        &src.indexes[1..2],
        &src.foreign_keys[..1],
        &|_| true,
    )
    .unwrap();
    assert!(
        my_stmts[0].contains("`active` TINYINT(1) DEFAULT TRUE NOT NULL"),
        "{:?}",
        my_stmts[0]
    );
    assert!(
        my_stmts[1].starts_with(
            "CREATE INDEX `users_copy__idx_users_status` ON `app`.`users_copy` (`status`);"
        ),
        "{:?}",
        my_stmts[1]
    );
    assert!(
        my_stmts[0].contains("CONSTRAINT `users_copy__fk_users_org` FOREIGN KEY (`org_id`) REFERENCES `orgs` (`id`) ON DELETE CASCADE"),
        "{:?}",
        my_stmts[0]
    );
    assert_eq!(
        my_stmts.len(),
        2,
        "MySQL 不应再生成独立 ALTER TABLE 语句: {my_stmts:?}"
    );
}

#[test]
fn pg_copy_sql_and_text_payload_encode_rows_with_escapes_and_nulls() {
    assert_eq!(
        build_pg_copy_sql(
            Some("app"),
            "public.users_copy",
            &["id".into(), "name".into()]
        )
        .unwrap(),
        "COPY \"public\".\"users_copy\" (\"id\", \"name\") FROM STDIN"
    );
    let metas = vec![
        col("id", "BIGINT", false, true),
        col("name", "TEXT", true, false),
        col("payload", "BYTEA", true, false),
    ];
    let rows = vec![
        vec![
            ExportCell::Json(json!(1)),
            ExportCell::Json(json!("a\tb\n\\c")),
            ExportCell::Bytes(vec![0xde, 0xad]),
        ],
        vec![
            ExportCell::Json(json!(2)),
            ExportCell::Json(json!(null)),
            ExportCell::Json(json!(null)),
        ],
    ];
    let payload = encode_pg_copy_batch(&rows, &metas).unwrap();
    assert_eq!(payload, "1\ta\\tb\\n\\\\c\t\\\\xdead\n2\t\\N\t\\N\n");

    // 占位文本在 COPY 通道同样 fail-closed
    let err = encode_pg_copy_batch(
        &[vec![
            ExportCell::Json(json!(1)),
            ExportCell::Json(json!("<BINARY 4 bytes>")),
            ExportCell::Json(json!(null)),
        ]],
        &metas,
    )
    .unwrap_err();
    assert!(err.to_string().contains("占位文本"));

    // 列数不一致在编码阶段即拒绝
    assert!(encode_pg_copy_batch(&[vec![ExportCell::Json(json!(1))]], &metas).is_err());

    // 默认批大小：PostgreSQL COPY / MySQL 字节自适应批 1000，其余引擎保持 200
    assert_eq!(default_batch_size_for(ConnectionKind::Postgres), 1000);
    assert_eq!(default_batch_size_for(ConnectionKind::Mysql), 1000);
    assert_eq!(default_batch_size_for(ConnectionKind::Mariadb), 1000);
    assert_eq!(default_batch_size_for(ConnectionKind::Sqlite), 200);
    assert_eq!(default_batch_size_for(ConnectionKind::Sqlserver), 200);
}

#[test]
fn oracle_auto_create_maps_types_bounded_keys_and_ddl_guard() {
    use oxihelm_types::{DbForeignKeyMeta, DbIndexMeta};

    let src = DbTableStructure {
        database: "HR".into(),
        table: "USERS".into(),
        columns: vec![
            col("ID", "INTEGER", false, true),
            col("ORG_ID", "INTEGER", true, false),
            col("CODE", "TEXT", false, false),
            col("BIO", "TEXT", true, false),
            col("RAW_DATA", "BLOB", true, false),
            col("ACTIVE", "BOOLEAN", false, false),
            col("CREATED_AT", "TIMESTAMP", true, false),
            col("META", "JSON", true, false),
        ],
        indexes: vec![DbIndexMeta {
            name: "UX_USERS_CODE".into(),
            columns: vec!["CODE".into()],
            is_unique: true,
            is_primary: false,
            index_type: None,
            include_columns: Vec::new(),
            filter: None,
        }],
        foreign_keys: vec![DbForeignKeyMeta {
            name: "FK_USERS_ORG".into(),
            columns: vec!["ORG_ID".into()],
            referenced_table: "ORGS".into(),
            referenced_columns: vec!["ID".into()],
            on_update: None,
            on_delete: Some("CASCADE".into()),
        }],
        ddl: None,
    };
    let mapped = map_structure_for_target(ConnectionKind::Oracle, &src).unwrap();
    let by_name = |name: &str| mapped.iter().find(|c| c.name == name).unwrap();
    assert_eq!(by_name("ID").data_type, "NUMBER(19)");
    assert_eq!(by_name("ORG_ID").data_type, "NUMBER(19)");
    // 索引 / 外键约束列与主键收窄为可索引有界类型
    assert_eq!(by_name("CODE").data_type, "VARCHAR2(255)");
    assert_eq!(by_name("BIO").data_type, "CLOB");
    assert_eq!(by_name("RAW_DATA").data_type, "BLOB");
    assert_eq!(by_name("ACTIVE").data_type, "NUMBER(1)");
    assert_eq!(by_name("CREATED_AT").data_type, "TIMESTAMP");
    assert_eq!(by_name("META").data_type, "CLOB");
    assert_eq!(by_name("META").default_value, None);

    let statements = build_auto_create_statements(
        ConnectionKind::Oracle,
        Some("HR"),
        "HR.USERS",
        &mapped,
        &src.indexes,
        &src.foreign_keys,
        &|_| true,
    )
    .unwrap();
    let create = &statements[0];
    assert!(
        create.starts_with("CREATE TABLE \"HR\".\"USERS\" ("),
        "{create}"
    );
    assert!(create.ends_with(");"), "{create}");
    assert!(
        create.contains("CONSTRAINT \"USERS__FK_USERS_ORG\" FOREIGN KEY"),
        "{create}"
    );
    assert!(
        create.contains("REFERENCES \"HR\".\"ORGS\" (\"ID\") ON DELETE CASCADE"),
        "{create}"
    );
    // 索引名受 Oracle 30 字节上限保护，仍按目标表作用域拼接
    assert!(statements.iter().any(|s| s.starts_with(
        "CREATE UNIQUE INDEX \"USERS__UX_USERS_CODE\" ON \"HR\".\"USERS\" (\"CODE\");"
    )));
    // 有界列类型用于主键 / 索引列；Oracle 不允许 TEXT 主键
    let pk_only = map_structure_for_target(
        ConnectionKind::Oracle,
        &DbTableStructure {
            columns: vec![col("ID", "TEXT", false, true)],
            indexes: vec![],
            foreign_keys: vec![],
            ..src.clone()
        },
    )
    .unwrap();
    assert_eq!(pk_only[0].data_type, "VARCHAR2(255)");
}

#[test]
fn oracle_fk_actions_omit_unsupported_and_qualify_schema() {
    use oxihelm_types::{DbForeignKeyMeta, DbIndexMeta};
    let src = DbTableStructure {
        database: "HR".into(),
        table: "HR.USERS".into(),
        columns: vec![
            col("ID", "INTEGER", false, true),
            col("DEPT_ID", "INTEGER", true, false),
            col("TEAM_ID", "INTEGER", true, false),
            col("PARENT_ID", "INTEGER", true, false),
        ],
        indexes: Vec::<DbIndexMeta>::new(),
        foreign_keys: vec![
            DbForeignKeyMeta {
                name: "FK_DEPT".into(),
                columns: vec!["DEPT_ID".into()],
                referenced_table: "DEPTS".into(),
                referenced_columns: vec!["ID".into()],
                on_update: Some("CASCADE".into()),
                on_delete: Some("RESTRICT".into()),
            },
            DbForeignKeyMeta {
                name: "FK_TEAM".into(),
                columns: vec!["TEAM_ID".into()],
                referenced_table: "OTHER.TEAMS".into(),
                referenced_columns: vec!["ID".into()],
                on_update: None,
                on_delete: Some("NO ACTION".into()),
            },
            DbForeignKeyMeta {
                name: "FK_PARENT".into(),
                columns: vec!["PARENT_ID".into()],
                referenced_table: "USERS".into(),
                referenced_columns: vec!["ID".into()],
                on_update: None,
                on_delete: Some("SET NULL".into()),
            },
        ],
        ddl: None,
    };
    let mapped = map_structure_for_target(ConnectionKind::Oracle, &src).unwrap();
    let statements = build_auto_create_statements(
        ConnectionKind::Oracle,
        Some("HR"),
        "HR.USERS",
        &mapped,
        &src.indexes,
        &src.foreign_keys,
        &|_| true,
    )
    .unwrap();
    let create = &statements[0];
    // Oracle 不支持 ON UPDATE / RESTRICT / NO ACTION：省略这些动作，仅保留 CASCADE / SET NULL
    assert!(
        create.contains("REFERENCES \"HR\".\"DEPTS\" (\"ID\")"),
        "{create}"
    );
    assert!(!create.contains("ON UPDATE"), "{create}");
    assert!(!create.contains("RESTRICT"), "{create}");
    assert!(!create.contains("NO ACTION"), "{create}");
    assert!(
        create.contains("REFERENCES \"OTHER\".\"TEAMS\" (\"ID\")"),
        "{create}"
    );
    // 自引用沿用目标表 Schema 限定，并保留 SET NULL
    assert!(
        create.contains("REFERENCES \"HR\".\"USERS\" (\"ID\") ON DELETE SET NULL"),
        "{create}"
    );
    // 非主键索引携带 OWNER 前缀（目标表已限定 HR.USERS）
    let with_index = DbTableStructure {
        indexes: vec![DbIndexMeta {
            name: "IX_USERS_DEPT".into(),
            columns: vec!["DEPT_ID".into()],
            is_unique: false,
            is_primary: false,
            index_type: None,
            include_columns: Vec::new(),
            filter: None,
        }],
        ..src.clone()
    };
    let stmts = build_auto_create_statements(
        ConnectionKind::Oracle,
        Some("HR"),
        "HR.USERS",
        &mapped,
        &with_index.indexes,
        &[],
        &|_| true,
    )
    .unwrap();
    assert!(
        stmts
            .iter()
            .any(|s| s.contains("ON \"HR\".\"USERS\" (\"DEPT_ID\")")),
        "{stmts:?}"
    );
}

#[path = "sql_build_constraint_tests.rs"]
mod constraint_tests;
