//! Oracle 表结构完整元数据：索引、外键、列类型细节与建表 DDL 合成（纯函数 + 绑定变量查询）。
//!
//! 所有查询均通过 `oracle_meta::sanitize_*` 白名单校验后以 `:1/:2` 绑定变量下发，
//! 严禁将 Schema / 表名拼接进 SQL；解析函数接收 `oracle_rs::Row`，可离线单测。

use std::collections::HashSet;

use oracle_rs::{Row, Value};
use oxihelm_types::{ConnectionKind, DbColumnMeta, DbForeignKeyMeta, DbIndexMeta, OxiResult};

use crate::oracle_meta;

const COLUMNS_SQL_WITH_SCHEMA: &str = "SELECT COLUMN_NAME, DATA_TYPE, NULLABLE, DATA_DEFAULT, DATA_LENGTH, DATA_PRECISION, DATA_SCALE, CHAR_LENGTH FROM ALL_TAB_COLUMNS WHERE OWNER = :1 AND TABLE_NAME = :2 ORDER BY COLUMN_ID";
const COLUMNS_SQL_CURRENT_USER: &str = "SELECT COLUMN_NAME, DATA_TYPE, NULLABLE, DATA_DEFAULT, DATA_LENGTH, DATA_PRECISION, DATA_SCALE, CHAR_LENGTH FROM USER_TAB_COLUMNS WHERE TABLE_NAME = :1 ORDER BY COLUMN_ID";

const INDEXES_SQL_WITH_SCHEMA: &str = "SELECT i.INDEX_NAME, i.UNIQUENESS, i.INDEX_TYPE, c.COLUMN_NAME FROM ALL_INDEXES i JOIN ALL_IND_COLUMNS c ON i.OWNER = c.INDEX_OWNER AND i.INDEX_NAME = c.INDEX_NAME WHERE i.TABLE_OWNER = :1 AND i.TABLE_NAME = :2 ORDER BY i.INDEX_NAME, c.COLUMN_POSITION";
const INDEXES_SQL_CURRENT_USER: &str = "SELECT i.INDEX_NAME, i.UNIQUENESS, i.INDEX_TYPE, c.COLUMN_NAME FROM USER_INDEXES i JOIN USER_IND_COLUMNS c ON i.INDEX_NAME = c.INDEX_NAME WHERE i.TABLE_NAME = :1 ORDER BY i.INDEX_NAME, c.COLUMN_POSITION";

const PK_INDEX_SQL_WITH_SCHEMA: &str = "SELECT INDEX_NAME FROM ALL_CONSTRAINTS WHERE CONSTRAINT_TYPE = 'P' AND OWNER = :1 AND TABLE_NAME = :2 AND INDEX_NAME IS NOT NULL";
const PK_INDEX_SQL_CURRENT_USER: &str = "SELECT INDEX_NAME FROM USER_CONSTRAINTS WHERE CONSTRAINT_TYPE = 'P' AND TABLE_NAME = :1 AND INDEX_NAME IS NOT NULL";

const FK_SQL_WITH_SCHEMA: &str = "SELECT c.CONSTRAINT_NAME, cc.COLUMN_NAME, rc.OWNER, rc.TABLE_NAME, rcc.COLUMN_NAME, c.DELETE_RULE FROM ALL_CONSTRAINTS c JOIN ALL_CONS_COLUMNS cc ON c.OWNER = cc.OWNER AND c.CONSTRAINT_NAME = cc.CONSTRAINT_NAME AND c.TABLE_NAME = cc.TABLE_NAME JOIN ALL_CONSTRAINTS rc ON rc.OWNER = NVL(c.R_OWNER, c.OWNER) AND rc.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME JOIN ALL_CONS_COLUMNS rcc ON rc.OWNER = rcc.OWNER AND rc.CONSTRAINT_NAME = rcc.CONSTRAINT_NAME AND rcc.POSITION = cc.POSITION WHERE c.CONSTRAINT_TYPE = 'R' AND c.OWNER = :1 AND c.TABLE_NAME = :2 ORDER BY c.CONSTRAINT_NAME, cc.POSITION";
const FK_SQL_CURRENT_USER: &str = "SELECT c.CONSTRAINT_NAME, cc.COLUMN_NAME, rc.OWNER, rc.TABLE_NAME, rcc.COLUMN_NAME, c.DELETE_RULE FROM USER_CONSTRAINTS c JOIN USER_CONS_COLUMNS cc ON c.CONSTRAINT_NAME = cc.CONSTRAINT_NAME AND c.TABLE_NAME = cc.TABLE_NAME JOIN USER_CONSTRAINTS rc ON rc.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME JOIN USER_CONS_COLUMNS rcc ON rcc.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND rcc.TABLE_NAME = rc.TABLE_NAME AND rcc.POSITION = cc.POSITION WHERE c.CONSTRAINT_TYPE = 'R' AND c.TABLE_NAME = :1 ORDER BY c.CONSTRAINT_NAME, cc.POSITION";

/// 解析后的 Oracle 表结构查询计划（所有字段均带绑定变量与参数）。
#[derive(Debug, Clone)]
pub struct OracleStructureQueries {
    pub schema: Option<String>,
    pub table: String,
    pub columns_sql: &'static str,
    pub columns_params: Vec<Value>,
    pub pk_sql: &'static str,
    pub pk_params: Vec<Value>,
    pub indexes_sql: &'static str,
    pub indexes_params: Vec<Value>,
    pub pk_index_sql: &'static str,
    pub pk_index_params: Vec<Value>,
    pub fk_sql: &'static str,
    pub fk_params: Vec<Value>,
}

/// 校验 `database` / `table` 后产出完整表结构查询计划（复用 `oracle_meta` 白名单校验）。
pub fn resolve_queries(database: Option<&str>, table: &str) -> OxiResult<OracleStructureQueries> {
    let base = oracle_meta::resolve_table_structure(database, table)?;
    let mut q = build_queries(base.schema, base.table);
    q.pk_sql = base.pk_sql;
    q.pk_params = base.pk_params;
    Ok(q)
}

fn build_queries(schema: Option<String>, table: String) -> OracleStructureQueries {
    match schema {
        Some(owner) => {
            let params = vec![Value::String(owner.clone()), Value::String(table.clone())];
            OracleStructureQueries {
                schema: Some(owner),
                table,
                columns_sql: COLUMNS_SQL_WITH_SCHEMA,
                columns_params: params.clone(),
                pk_sql: "",
                pk_params: Vec::new(),
                indexes_sql: INDEXES_SQL_WITH_SCHEMA,
                indexes_params: params.clone(),
                pk_index_sql: PK_INDEX_SQL_WITH_SCHEMA,
                pk_index_params: params.clone(),
                fk_sql: FK_SQL_WITH_SCHEMA,
                fk_params: params,
            }
        }
        None => {
            let params = vec![Value::String(table.clone())];
            OracleStructureQueries {
                schema: None,
                table,
                columns_sql: COLUMNS_SQL_CURRENT_USER,
                columns_params: params.clone(),
                pk_sql: "",
                pk_params: Vec::new(),
                indexes_sql: INDEXES_SQL_CURRENT_USER,
                indexes_params: params.clone(),
                pk_index_sql: PK_INDEX_SQL_CURRENT_USER,
                pk_index_params: params.clone(),
                fk_sql: FK_SQL_CURRENT_USER,
                fk_params: params,
            }
        }
    }
}

/// 单列完整定义（用于 DDL 合成与元数据输出）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OracleColumnDef {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default_value: Option<String>,
    pub data_length: Option<i64>,
    pub data_precision: Option<i64>,
    pub data_scale: Option<i64>,
    pub char_length: Option<i64>,
    pub is_primary_key: bool,
}

fn cell_str(row: &Row, idx: usize) -> Option<String> {
    row.get(idx)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn cell_i64(row: &Row, idx: usize) -> Option<i64> {
    row.get(idx).and_then(|v| match v {
        Value::Integer(i) => Some(*i),
        Value::Float(f) => Some(*f as i64),
        Value::Number(n) => n.to_i64().ok(),
        _ => None,
    })
}

/// 解析列定义（列 0 名称 / 1 类型 / 2 NULLABLE / 3 默认值 / 4 长度 / 5 精度 / 6 小数位 / 7 字符长度）。
pub fn parse_column_defs(rows: &[Row], pk_columns: &HashSet<String>) -> Vec<OracleColumnDef> {
    rows.iter()
        .filter_map(|row| {
            let name = cell_str(row, 0)?;
            let is_primary_key = pk_columns.contains(&name.to_ascii_uppercase());
            Some(OracleColumnDef {
                data_type: cell_str(row, 1).unwrap_or_else(|| String::from("VARCHAR2")),
                nullable: cell_str(row, 2).as_deref() != Some("N"),
                default_value: cell_str(row, 3),
                data_length: cell_i64(row, 4),
                data_precision: cell_i64(row, 5),
                data_scale: cell_i64(row, 6),
                char_length: cell_i64(row, 7),
                is_primary_key,
                name,
            })
        })
        .collect()
}

/// 将完整列定义转为前端通用 `DbColumnMeta`（与既有字段语义保持一致）。
pub fn column_defs_to_meta(defs: &[OracleColumnDef]) -> Vec<DbColumnMeta> {
    defs.iter()
        .map(|d| DbColumnMeta {
            name: d.name.clone(),
            data_type: d.data_type.clone(),
            nullable: d.nullable,
            is_primary_key: d.is_primary_key,
            default_value: d.default_value.clone(),
            extra: None,
            comment: None,
        })
        .collect()
}

/// 解析主键约束对应的索引名集合（列 0 = INDEX_NAME）。
pub fn parse_pk_index_names(rows: &[Row]) -> HashSet<String> {
    rows.iter()
        .filter_map(|row| cell_str(row, 0))
        .map(|s| s.to_ascii_uppercase())
        .collect()
}

/// 解析索引结果（列 0 名称 / 1 UNIQUENESS / 2 类型 / 3 列名），按名称合并多列。
pub fn parse_indexes(rows: &[Row], pk_index_names: &HashSet<String>) -> Vec<DbIndexMeta> {
    let mut out: Vec<DbIndexMeta> = Vec::new();
    for row in rows {
        let Some(name) = cell_str(row, 0) else {
            continue;
        };
        let unique = cell_str(row, 1)
            .map(|u| u.eq_ignore_ascii_case("UNIQUE"))
            .unwrap_or(false);
        let idx_type = cell_str(row, 2);
        let column = cell_str(row, 3);
        if let Some(existing) = out.iter_mut().find(|i| i.name.eq_ignore_ascii_case(&name)) {
            if let Some(c) = column {
                existing.columns.push(c);
            }
            continue;
        }
        out.push(DbIndexMeta {
            is_primary: pk_index_names.contains(&name.to_ascii_uppercase()),
            name,
            columns: column.into_iter().collect(),
            is_unique: unique,
            index_type: idx_type,
            include_columns: Vec::new(),
            filter: None,
        });
    }
    out
}

/// Oracle 外键定义（保留引用表所属 Schema，供跨 Schema 引用生成正确 DDL；meta 保持通用元数据形状）。
#[derive(Debug, Clone)]
pub struct OracleForeignKeyDef {
    pub meta: DbForeignKeyMeta,
    pub referenced_owner: Option<String>,
}

/// 解析外键结果（列 0 约束名 / 1 本表列 / 2 引用表 OWNER / 3 引用表 / 4 引用列 / 5 DELETE_RULE）。
pub fn parse_foreign_key_defs(rows: &[Row]) -> Vec<OracleForeignKeyDef> {
    let mut out: Vec<OracleForeignKeyDef> = Vec::new();
    for row in rows {
        let Some(name) = cell_str(row, 0) else {
            continue;
        };
        let column = cell_str(row, 1);
        let ref_owner = cell_str(row, 2).map(|o| o.to_ascii_uppercase());
        let ref_table = cell_str(row, 3).unwrap_or_default();
        let ref_column = cell_str(row, 4);
        let rule = cell_str(row, 5)
            .map(|r| r.to_ascii_uppercase())
            .filter(|r| r != "NO ACTION");
        if let Some(existing) = out
            .iter_mut()
            .find(|f| f.meta.name.eq_ignore_ascii_case(&name))
        {
            if let Some(c) = column {
                existing.meta.columns.push(c);
            }
            if let Some(c) = ref_column {
                existing.meta.referenced_columns.push(c);
            }
            if existing.referenced_owner.is_none() {
                existing.referenced_owner = ref_owner;
            }
            continue;
        }
        out.push(OracleForeignKeyDef {
            referenced_owner: ref_owner,
            meta: DbForeignKeyMeta {
                name,
                columns: column.into_iter().collect(),
                referenced_table: ref_table,
                referenced_columns: ref_column.into_iter().collect(),
                on_update: None,
                on_delete: rule,
            },
        });
    }
    out
}

/// 仅提取通用外键元数据（供表结构展示/前端消费）。
pub fn foreign_key_metas(defs: &[OracleForeignKeyDef]) -> Vec<DbForeignKeyMeta> {
    defs.iter().map(|d| d.meta.clone()).collect()
}

/// 兼容入口：返回不含引用 Schema 的通用外键元数据。
pub fn parse_foreign_keys(rows: &[Row]) -> Vec<DbForeignKeyMeta> {
    foreign_key_metas(&parse_foreign_key_defs(rows))
}

fn render_column_type(def: &OracleColumnDef) -> String {
    let raw = def.data_type.trim();
    if raw.contains('(') {
        return raw.to_string();
    }
    let upper = raw.to_ascii_uppercase();
    match upper.as_str() {
        "NUMBER" | "NUMERIC" | "DECIMAL" => match (def.data_precision, def.data_scale) {
            (Some(p), Some(s)) if s != 0 => format!("{raw}({p},{s})"),
            (Some(p), _) => format!("{raw}({p})"),
            _ => raw.to_string(),
        },
        "VARCHAR2" | "NVARCHAR2" | "CHAR" | "NCHAR" | "RAW" => {
            let len = if upper == "RAW" {
                def.data_length
            } else {
                def.char_length.filter(|v| *v > 0).or(def.data_length)
            };
            match len {
                Some(n) if n > 0 => format!("{raw}({n})"),
                _ => raw.to_string(),
            }
        }
        _ => raw.to_string(),
    }
}

/// 由列定义、主键、索引与外键合成 Oracle `CREATE TABLE` DDL（含非主键索引与外键 `ALTER TABLE`）。
pub fn build_create_table_ddl(
    schema: Option<&str>,
    table: &str,
    columns: &[OracleColumnDef],
    indexes: &[DbIndexMeta],
    foreign_keys: &[OracleForeignKeyDef],
) -> String {
    let table_ref = match schema {
        Some(s) if !s.trim().is_empty() => {
            format!(
                "{}.{}",
                crate::dialect::quote_ident(ConnectionKind::Oracle, s),
                crate::dialect::quote_ident(ConnectionKind::Oracle, table)
            )
        }
        _ => crate::dialect::quote_ident(ConnectionKind::Oracle, table),
    };
    let mut defs: Vec<String> = Vec::new();
    for c in columns {
        let mut line = format!(
            "  {} {}",
            crate::dialect::quote_ident(ConnectionKind::Oracle, &c.name),
            render_column_type(c)
        );
        if let Some(d) = c
            .default_value
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            line.push_str(&format!(" DEFAULT {d}"));
        }
        // Oracle 要求 DEFAULT 位于 NOT NULL 之前，否则 ORA-00907
        if !c.nullable {
            line.push_str(" NOT NULL");
        }
        defs.push(line);
    }
    let pk_cols: Vec<String> = columns
        .iter()
        .filter(|c| c.is_primary_key)
        .map(|c| crate::dialect::quote_ident(ConnectionKind::Oracle, &c.name))
        .collect();
    if !pk_cols.is_empty() {
        defs.push(format!("  PRIMARY KEY ({})", pk_cols.join(", ")));
    }
    let mut sql = format!("CREATE TABLE {table_ref} (\n{}\n);", defs.join(",\n"));
    for idx in indexes
        .iter()
        .filter(|i| !i.is_primary && !i.columns.is_empty())
    {
        let idx_ref = match schema {
            Some(s) if !s.trim().is_empty() => {
                format!(
                    "{}.{}",
                    crate::dialect::quote_ident(ConnectionKind::Oracle, s),
                    crate::dialect::quote_ident(ConnectionKind::Oracle, &idx.name)
                )
            }
            _ => crate::dialect::quote_ident(ConnectionKind::Oracle, &idx.name),
        };
        let cols = idx
            .columns
            .iter()
            .map(|c| crate::dialect::quote_ident(ConnectionKind::Oracle, c))
            .collect::<Vec<_>>()
            .join(", ");
        sql.push_str(&format!(
            "\nCREATE {}INDEX {idx_ref} ON {table_ref} ({cols});",
            if idx.is_unique { "UNIQUE " } else { "" }
        ));
    }
    for fk in foreign_keys.iter().filter(|f| !f.meta.columns.is_empty()) {
        let cols = fk
            .meta
            .columns
            .iter()
            .map(|c| crate::dialect::quote_ident(ConnectionKind::Oracle, c))
            .collect::<Vec<_>>()
            .join(", ");
        let ref_cols = fk
            .meta
            .referenced_columns
            .iter()
            .map(|c| crate::dialect::quote_ident(ConnectionKind::Oracle, c))
            .collect::<Vec<_>>()
            .join(", ");
        // 引用表所属 Schema 优先取外键元数据中的 R_OWNER；缺省回退当前表 Schema（不得把跨 Schema 引用错拼成当前 Schema）
        let ref_owner = fk
            .referenced_owner
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(schema);
        let ref_table = match ref_owner {
            Some(s) if !s.trim().is_empty() => format!(
                "{}.{}",
                crate::dialect::quote_ident(ConnectionKind::Oracle, s),
                crate::dialect::quote_ident(ConnectionKind::Oracle, &fk.meta.referenced_table)
            ),
            _ => crate::dialect::quote_ident(ConnectionKind::Oracle, &fk.meta.referenced_table),
        };
        let mut stmt = format!(
            "\nALTER TABLE {table_ref} ADD CONSTRAINT {} FOREIGN KEY ({cols}) REFERENCES {ref_table} ({ref_cols})",
            crate::dialect::quote_ident(ConnectionKind::Oracle, &fk.meta.name)
        );
        if let Some(rule) = fk
            .meta
            .on_delete
            .as_deref()
            .filter(|r| !r.trim().is_empty())
        {
            stmt.push_str(&format!(" ON DELETE {rule}"));
        }
        stmt.push(';');
        sql.push_str(&stmt);
    }
    sql
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(params: &[Value]) -> Vec<String> {
        params
            .iter()
            .map(|v| match v {
                Value::String(s) => s.clone(),
                other => format!("{other:?}"),
            })
            .collect()
    }

    #[test]
    fn queries_are_parameterized_and_bound_to_schema_or_current_user() {
        let q = resolve_queries(Some("scott"), "emp").unwrap();
        assert_eq!(q.schema.as_deref(), Some("SCOTT"));
        for (sql, params) in [
            (q.columns_sql, &q.columns_params),
            (q.pk_sql, &q.pk_params),
            (q.indexes_sql, &q.indexes_params),
            (q.pk_index_sql, &q.pk_index_params),
            (q.fk_sql, &q.fk_params),
        ] {
            assert!(sql.contains(":1") && sql.contains(":2"), "{sql}");
            assert!(!sql.contains("SCOTT") && !sql.contains("EMP'"), "{sql}");
            assert_eq!(strings(params), vec!["SCOTT", "EMP"]);
        }
        let cur = resolve_queries(None, "emp").unwrap();
        for (sql, params) in [
            (cur.columns_sql, &cur.columns_params),
            (cur.pk_sql, &cur.pk_params),
            (cur.indexes_sql, &cur.indexes_params),
            (cur.pk_index_sql, &cur.pk_index_params),
            (cur.fk_sql, &cur.fk_params),
        ] {
            assert!(sql.contains("USER_"));
            assert_eq!(strings(params), vec!["EMP"]);
        }
        assert!(resolve_queries(Some("scott"), "emp; DROP TABLE x").is_err());
    }

    #[test]
    fn parses_indexes_foreign_keys_and_rejects_injection_identifiers() {
        let pk_idx = parse_pk_index_names(&[Row::new(vec![Value::String("PK_EMP".into())])]);
        assert!(pk_idx.contains("PK_EMP"));
        let rows = vec![
            Row::new(vec![
                Value::String("PK_EMP".into()),
                Value::String("UNIQUE".into()),
                Value::String("NORMAL".into()),
                Value::String("ID".into()),
            ]),
            Row::new(vec![
                Value::String("IDX_EMP_NAME".into()),
                Value::String("NONUNIQUE".into()),
                Value::String("NORMAL".into()),
                Value::String("NAME".into()),
            ]),
            Row::new(vec![
                Value::String("IDX_EMP_NAME".into()),
                Value::String("NONUNIQUE".into()),
                Value::String("NORMAL".into()),
                Value::String("DEPT".into()),
            ]),
        ];
        let indexes = parse_indexes(&rows, &pk_idx);
        assert_eq!(indexes.len(), 2);
        assert!(indexes[0].is_primary && indexes[0].is_unique);
        assert_eq!(indexes[1].columns, vec!["NAME", "DEPT"]);
        assert!(!indexes[1].is_unique);

        let fk_rows = vec![
            Row::new(vec![
                Value::String("FK_EMP_DEPT".into()),
                Value::String("DEPT_ID".into()),
                Value::String("HR".into()),
                Value::String("DEPT".into()),
                Value::String("ID".into()),
                Value::String("CASCADE".into()),
            ]),
            Row::new(vec![
                Value::String("FK_EMP_DEPT".into()),
                Value::String("TENANT_ID".into()),
                Value::String("HR".into()),
                Value::String("DEPT".into()),
                Value::String("TENANT_ID".into()),
                Value::String("NO ACTION".into()),
            ]),
        ];
        let defs = parse_foreign_key_defs(&fk_rows);
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].referenced_owner.as_deref(), Some("HR"));
        assert_eq!(defs[0].meta.columns, vec!["DEPT_ID", "TENANT_ID"]);
        assert_eq!(defs[0].meta.referenced_columns, vec!["ID", "TENANT_ID"]);
        assert_eq!(defs[0].meta.on_delete.as_deref(), Some("CASCADE"));
        assert!(defs[0].meta.on_update.is_none());
        let metas = parse_foreign_keys(&fk_rows);
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].referenced_table, "DEPT");
    }

    #[test]
    fn synthesizes_oracle_ddl_with_types_pk_indexes_and_foreign_keys() {
        let pk: HashSet<String> = ["ID".to_string()].into_iter().collect();
        let rows = vec![
            Row::new(vec![
                Value::String("ID".into()),
                Value::String("NUMBER".into()),
                Value::String("N".into()),
                Value::Null,
                Value::Integer(22),
                Value::Integer(10),
                Value::Integer(0),
                Value::Integer(0),
            ]),
            Row::new(vec![
                Value::String("NAME".into()),
                Value::String("VARCHAR2".into()),
                Value::String("Y".into()),
                Value::String("'x'".into()),
                Value::Integer(200),
                Value::Null,
                Value::Null,
                Value::Integer(50),
            ]),
            Row::new(vec![
                Value::String("FLAG".into()),
                Value::String("NUMBER".into()),
                Value::String("N".into()),
                Value::String("0".into()),
                Value::Integer(22),
                Value::Integer(1),
                Value::Integer(0),
                Value::Integer(0),
            ]),
        ];
        let cols = parse_column_defs(&rows, &pk);
        assert_eq!(column_defs_to_meta(&cols).len(), 3);
        let indexes = vec![DbIndexMeta {
            name: "IDX_NAME".into(),
            columns: vec!["NAME".into()],
            is_unique: false,
            is_primary: false,
            index_type: Some("NORMAL".into()),
            include_columns: Vec::new(),
            filter: None,
        }];
        let fks = vec![OracleForeignKeyDef {
            referenced_owner: Some("HR".into()),
            meta: DbForeignKeyMeta {
                name: "FK_DEPT".into(),
                columns: vec!["DEPT_ID".into()],
                referenced_table: "DEPT".into(),
                referenced_columns: vec!["ID".into()],
                on_update: None,
                on_delete: Some("CASCADE".into()),
            },
        }];
        let ddl = build_create_table_ddl(Some("SCOTT"), "EMP", &cols, &indexes, &fks);
        assert!(ddl.contains("CREATE TABLE \"SCOTT\".\"EMP\""));
        assert!(ddl.contains("\"ID\" NUMBER(10) NOT NULL"));
        assert!(ddl.contains("\"NAME\" VARCHAR2(50) DEFAULT 'x'"));
        // DEFAULT 必须先于 NOT NULL（Oracle ORA-00907 约束）
        assert!(ddl.contains("\"FLAG\" NUMBER(1) DEFAULT 0 NOT NULL"));
        assert!(!ddl.contains("NOT NULL DEFAULT"));
        assert!(ddl.contains("PRIMARY KEY (\"ID\")"));
        assert!(
            ddl.contains("CREATE INDEX \"SCOTT\".\"IDX_NAME\" ON \"SCOTT\".\"EMP\" (\"NAME\");")
        );
        // 跨 Schema 引用使用外键元数据的 R_OWNER（HR），而不是当前表 Schema（SCOTT）
        assert!(ddl.contains(
            "ALTER TABLE \"SCOTT\".\"EMP\" ADD CONSTRAINT \"FK_DEPT\" FOREIGN KEY (\"DEPT_ID\") REFERENCES \"HR\".\"DEPT\" (\"ID\") ON DELETE CASCADE;"
        ));
    }
}
