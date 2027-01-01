//! PostgreSQL 表结构元数据读取子模块（索引 include / filter 谓词），避免撑大 `postgres.rs`。

use oxihelm_types::DbIndexMeta;

/// 读取指定 schema.table 的索引元数据（主键 / 唯一 / 索引键列 / INCLUDE 覆盖列 / 部分索引 WHERE 谓词）。
pub(crate) async fn fetch_postgres_indexes(
    client: &tokio_postgres::Client,
    schema_name: &str,
    relname: &str,
) -> Vec<DbIndexMeta> {
    // 读取索引元数据（pg_index + pg_class + pg_am）
    let mut indexes: Vec<DbIndexMeta> = Vec::new();
    if let Ok(idx_rows) = client
        .query(
            "SELECT
            ic.relname AS index_name,
            ix.indisunique,
            ix.indisprimary,
            am.amname AS index_type,
            COALESCE(
                array_to_string(
                    ARRAY(
                        SELECT a.attname
                        FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
                        JOIN pg_catalog.pg_attribute a
                          ON a.attrelid = tc.oid AND a.attnum = k.attnum
                        WHERE k.ord <= ix.indnkeyatts
                        ORDER BY k.ord
                    ),
                    ','
                ),
                ''
            ) AS col_list,
            COALESCE(
                array_to_string(
                    ARRAY(
                        SELECT a.attname
                        FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
                        JOIN pg_catalog.pg_attribute a
                          ON a.attrelid = tc.oid AND a.attnum = k.attnum
                        WHERE k.ord > ix.indnkeyatts
                        ORDER BY k.ord
                    ),
                    ','
                ),
                ''
            ) AS include_list,
            pg_catalog.pg_get_expr(ix.indpred, ix.indrelid) AS predicate
         FROM pg_catalog.pg_index ix
         JOIN pg_catalog.pg_class tc ON tc.oid = ix.indrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace
         JOIN pg_catalog.pg_class ic ON ic.oid = ix.indexrelid
         JOIN pg_catalog.pg_am am ON am.oid = ic.relam
         WHERE n.nspname = $1 AND tc.relname = $2
         ORDER BY ix.indisprimary DESC, ic.relname ASC",
            &[&schema_name, &relname],
        )
        .await
    {
        for row in idx_rows {
            let name: String = row.try_get(0).unwrap_or_default();
            let is_unique: bool = row.try_get(1).unwrap_or(false);
            let is_primary: bool = row.try_get(2).unwrap_or(false);
            let idx_type: Option<String> = row
                .try_get::<_, String>(3)
                .ok()
                .map(|s| s.to_uppercase())
                .filter(|s| !s.is_empty());
            let split_csv = |csv: String| -> Vec<String> {
                csv.split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            };
            let cols = split_csv(row.try_get(4).unwrap_or_default());
            let include_columns = split_csv(row.try_get(5).unwrap_or_default());
            let filter: Option<String> = row
                .try_get::<_, Option<String>>(6)
                .ok()
                .flatten()
                .map(|f| f.trim().to_owned())
                .filter(|f| !f.is_empty());
            if !name.is_empty() {
                indexes.push(DbIndexMeta {
                    name,
                    columns: cols,
                    is_unique,
                    is_primary,
                    index_type: idx_type,
                    include_columns,
                    filter,
                });
            }
        }
    }
    indexes
}
