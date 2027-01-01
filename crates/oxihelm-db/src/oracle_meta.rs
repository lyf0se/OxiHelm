//! Oracle 元数据查询构造与结果解析（纯函数模块，便于离线单测 SQL 注入拦截 / 视图类型 / 主键识别）。
//!
//! 所有外部输入（Schema / 表名）必须先经 `sanitize_*` 白名单校验，并以绑定变量 `:1/:2`
//! 传入 Oracle，严禁字符串拼接进 SQL。

use std::collections::HashSet;

use oracle_rs::Value;
use oxihelm_types::{DbColumnMeta, DbTableNode, OxiError, OxiResult};

/// 表 / 视图联合查询：显式携带 `TABLE_TYPE` 列，避免把视图误标为 `TABLE`。
///
/// 注意：oracle-rs 0.1.7 按 `:N` 出现次数登记绑定位，两条 UNION ALL 分支必须使用不同的
/// `:1` / `:2` 并传入两个参数，否则运行期绑定位与参数数量不匹配。
pub const LIST_TABLES_SQL: &str =
    "SELECT TABLE_NAME, 'TABLE' AS TABLE_TYPE FROM ALL_TABLES WHERE OWNER = :1 \
UNION ALL SELECT VIEW_NAME AS TABLE_NAME, 'VIEW' AS TABLE_TYPE FROM ALL_VIEWS WHERE OWNER = :2 \
ORDER BY TABLE_NAME";

/// 例程 / 触发器 / 序列对象列表查询（绑定变量 `:1` 为 OWNER）。
pub const LIST_OBJECTS_SQL: &str = "SELECT OBJECT_NAME, OBJECT_TYPE FROM ALL_OBJECTS WHERE OWNER = :1 \
AND OBJECT_TYPE IN ('FUNCTION', 'PROCEDURE', 'TRIGGER', 'SEQUENCE') ORDER BY OBJECT_TYPE, OBJECT_NAME";

const COLUMNS_SQL_WITH_SCHEMA: &str = "SELECT COLUMN_NAME, DATA_TYPE, NULLABLE, DATA_DEFAULT \
FROM ALL_TAB_COLUMNS WHERE OWNER = :1 AND TABLE_NAME = :2 ORDER BY COLUMN_ID";

const COLUMNS_SQL_CURRENT_USER: &str =
    "SELECT COLUMN_NAME, DATA_TYPE, NULLABLE, DATA_DEFAULT FROM USER_TAB_COLUMNS WHERE TABLE_NAME = :1 ORDER BY COLUMN_ID";

const PK_SQL_WITH_SCHEMA: &str = "SELECT cols.COLUMN_NAME FROM ALL_CONSTRAINTS cons \
JOIN ALL_CONS_COLUMNS cols ON cons.OWNER = cols.OWNER AND cons.CONSTRAINT_NAME = cols.CONSTRAINT_NAME \
AND cons.TABLE_NAME = cols.TABLE_NAME WHERE cons.CONSTRAINT_TYPE = 'P' AND cons.OWNER = :1 AND cons.TABLE_NAME = :2";

const PK_SQL_CURRENT_USER: &str = "SELECT cols.COLUMN_NAME FROM USER_CONSTRAINTS cons \
JOIN USER_CONS_COLUMNS cols ON cons.CONSTRAINT_NAME = cols.CONSTRAINT_NAME AND cons.TABLE_NAME = cols.TABLE_NAME \
WHERE cons.CONSTRAINT_TYPE = 'P' AND cons.TABLE_NAME = :1";

/// 校验并规范化 Oracle Schema 标识符（仅允许字母、数字、`_`、`$`、`#`）。
pub fn sanitize_owner(raw: &str) -> OxiResult<String> {
    sanitize_identifier(raw, "非法的 Oracle Schema 标识符")
}

/// 校验并规范化 Oracle 表/视图标识符（仅允许字母、数字、`_`、`$`、`#`）。
pub fn sanitize_table(raw: &str) -> OxiResult<String> {
    sanitize_identifier(raw, "非法的 Oracle 表名标识符")
}

fn sanitize_identifier(raw: &str, err_msg: &str) -> OxiResult<String> {
    let up = raw.trim().to_ascii_uppercase();
    if up.is_empty()
        || !up
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '#'))
    {
        return Err(OxiError::Validation(err_msg.to_string()));
    }
    Ok(up)
}

/// 构造按 OWNER 查询表与视图的 SQL 与绑定参数（两个绑定位分别对应两条 UNION ALL 分支）。
pub fn build_list_tables_query(owner_raw: &str) -> OxiResult<(&'static str, Vec<Value>)> {
    let owner = sanitize_owner(owner_raw)?;
    Ok((
        LIST_TABLES_SQL,
        vec![Value::String(owner.clone()), Value::String(owner)],
    ))
}

/// 构造按 OWNER 查询例程/触发器/序列的 SQL 与绑定参数。
pub fn build_list_objects_query(owner_raw: &str) -> OxiResult<(&'static str, Vec<Value>)> {
    let owner = sanitize_owner(owner_raw)?;
    Ok((LIST_OBJECTS_SQL, vec![Value::String(owner)]))
}

/// 表结构查询计划（列目录 + 主键列，全部使用绑定变量）。
#[derive(Debug, Clone)]
pub struct TableStructurePlan {
    pub schema: Option<String>,
    pub table: String,
    pub columns_sql: &'static str,
    pub columns_params: Vec<Value>,
    pub pk_sql: &'static str,
    pub pk_params: Vec<Value>,
}

/// 解析并校验 `fetch_table_structure` 的入参，产出参数化查询计划。
///
/// - `schema.table` 形式：Schema 与表名都必须通过白名单校验；
/// - 仅表名形式：`database` 非空时作为 Schema 校验并绑定，否则走当前用户 `USER_*` 视图。
pub fn resolve_table_structure(
    database: Option<&str>,
    table: &str,
) -> OxiResult<TableStructurePlan> {
    let raw_table = table.trim();
    if raw_table.is_empty() {
        return Err(OxiError::Validation("Oracle 表名不能为空".into()));
    }
    let (schema, table_name) = match raw_table.split_once('.') {
        Some((raw_schema, raw_name)) => {
            let schema = sanitize_owner(raw_schema)?;
            // 已指定 database（OWNER 作用域）时，表名限定符不得越权指向其他 Schema
            if let Some(db_owner) = database.map(str::trim).filter(|s| !s.is_empty()) {
                let expected = sanitize_owner(db_owner)?;
                if !schema.eq_ignore_ascii_case(&expected) {
                    return Err(OxiError::Validation(format!(
                        "表所属 Schema `{schema}` 与指定 database `{expected}` 不一致，拒绝跨 Schema 读取"
                    )));
                }
            }
            let name = sanitize_table(raw_name)?;
            (Some(schema), name)
        }
        None => {
            let name = sanitize_table(raw_table)?;
            let schema = database
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(sanitize_owner)
                .transpose()?;
            (schema, name)
        }
    };

    let (columns_sql, columns_params, pk_sql, pk_params) = match &schema {
        Some(owner) => (
            COLUMNS_SQL_WITH_SCHEMA,
            vec![
                Value::String(owner.clone()),
                Value::String(table_name.clone()),
            ],
            PK_SQL_WITH_SCHEMA,
            vec![
                Value::String(owner.clone()),
                Value::String(table_name.clone()),
            ],
        ),
        None => (
            COLUMNS_SQL_CURRENT_USER,
            vec![Value::String(table_name.clone())],
            PK_SQL_CURRENT_USER,
            vec![Value::String(table_name.clone())],
        ),
    };

    Ok(TableStructurePlan {
        schema,
        table: table_name,
        columns_sql,
        columns_params,
        pk_sql,
        pk_params,
    })
}

/// 由 (名称, 类型) 片段构造表/视图节点，保留 `VIEW` 类型标识。
pub fn table_node_from_parts(name: &str, kind: &str) -> Option<DbTableNode> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let kind_up = kind.trim().to_ascii_uppercase();
    let table_type = if kind_up == "VIEW" { "VIEW" } else { "TABLE" };
    Some(DbTableNode {
        name: name.to_string(),
        table_type: table_type.to_string(),
        row_estimate: None,
        comment: None,
    })
}

/// 解析表/视图联合查询结果（列 0 = 名称，列 1 = `TABLE`/`VIEW`）。
pub fn parse_table_nodes(rows: &[oracle_rs::Row]) -> Vec<DbTableNode> {
    let mut out: Vec<DbTableNode> = rows
        .iter()
        .filter_map(|row| {
            let name = row.get(0).and_then(|v| v.as_str()).unwrap_or("");
            let kind = row.get(1).and_then(|v| v.as_str()).unwrap_or("TABLE");
            table_node_from_parts(name, kind)
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// 解析主键列名列表结果集（列 0 = COLUMN_NAME）。
pub fn parse_pk_names(rows: &[oracle_rs::Row]) -> HashSet<String> {
    rows.iter()
        .filter_map(|row| {
            row.get(0)
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_uppercase())
                .filter(|s| !s.is_empty())
        })
        .collect()
}

/// 由主键列名片段构造集合。
pub fn pk_set_from_names(names: impl IntoIterator<Item = impl AsRef<str>>) -> HashSet<String> {
    names
        .into_iter()
        .map(|s| s.as_ref().trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .collect()
}

/// 由列元数据片段构造 `DbColumnMeta` 并标记主键。
pub fn column_meta_from_parts(
    name: &str,
    data_type: &str,
    nullable: Option<&str>,
    default_value: Option<&str>,
    is_primary_key: bool,
) -> DbColumnMeta {
    let data_type = if data_type.trim().is_empty() {
        "VARCHAR2".to_string()
    } else {
        data_type.to_string()
    };
    DbColumnMeta {
        name: name.to_string(),
        data_type,
        nullable: nullable.map(|s| s.trim() == "Y").unwrap_or(true),
        is_primary_key,
        default_value: default_value
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        extra: None,
        comment: None,
    }
}

/// 解析列目录结果集（列 0 名称 / 1 类型 / 2 NULLABLE / 3 DATA_DEFAULT），并按主键集合标记。
pub fn parse_columns(rows: &[oracle_rs::Row], pk_columns: &HashSet<String>) -> Vec<DbColumnMeta> {
    rows.iter()
        .filter_map(|row| {
            let name = row.get(0)?.as_str()?.to_string();
            let data_type = row.get(1).and_then(|v| v.as_str()).unwrap_or("VARCHAR2");
            let nullable = row.get(2).and_then(|v| v.as_str());
            let default_value = row.get(3).and_then(|v| v.as_str());
            let is_pk = pk_columns.contains(&name.trim().to_ascii_uppercase());
            Some(column_meta_from_parts(
                &name,
                data_type,
                nullable,
                default_value,
                is_pk,
            ))
        })
        .collect()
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
    fn test_identifier_injection_is_rejected() {
        // 表名含引号/分号/注释等注入载荷必须被拦截
        for bad in [
            "users'; DROP TABLE users--",
            "users;",
            "users'",
            "scott.users'; DELETE FROM emp--",
            "scott'; DROP TABLE x--.users",
            "a.b.c",
            " ",
        ] {
            assert!(
                resolve_table_structure(None, bad).is_err(),
                "恶意表名应被拦截: {bad}"
            );
        }
        // database（缺省分支的 Schema）同样必须校验
        assert!(resolve_table_structure(Some("scott'; DROP TABLE x--"), "users").is_err());
        assert!(resolve_table_structure(Some("scott;"), "users").is_err());
        assert!(build_list_tables_query("scott' OR '1'='1").is_err());
        assert!(build_list_objects_query("scott;").is_err());
    }

    #[test]
    fn test_structure_plan_uses_bind_variables_and_validates_both_parts() {
        let plan = resolve_table_structure(Some("scott"), "emp").unwrap();
        assert_eq!(plan.schema.as_deref(), Some("SCOTT"));
        assert_eq!(plan.table, "EMP");
        assert!(plan.columns_sql.contains("OWNER = :1"));
        assert!(plan.columns_sql.contains("TABLE_NAME = :2"));
        assert!(!plan.columns_sql.contains("SCOTT"));
        assert_eq!(strings(&plan.columns_params), vec!["SCOTT", "EMP"]);
        assert!(plan.pk_sql.contains("ALL_CONSTRAINTS"));
        assert!(plan.pk_sql.contains("cons.CONSTRAINT_TYPE = 'P'"));
        assert_eq!(strings(&plan.pk_params), strings(&plan.columns_params));

        // database 限定 OWNER 时，表名限定符不得越权指向其他 Schema
        assert!(resolve_table_structure(Some("scott"), "scott.emp").is_ok());
        let mismatch = resolve_table_structure(Some("scott"), "denied.users").unwrap_err();
        assert!(
            mismatch.to_string().contains("不一致"),
            "应拒绝跨 Schema 覆盖: {mismatch}"
        );
        let dotted = resolve_table_structure(None, "scott.emp").unwrap();
        assert_eq!(dotted.schema.as_deref(), Some("SCOTT"));
        assert_eq!(dotted.table, "EMP");
        assert_eq!(strings(&dotted.pk_params), vec!["SCOTT", "EMP"]);

        let current_user = resolve_table_structure(None, "emp").unwrap();
        assert!(current_user.schema.is_none());
        assert!(current_user.columns_sql.contains("USER_TAB_COLUMNS"));
        assert!(current_user.pk_sql.contains("USER_CONSTRAINTS"));
        assert_eq!(strings(&current_user.pk_params), vec!["EMP"]);
    }

    #[test]
    fn test_table_query_distinguishes_views_from_tables() {
        assert!(LIST_TABLES_SQL.contains("'TABLE' AS TABLE_TYPE"));
        assert!(LIST_TABLES_SQL.contains("'VIEW' AS TABLE_TYPE"));
        assert!(LIST_TABLES_SQL.contains("ALL_VIEWS"));
        assert_eq!(
            table_node_from_parts("ORDERS", "TABLE").unwrap().table_type,
            "TABLE"
        );
        let view = table_node_from_parts("V_ORDERS", "VIEW").unwrap();
        assert_eq!(view.table_type, "VIEW");
        assert!(table_node_from_parts("  ", "VIEW").is_none());
    }

    #[test]
    fn test_primary_key_detection_marks_pk_columns() {
        let pk = pk_set_from_names(["ID", "tenant_id"]);
        assert!(pk.contains("ID"));
        assert!(pk.contains("TENANT_ID"));
        let id_col = column_meta_from_parts("ID", "NUMBER", Some("N"), None, pk.contains("ID"));
        assert!(id_col.is_primary_key);
        assert!(!id_col.nullable);
        let name_col = column_meta_from_parts(
            "NAME",
            "VARCHAR2",
            Some("Y"),
            Some("'x'"),
            pk.contains("NAME"),
        );
        assert!(!name_col.is_primary_key);
        assert!(name_col.nullable);
        assert_eq!(name_col.default_value.as_deref(), Some("'x'"));
        let fallback = column_meta_from_parts("C", "", None, None, false);
        assert_eq!(fallback.data_type, "VARCHAR2");
        let (_, params) = build_list_tables_query("scott").unwrap();
        assert_eq!(strings(&params), vec!["SCOTT", "SCOTT"]);
    }

    #[test]
    fn test_bind_placeholder_count_matches_params_for_all_queries() {
        fn bind_marker_count(sql: &str) -> usize {
            let chars: Vec<char> = sql.chars().collect();
            let mut count = 0usize;
            let mut i = 0usize;
            while i < chars.len() {
                if chars[i] == ':' && chars.get(i + 1).is_some_and(|c| c.is_ascii_digit()) {
                    count += 1;
                    i += 2;
                    while i < chars.len() && chars[i].is_ascii_digit() {
                        i += 1;
                    }
                    continue;
                }
                i += 1;
            }
            count
        }

        // oracle-rs 0.1.7 按 :N 出现次数登记绑定位，UNION ALL 两条分支必须各占一个参数
        let (tables_sql, tables_params) = build_list_tables_query("scott").unwrap();
        assert_eq!(bind_marker_count(tables_sql), 2);
        assert_eq!(tables_params.len(), bind_marker_count(tables_sql));
        assert_eq!(strings(&tables_params), vec!["SCOTT", "SCOTT"]);

        let (objects_sql, objects_params) = build_list_objects_query("scott").unwrap();
        assert_eq!(objects_params.len(), bind_marker_count(objects_sql));

        for (db, table) in [(Some("scott"), "emp"), (None, "emp"), (None, "scott.emp")] {
            let plan = resolve_table_structure(db, table).unwrap();
            assert_eq!(
                plan.columns_params.len(),
                bind_marker_count(plan.columns_sql),
                "列表查询绑定位数量不匹配: {db:?}/{table}"
            );
            assert_eq!(
                plan.pk_params.len(),
                bind_marker_count(plan.pk_sql),
                "主键查询绑定位数量不匹配: {db:?}/{table}"
            );
        }
    }
}
