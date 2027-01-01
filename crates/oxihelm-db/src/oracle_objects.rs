//! Oracle 对象（函数/过程/触发器/序列）定义与触发器所属表元数据（只读、绑定变量、可离线单测）。
//!
//! `ALL_SOURCE` 读取 PL/SQL 源码拼接对象定义；`ALL_TRIGGERS` 读取触发器 `TABLE_NAME`；
//! `ALL_SEQUENCES` 合成 `CREATE SEQUENCE` 定义。所有查询均以 `:1` 绑定 OWNER。

use std::collections::HashMap;

use oracle_rs::{Row, Value};
use oxihelm_types::{DbObjectNode, OxiError, OxiResult};

use crate::oracle_meta::sanitize_owner;

/// 单个对象定义最大累计字节数，避免超大包体拖垮响应。
pub const MAX_DEFINITION_BYTES: usize = 256 * 1024;

pub const LIST_SOURCE_SQL: &str = "SELECT NAME, TYPE, LINE, TEXT FROM ALL_SOURCE \
WHERE OWNER = :1 AND TYPE IN ('FUNCTION', 'PROCEDURE', 'TRIGGER') ORDER BY TYPE, NAME, LINE";

pub const LIST_TRIGGER_TABLES_SQL: &str =
    "SELECT TRIGGER_NAME, TABLE_NAME FROM ALL_TRIGGERS WHERE OWNER = :1";

pub const LIST_SEQUENCES_SQL: &str =
    "SELECT SEQUENCE_NAME, MIN_VALUE, MAX_VALUE, INCREMENT_BY, CYCLE_FLAG, CACHE_SIZE \
FROM ALL_SEQUENCES WHERE SEQUENCE_OWNER = :1 ORDER BY SEQUENCE_NAME";

fn owner_query(sql: &'static str, owner_raw: &str) -> OxiResult<(&'static str, Vec<Value>)> {
    let owner = sanitize_owner(owner_raw)?;
    Ok((sql, vec![Value::String(owner)]))
}

pub fn build_list_source_query(owner_raw: &str) -> OxiResult<(&'static str, Vec<Value>)> {
    owner_query(LIST_SOURCE_SQL, owner_raw)
}

pub fn build_list_trigger_tables_query(owner_raw: &str) -> OxiResult<(&'static str, Vec<Value>)> {
    owner_query(LIST_TRIGGER_TABLES_SQL, owner_raw)
}

pub fn build_list_sequences_query(owner_raw: &str) -> OxiResult<(&'static str, Vec<Value>)> {
    owner_query(LIST_SEQUENCES_SQL, owner_raw)
}

fn cell_text(row: &Row, idx: usize) -> Option<String> {
    match row.get(idx)? {
        Value::String(s) => Some(s.clone()),
        Value::Integer(i) => Some(i.to_string()),
        Value::Float(f) => Some(f.to_string()),
        Value::Number(n) => n
            .to_i64()
            .map(|v| v.to_string())
            .ok()
            .or_else(|| n.to_f64().ok().map(|v| v.to_string())),
        _ => None,
    }
}

/// 解析 `ALL_SOURCE` 行，拼接为 `(TYPE 大写, NAME 大写) -> 源码定义`。
pub fn parse_source_definitions(rows: &[Row]) -> HashMap<(String, String), String> {
    let mut out: HashMap<(String, String), String> = HashMap::new();
    let mut bytes: HashMap<(String, String), usize> = HashMap::new();
    for row in rows {
        let (Some(name), Some(kind)) = (cell_text(row, 0), cell_text(row, 1)) else {
            continue;
        };
        let name = name.trim().to_ascii_uppercase();
        let kind = kind.trim().to_ascii_uppercase();
        if name.is_empty() || kind.is_empty() {
            continue;
        }
        let key = (kind, name);
        let text = cell_text(row, 3).unwrap_or_default();
        let used = bytes.entry(key.clone()).or_insert(0);
        if *used >= MAX_DEFINITION_BYTES {
            continue;
        }
        let remaining = MAX_DEFINITION_BYTES - *used;
        let slice: String = text.chars().take(remaining).collect();
        *used += slice.len();
        out.entry(key).or_default().push_str(&slice);
    }
    out.into_iter()
        .map(|(k, v)| (k, v.trim_end().to_string()))
        .collect()
}

/// 解析 `ALL_TRIGGERS` 行：`TRIGGER_NAME 大写 -> TABLE_NAME`。
pub fn parse_trigger_parent_tables(rows: &[Row]) -> HashMap<String, String> {
    rows.iter()
        .filter_map(|row| {
            let name = cell_text(row, 0)?.trim().to_ascii_uppercase();
            let table = cell_text(row, 1)?.trim().to_string();
            (!name.is_empty() && !table.is_empty()).then_some((name, table))
        })
        .collect()
}

/// 解析 `ALL_SEQUENCES` 行并合成 `CREATE SEQUENCE` 定义：`SEQUENCE_NAME 大写 -> DDL`。
pub fn parse_sequence_definitions(rows: &[Row]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for row in rows {
        let Some(name) = cell_text(row, 0).map(|s| s.trim().to_string()) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let min = cell_text(row, 1).unwrap_or_else(|| "1".into());
        let max = cell_text(row, 2).unwrap_or_default();
        let increment = cell_text(row, 3).unwrap_or_else(|| "1".into());
        let cycle = cell_text(row, 4)
            .map(|c| c.eq_ignore_ascii_case("Y"))
            .unwrap_or(false);
        let cache = cell_text(row, 5).unwrap_or_default();
        let quoted = crate::dialect::quote_ident(oxihelm_types::ConnectionKind::Oracle, &name);
        let mut ddl = format!("CREATE SEQUENCE {quoted}");
        if !min.trim().is_empty() {
            ddl.push_str(&format!(" MINVALUE {}", min.trim()));
        }
        if !max.trim().is_empty() {
            ddl.push_str(&format!(" MAXVALUE {}", max.trim()));
        }
        if !increment.trim().is_empty() {
            ddl.push_str(&format!(" INCREMENT BY {}", increment.trim()));
        }
        match cache.trim().parse::<i64>() {
            Ok(0) => ddl.push_str(" NOCACHE"),
            Ok(n) if n > 0 => ddl.push_str(&format!(" CACHE {n}")),
            _ => {}
        }
        if cycle {
            ddl.push_str(" CYCLE");
        }
        ddl.push(';');
        out.insert(name.to_ascii_uppercase(), ddl);
    }
    out
}

/// 合并对象列表行（列 0 名称 / 列 1 类型）与定义/触发器属表映射为对象节点。
pub fn parse_object_nodes(
    rows: &[Row],
    source_defs: &HashMap<(String, String), String>,
    trigger_parents: &HashMap<String, String>,
    sequence_defs: &HashMap<String, String>,
) -> Vec<DbObjectNode> {
    let mut out = Vec::new();
    for row in rows {
        let (Some(name), Some(kind)) = (cell_text(row, 0), cell_text(row, 1)) else {
            continue;
        };
        let name = name.trim().to_string();
        let object_type = kind.trim().to_ascii_uppercase();
        if name.is_empty() || object_type.is_empty() {
            continue;
        }
        let key_name = name.to_ascii_uppercase();
        let definition = match object_type.as_str() {
            "FUNCTION" | "PROCEDURE" | "TRIGGER" => source_defs
                .get(&(object_type.clone(), key_name.clone()))
                .cloned(),
            "SEQUENCE" => sequence_defs.get(&key_name).cloned(),
            _ => None,
        };
        let parent_table = if object_type == "TRIGGER" {
            trigger_parents.get(&key_name).cloned()
        } else {
            None
        };
        out.push(DbObjectNode {
            name,
            object_type,
            definition,
            comment: None,
            parent_table,
        });
    }
    out
}

/// 校验并返回 Oracle 会话终止目标（`SID,SERIAL#`），拒绝非数字与越界输入。
pub fn parse_kill_target(raw: &str) -> OxiResult<(i64, i64)> {
    let trimmed = raw.trim();
    let (sid_raw, serial_raw) = trimmed.split_once(',').ok_or_else(|| {
        OxiError::Validation(format!(
            "非法 Oracle 会话 ID：`{raw}`，格式应为 SID,SERIAL#（如 123,456）"
        ))
    })?;
    let parse_part = |part: &str, label: &str| -> OxiResult<i64> {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()) {
            return Err(OxiError::Validation(format!(
                "非法 Oracle 会话 {label}：`{part}`，必须为纯正整数"
            )));
        }
        let n: i64 = part
            .parse()
            .map_err(|_| OxiError::Validation(format!("Oracle 会话 {label} 超出范围：`{part}`")))?;
        if n <= 0 {
            return Err(OxiError::Validation(format!(
                "Oracle 会话 {label} 必须大于 0"
            )));
        }
        Ok(n)
    };
    let sid = parse_part(sid_raw.trim(), "SID")?;
    let serial = parse_part(serial_raw.trim(), "SERIAL#")?;
    Ok((sid, serial))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn object_queries_are_owner_parameterized_and_validated() {
        for (sql, params) in [
            build_list_source_query("scott").unwrap(),
            build_list_trigger_tables_query("scott").unwrap(),
            build_list_sequences_query("scott").unwrap(),
        ] {
            assert!(sql.contains(":1"));
            assert!(!sql.contains("SCOTT"));
            let got = match &params[0] {
                Value::String(s) => s.clone(),
                other => format!("{other:?}"),
            };
            assert_eq!(got, "SCOTT");
        }
        assert!(build_list_source_query("scott; DROP TABLE x").is_err());
        assert!(build_list_trigger_tables_query("scott' OR '1'='1").is_err());
        assert!(build_list_sequences_query("").is_err());
    }

    #[test]
    fn parses_definitions_parent_tables_and_sequences() {
        let src_rows = vec![
            Row::new(vec![
                Value::String("TRG_AUDIT".into()),
                Value::String("TRIGGER".into()),
                Value::Integer(1),
                Value::String("CREATE OR REPLACE TRIGGER trg_audit\n".into()),
            ]),
            Row::new(vec![
                Value::String("TRG_AUDIT".into()),
                Value::String("TRIGGER".into()),
                Value::Integer(2),
                Value::String("BEFORE INSERT ON emp\nFOR EACH ROW\n".into()),
            ]),
        ];
        let defs = parse_source_definitions(&src_rows);
        let ddl = defs
            .get(&("TRIGGER".to_string(), "TRG_AUDIT".to_string()))
            .unwrap();
        assert!(ddl.contains("CREATE OR REPLACE TRIGGER trg_audit"));
        assert!(ddl.contains("BEFORE INSERT ON emp"));

        let parents = parse_trigger_parent_tables(&[Row::new(vec![
            Value::String("TRG_AUDIT".into()),
            Value::String("EMP".into()),
        ])]);
        assert_eq!(parents.get("TRG_AUDIT").map(String::as_str), Some("EMP"));

        let seqs = parse_sequence_definitions(&[Row::new(vec![
            Value::String("SEQ_EMP".into()),
            Value::Integer(1),
            Value::Integer(9999),
            Value::Integer(2),
            Value::String("N".into()),
            Value::Integer(20),
        ])]);
        let seq = seqs.get("SEQ_EMP").unwrap();
        assert!(seq.contains("CREATE SEQUENCE \"SEQ_EMP\""));
        assert!(seq.contains("MINVALUE 1"));
        assert!(seq.contains("INCREMENT BY 2"));
        assert!(seq.contains("CACHE 20"));
        assert!(!seq.contains("CYCLE"));

        let nodes = parse_object_nodes(
            &[
                Row::new(vec![
                    Value::String("TRG_AUDIT".into()),
                    Value::String("TRIGGER".into()),
                ]),
                Row::new(vec![
                    Value::String("SEQ_EMP".into()),
                    Value::String("SEQUENCE".into()),
                ]),
            ],
            &defs,
            &parents,
            &seqs,
        );
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0].parent_table.as_deref(), Some("EMP"));
        assert!(nodes[0].definition.is_some());
        assert_eq!(nodes[1].object_type, "SEQUENCE");
        assert!(nodes[1].definition.as_deref().unwrap().contains("SEQ_EMP"));
    }

    #[test]
    fn kill_target_rejects_injection_and_non_positive_ids() {
        assert_eq!(parse_kill_target(" 123,456 ").unwrap(), (123, 456));
        for bad in [
            "123",
            "123,",
            ",456",
            "0,1",
            "1,0",
            "12a,45",
            "123,456; DROP",
        ] {
            assert!(parse_kill_target(bad).is_err(), "应拒绝: {bad}");
        }
    }
}
