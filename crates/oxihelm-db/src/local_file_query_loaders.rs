//! 本地数据文件各格式装载器（SQLite / Parquet / CSV & TSV / JSON & NDJSON / XLSX）。
//!
//! 从 `local_file_query.rs` 拆分的子模块，将数据载入内存临时表并创建 `data` 别名视图。

use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use oxihelm_types::{ConnectionKind, LocalDataFileColumn, OxiError, OxiResult};
use parquet::file::reader::{FileReader, SerializedFileReader};
use rusqlite::types::Value as SqliteValue;
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde_json::{Map as JsonMap, Value as JsonValue};

use crate::data_io_ext::encoding::decode_head_sample;
use crate::data_io_ext::local_files::{
    deduplicate_column_names, detect_csv_delimiter, infer_json_column_sql_type,
    infer_json_values_column_sql_type, infer_text_column_sql_type, json_cell_to_sqlite,
    parse_text_cell_for_type, JsonObjectStream, StreamCsvReader, JSON_SAMPLE_ROWS,
};

use super::{sanitize_table_name, MAX_IN_MEMORY_ROWS};

// ===========================================================================
// 四、各格式装载器：SQLite / Parquet / CSV & TSV / JSON & NDJSON
// ===========================================================================

pub(super) type LoadedTableTuple = (
    Connection,
    String,
    Vec<String>,
    Vec<LocalDataFileColumn>,
    u64,
    bool,
);

pub(super) fn open_readonly_sqlite(path: &Path) -> OxiResult<LoadedTableTuple> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| OxiError::Execution(format!("只读打开本地 SQLite 文件失败: {e}")))?;

    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master \
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' \
             ORDER BY type ASC, name ASC",
        )
        .map_err(|e| OxiError::Execution(format!("读取 SQLite 表清单失败: {e}")))?;

    let tables: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| OxiError::Execution(format!("遍历 SQLite 表清单失败: {e}")))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);

    let first_table = tables.first().cloned().unwrap_or_default();
    let mut columns = Vec::new();
    let mut row_count = 0u64;

    if !first_table.is_empty() {
        let pragma_sql = format!(
            "PRAGMA table_info({});",
            crate::dialect::quote_ident(ConnectionKind::Sqlite, &first_table)
        );
        if let Ok(mut p_stmt) = conn.prepare(&pragma_sql) {
            if let Ok(iter) = p_stmt.query_map([], |r| {
                Ok(LocalDataFileColumn {
                    name: r.get::<_, String>(1)?,
                    sql_type: r.get::<_, String>(2).unwrap_or_else(|_| "TEXT".to_string()),
                })
            }) {
                columns = iter.filter_map(Result::ok).collect();
            }
        }
        let cnt_sql = format!(
            "SELECT COUNT(*) FROM {};",
            crate::dialect::quote_ident(ConnectionKind::Sqlite, &first_table)
        );
        row_count = conn
            .query_row(&cnt_sql, [], |r| r.get::<_, i64>(0))
            .unwrap_or(0)
            .max(0) as u64;
    }

    Ok((conn, first_table, tables, columns, row_count, false))
}

pub(super) fn load_parquet_into_memory(
    path: &Path,
    file_name: &str,
) -> OxiResult<LoadedTableTuple> {
    let file =
        File::open(path).map_err(|e| OxiError::Execution(format!("打开 Parquet 文件失败: {e}")))?;
    let reader = SerializedFileReader::new(file)
        .map_err(|e| OxiError::Execution(format!("解析 Parquet 元数据失败: {e}")))?;

    let schema = reader.metadata().file_metadata().schema_descr();
    let root_fields = schema.root_schema().get_fields();
    let raw_col_names: Vec<String> = root_fields.iter().map(|f| f.name().to_string()).collect();
    let col_names = deduplicate_column_names(raw_col_names);

    let columns: Vec<LocalDataFileColumn> = root_fields
        .iter()
        .zip(col_names.iter())
        .map(|(f, name)| LocalDataFileColumn {
            name: name.clone(),
            sql_type: crate::data_io_ext::parquet_fmt::parquet_column_sqlite_type(f).to_string(),
        })
        .collect();

    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;

    let row_iter = reader
        .get_row_iter(None)
        .map_err(|e| OxiError::Execution(format!("读取 Parquet 行流失败: {e}")))?;

    let insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;

    let mut row_count = 0u64;
    let mut truncated = false;
    {
        let mut stmt = tx
            .prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?;

        for row_res in row_iter {
            if row_count as usize >= MAX_IN_MEMORY_ROWS {
                truncated = true;
                break;
            }
            let row =
                row_res.map_err(|e| OxiError::Execution(format!("解码 Parquet 行失败: {e}")))?;
            let mut vals = Vec::with_capacity(columns.len());
            for (_, field) in row.get_column_iter().take(columns.len()) {
                vals.push(crate::data_io_ext::parquet_fmt::parquet_field_to_sqlite(
                    field,
                ));
            }
            while vals.len() < columns.len() {
                vals.push(SqliteValue::Null);
            }
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 Parquet 临时行失败: {e}")))?;
            row_count += 1;
        }
    }
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;

    let available = create_data_alias_view(&conn, &table_name);
    Ok((conn, table_name, available, columns, row_count, truncated))
}

pub(super) fn load_delimited_into_memory(
    path: &Path,
    file_name: &str,
    forced_delim: Option<char>,
) -> OxiResult<LoadedTableTuple> {
    // 仅读取文件头 64KB 样本（按探测编码解码）识别分隔符，随后全程流式逐记录读取
    let delim = match forced_delim {
        Some(d) => d,
        None => {
            let mut head = vec![0u8; 64 * 1024];
            let mut file = File::open(path)
                .map_err(|e| OxiError::Execution(format!("打开 CSV/TSV 文件失败: {e}")))?;
            let n = file
                .read(&mut head)
                .map_err(|e| OxiError::Execution(format!("读取 CSV/TSV 文件失败: {e}")))?;
            head.truncate(n);
            detect_csv_delimiter(&decode_head_sample(&head))
        }
    };

    let mut reader = StreamCsvReader::open(path, delim)?;
    let Some(header_row) = reader.next_row()? else {
        return Err(OxiError::Validation("CSV/TSV 文件内容为空".to_string()));
    };
    let col_names = deduplicate_column_names(header_row);

    // 采样前 200 行推断列类型；采样结束后建表并继续流式写入剩余记录
    let mut sample_rows: Vec<Vec<String>> = Vec::new();
    while sample_rows.len() < 200 {
        match reader.next_row()? {
            Some(row) => sample_rows.push(row),
            None => break,
        }
    }
    let columns: Vec<LocalDataFileColumn> = col_names
        .iter()
        .enumerate()
        .map(|(col_idx, name)| LocalDataFileColumn {
            name: name.clone(),
            sql_type: infer_text_column_sql_type(&sample_rows, col_idx).to_string(),
        })
        .collect();

    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;

    let insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;
    let mut row_count = 0u64;
    let mut truncated = false;
    {
        let mut stmt = tx
            .prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?;
        let mut write_row = |row: &[String]| -> OxiResult<()> {
            let mut vals = Vec::with_capacity(columns.len());
            for (i, col) in columns.iter().enumerate() {
                let raw = row.get(i).map(String::as_str).unwrap_or("");
                vals.push(parse_text_cell_for_type(raw, &col.sql_type));
            }
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 CSV 临时行失败: {e}")))?;
            Ok(())
        };
        for row in &sample_rows {
            write_row(row)?;
            row_count += 1;
        }
        while let Some(row) = reader.next_row()? {
            if row_count as usize >= MAX_IN_MEMORY_ROWS {
                truncated = true;
                break;
            }
            write_row(&row)?;
            row_count += 1;
        }
    }
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;

    let available = create_data_alias_view(&conn, &table_name);
    Ok((conn, table_name, available, columns, row_count, truncated))
}

/// 把单个 JSON 对象写入内存表；若出现采样窗口未覆盖的新字段则动态加列（TEXT），确保数据不丢。
fn insert_json_row<'conn>(
    tx: &'conn rusqlite::Transaction<'_>,
    stmt: &mut Option<rusqlite::Statement<'conn>>,
    insert_sql: &mut String,
    raw_keys: &mut Vec<String>,
    columns: &mut Vec<LocalDataFileColumn>,
    table_name: &str,
    obj: &JsonMap<String, JsonValue>,
) -> OxiResult<()> {
    let mut schema_changed = false;
    for key in obj.keys() {
        if raw_keys.iter().any(|k| k == key) {
            continue;
        }
        let mut merged_keys = raw_keys.clone();
        merged_keys.push(key.clone());
        let col_name = deduplicate_column_names(merged_keys)
            .last()
            .cloned()
            .unwrap_or_else(|| key.clone());
        let ddl = format!(
            "ALTER TABLE {} ADD COLUMN {} TEXT;",
            crate::dialect::quote_ident(ConnectionKind::Sqlite, table_name),
            crate::dialect::quote_ident(ConnectionKind::Sqlite, &col_name)
        );
        tx.execute(&ddl, []).map_err(|e| {
            OxiError::Execution(format!("为 JSON 新字段 `{key}` 动态加列失败: {e}"))
        })?;
        raw_keys.push(key.clone());
        columns.push(LocalDataFileColumn {
            name: col_name,
            sql_type: "TEXT".to_string(),
        });
        schema_changed = true;
    }
    if schema_changed {
        *stmt = None;
        *insert_sql = build_insert_placeholder_sql(table_name, columns);
        *stmt = Some(
            tx.prepare(insert_sql)
                .map_err(|e| OxiError::Execution(format!("重建 JSON 写入语句失败: {e}")))?,
        );
    }
    let mut vals = Vec::with_capacity(raw_keys.len());
    for key in raw_keys.iter() {
        vals.push(json_cell_to_sqlite(obj.get(key)));
    }
    let prepared = stmt
        .as_mut()
        .ok_or_else(|| OxiError::Execution("JSON 写入语句未准备".to_string()))?;
    prepared
        .execute(params_from_iter(vals.iter()))
        .map_err(|e| OxiError::Execution(format!("写入 JSON 临时行失败: {e}")))?;
    Ok(())
}

pub(super) fn load_json_into_memory(
    path: &Path,
    file_name: &str,
    ndjson: bool,
) -> OxiResult<LoadedTableTuple> {
    // 流式读取对象：先读 JSON_SAMPLE_ROWS 条采样收集字段与推断类型，超出窗口的新字段动态加列
    let mut stream = JsonObjectStream::open(path, !ndjson)?;
    let mut sample: Vec<JsonMap<String, JsonValue>> = Vec::new();
    while sample.len() < JSON_SAMPLE_ROWS {
        match stream.next_object()? {
            Some(obj) => sample.push(obj),
            None => break,
        }
    }
    if sample.is_empty() {
        return Err(OxiError::Validation(
            "JSON 文件中未包含任何数据记录".to_string(),
        ));
    }

    // 收集采样窗口内出现过的字段名（保持稳定字典序，id/_id 置顶）
    let mut keys_set = BTreeSet::new();
    for obj in &sample {
        for k in obj.keys() {
            keys_set.insert(k.clone());
        }
    }
    let mut raw_keys: Vec<String> = keys_set.into_iter().collect();
    for priority in ["_id", "id"] {
        if let Some(pos) = raw_keys.iter().position(|k| k == priority) {
            let key = raw_keys.remove(pos);
            raw_keys.insert(0, key);
        }
    }
    let col_names = deduplicate_column_names(raw_keys.clone());
    let mut columns: Vec<LocalDataFileColumn> = raw_keys
        .iter()
        .zip(col_names.iter())
        .map(|(orig_key, col_name)| LocalDataFileColumn {
            name: col_name.clone(),
            sql_type: infer_json_column_sql_type(&sample, orig_key).to_string(),
        })
        .collect();

    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;

    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;
    let mut insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let mut stmt: Option<rusqlite::Statement<'_>> = Some(
        tx.prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?,
    );
    let mut row_count = 0u64;
    let mut truncated = false;
    for obj in &sample {
        insert_json_row(
            &tx,
            &mut stmt,
            &mut insert_sql,
            &mut raw_keys,
            &mut columns,
            &table_name,
            obj,
        )?;
        row_count += 1;
    }
    while let Some(obj) = stream.next_object()? {
        if row_count as usize >= MAX_IN_MEMORY_ROWS {
            truncated = true;
            break;
        }
        insert_json_row(
            &tx,
            &mut stmt,
            &mut insert_sql,
            &mut raw_keys,
            &mut columns,
            &table_name,
            &obj,
        )?;
        row_count += 1;
    }
    drop(stmt);
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;

    let available = create_data_alias_view(&conn, &table_name);
    Ok((conn, table_name, available, columns, row_count, truncated))
}

/// 装载本地 xlsx/xls/ods 文件（读取首个工作表，首行作为表头）。
pub(super) fn load_xlsx_into_memory(path: &Path, file_name: &str) -> OxiResult<LoadedTableTuple> {
    let (headers, mut rows, _estimated) =
        crate::excel_io::read_sheet_rows(path, None, true, Some(MAX_IN_MEMORY_ROWS + 1))?;
    let truncated = rows.len() > MAX_IN_MEMORY_ROWS;
    if truncated {
        rows.truncate(MAX_IN_MEMORY_ROWS);
    }
    let col_names = deduplicate_column_names(headers);
    if col_names.is_empty() {
        return Err(OxiError::Validation(
            "Excel 工作表未包含任何可装载的列".to_string(),
        ));
    }
    let columns: Vec<LocalDataFileColumn> = col_names
        .iter()
        .enumerate()
        .map(|(idx, name)| LocalDataFileColumn {
            name: name.clone(),
            sql_type: infer_json_values_column_sql_type(&rows, idx).to_string(),
        })
        .collect();
    let table_name = sanitize_table_name(file_name);
    let mut conn = Connection::open_in_memory()
        .map_err(|e| OxiError::Execution(format!("初始化内存查询引擎失败: {e}")))?;
    create_memory_table(&conn, &table_name, &columns)?;
    let insert_sql = build_insert_placeholder_sql(&table_name, &columns);
    let tx = conn
        .transaction()
        .map_err(|e| OxiError::Execution(format!("开启内存装载事务失败: {e}")))?;
    {
        let mut stmt = tx
            .prepare(&insert_sql)
            .map_err(|e| OxiError::Execution(format!("预编译内存写入语句失败: {e}")))?;
        for row in &rows {
            let vals: Vec<SqliteValue> = (0..columns.len())
                .map(|i| json_cell_to_sqlite(row.get(i)))
                .collect();
            stmt.execute(params_from_iter(vals.iter()))
                .map_err(|e| OxiError::Execution(format!("写入 Excel 临时行失败: {e}")))?;
        }
    }
    tx.commit()
        .map_err(|e| OxiError::Execution(format!("提交内存装载事务失败: {e}")))?;
    let available = create_data_alias_view(&conn, &table_name);
    Ok((
        conn,
        table_name,
        available,
        columns,
        rows.len() as u64,
        truncated,
    ))
}

fn create_memory_table(
    conn: &Connection,
    table_name: &str,
    columns: &[LocalDataFileColumn],
) -> OxiResult<()> {
    if columns.is_empty() {
        return Err(OxiError::Validation("未检测到任何可装载的列".to_string()));
    }
    let defs: Vec<String> = columns
        .iter()
        .map(|c| {
            format!(
                "{} {}",
                crate::dialect::quote_ident(ConnectionKind::Sqlite, &c.name),
                c.sql_type
            )
        })
        .collect();
    let ddl = format!(
        "CREATE TABLE {} ({});",
        crate::dialect::quote_ident(ConnectionKind::Sqlite, table_name),
        defs.join(", ")
    );
    conn.execute(&ddl, [])
        .map_err(|e| OxiError::Execution(format!("创建内存临时表失败: {e}")))?;
    Ok(())
}

fn create_data_alias_view(conn: &Connection, table_name: &str) -> Vec<String> {
    let mut list = vec![table_name.to_string()];
    if !table_name.eq_ignore_ascii_case("data") {
        let view_sql = format!(
            "CREATE VIEW \"data\" AS SELECT * FROM {};",
            crate::dialect::quote_ident(ConnectionKind::Sqlite, table_name)
        );
        if conn.execute(&view_sql, []).is_ok() {
            list.push("data".to_string());
        }
    }
    list
}

fn build_insert_placeholder_sql(table_name: &str, columns: &[LocalDataFileColumn]) -> String {
    let cols: Vec<String> = columns
        .iter()
        .map(|c| crate::dialect::quote_ident(ConnectionKind::Sqlite, &c.name))
        .collect();
    let placeholders = vec!["?"; columns.len()].join(", ");
    format!(
        "INSERT INTO {} ({}) VALUES ({})",
        crate::dialect::quote_ident(ConnectionKind::Sqlite, table_name),
        cols.join(", "),
        placeholders
    )
}
