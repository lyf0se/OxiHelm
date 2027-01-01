//! Oracle 转储会话内的表清单与表结构读取（复用只读事务连接执行绑定变量元数据查询）。

use oxihelm_types::{DbTableStructure, OxiError, OxiResult};

use crate::sql_dump_conn::DumpConn;

pub(super) async fn list_oracle_tables(
    conn: &mut DumpConn,
    db_opt: Option<&str>,
) -> OxiResult<Vec<String>> {
    let (sql, params) = crate::oracle_meta::build_list_tables_query(db_opt.unwrap_or(""))?;
    match conn {
        DumpConn::Oracle(oracle) => {
            let res = oracle
                .query(sql, &params)
                .await
                .map_err(|e| OxiError::Execution(format!("读取 Oracle 表列表失败: {e}")))?;
            Ok(crate::oracle_meta::parse_table_nodes(&res.rows)
                .into_iter()
                .filter(|t| t.table_type.eq_ignore_ascii_case("TABLE"))
                .map(|t| t.name)
                .collect())
        }
        _ => Err(OxiError::Execution("Oracle 转储会话类型不匹配".into())),
    }
}

pub(super) async fn oracle_structure(
    conn: &mut oracle_rs::Connection,
    db_opt: Option<&str>,
    table: &str,
) -> OxiResult<DbTableStructure> {
    let plan = crate::oracle_meta::resolve_table_structure(db_opt, table)?;
    let res = conn
        .query(plan.columns_sql, &plan.columns_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 表结构失败: {e}")))?;
    let pk_res = conn
        .query(plan.pk_sql, &plan.pk_params)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 Oracle 主键信息失败: {e}")))?;
    let pk_columns = crate::oracle_meta::parse_pk_names(&pk_res.rows);
    let columns = crate::oracle_meta::parse_columns(&res.rows, &pk_columns);
    Ok(DbTableStructure {
        database: plan.schema.unwrap_or_else(|| "USER".into()),
        table: table.trim().to_string(),
        columns,
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        ddl: None,
    })
}
