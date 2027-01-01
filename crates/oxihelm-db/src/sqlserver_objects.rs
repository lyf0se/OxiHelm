//! SQL Server 例程 / 触发器 / 序列对象元数据读取（`list_database_objects` 子模块）。
//!
//! 通过 `sys.objects` + `sys.sql_modules`（`OBJECT_DEFINITION`）读取非系统对象：
//! 函数（FN/IF/TF）、存储过程（P/PC）、触发器（TR/TA，附带所属表）与序列（SE）；
//! SQL Server 无 EVENT 对象类型。读取失败时返回错误（不静默吞掉整库对象）。

use oxihelm_types::{ConnectionSummary, DbDatabaseNode, DbObjectNode, OxiError, OxiResult};

const SQLSERVER_OBJECTS_SQL: &str = "SELECT s.name AS schema_name, o.name, o.type, \
     CAST(OBJECT_DEFINITION(o.object_id) AS NVARCHAR(4000)) AS definition, \
     pt.name AS parent_table, pt_s.name AS parent_schema \
     FROM sys.objects o \
     JOIN sys.schemas s ON s.schema_id = o.schema_id \
     LEFT JOIN sys.objects pt ON pt.object_id = o.parent_object_id \
     LEFT JOIN sys.schemas pt_s ON pt_s.schema_id = pt.schema_id \
     WHERE o.is_ms_shipped = 0 AND o.type IN ('FN','IF','TF','P','PC','TR','TA','SE') \
     ORDER BY o.type, s.name, o.name";

fn map_object_type(raw_type: &str) -> Option<&'static str> {
    match raw_type.trim().to_uppercase().as_str() {
        "FN" | "IF" | "TF" => Some("FUNCTION"),
        "P" | "PC" => Some("PROCEDURE"),
        "TR" | "TA" => Some("TRIGGER"),
        "SE" => Some("SEQUENCE"),
        _ => None,
    }
}

fn display_name(schema: &str, name: &str) -> String {
    if schema.eq_ignore_ascii_case("dbo") {
        name.to_string()
    } else {
        format!("{schema}.{name}")
    }
}

/// 读取指定 SQL Server 数据库的表/视图与例程/触发器/序列对象元数据。
pub(crate) async fn list_database_objects(
    conn_info: &ConnectionSummary,
    password: Option<&str>,
    database: &str,
) -> OxiResult<DbDatabaseNode> {
    let tables = crate::sqlserver::list_database_tables(conn_info, password, database).await?;
    let mut client =
        crate::managed_pools::sqlserver_metadata_client(conn_info, password, Some(database))
            .await?;
    let rows = client
        .simple_query(SQLSERVER_OBJECTS_SQL)
        .await
        .map_err(|e| OxiError::Execution(format!("读取 SQL Server 对象元数据失败: {e}")))?
        .into_first_result()
        .await
        .map_err(|e| OxiError::Execution(format!("解析 SQL Server 对象元数据失败: {e}")))?;

    let mut objects = Vec::with_capacity(rows.len());
    for row in rows {
        let schema = row.get::<&str, _>(0).unwrap_or("dbo");
        let name = row.get::<&str, _>(1).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let Some(object_type) = row.get::<&str, _>(2).and_then(map_object_type) else {
            continue;
        };
        let definition = row
            .get::<&str, _>(3)
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string);
        let parent_table = row
            .get::<&str, _>(4)
            .filter(|value| !value.is_empty())
            .map(|parent| {
                let parent_schema = row.get::<&str, _>(5).unwrap_or("dbo");
                display_name(parent_schema, parent)
            });
        objects.push(DbObjectNode {
            name: display_name(schema, name),
            object_type: object_type.to_string(),
            definition,
            comment: None,
            parent_table,
        });
    }
    Ok(DbDatabaseNode {
        name: database.trim().into(),
        tables,
        objects,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_sqlserver_type_codes_and_display_names() {
        assert_eq!(map_object_type("fn"), Some("FUNCTION"));
        assert_eq!(map_object_type("TF"), Some("FUNCTION"));
        assert_eq!(map_object_type("P"), Some("PROCEDURE"));
        assert_eq!(map_object_type("PC"), Some("PROCEDURE"));
        assert_eq!(map_object_type("TR"), Some("TRIGGER"));
        assert_eq!(map_object_type("TA"), Some("TRIGGER"));
        assert_eq!(map_object_type("SE"), Some("SEQUENCE"));
        assert_eq!(map_object_type("EV"), None, "SQL Server 无 EVENT 对象");
        assert_eq!(display_name("dbo", "fn_discount"), "fn_discount");
        assert_eq!(display_name("sales", "fn_discount"), "sales.fn_discount");
        assert!(SQLSERVER_OBJECTS_SQL.contains("OBJECT_DEFINITION"));
        assert!(SQLSERVER_OBJECTS_SQL.contains("parent_object_id"));
    }
}
