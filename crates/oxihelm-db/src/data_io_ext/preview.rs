//! 数据预览纯函数（从 `data_import.rs` 抽取，避免主流程文件膨胀）：JSON 对象转表格、列类型推断。

use oxihelm_types::DbDataPreviewColumn;
use serde_json::{Map as JsonMap, Value as JsonValue};

/// 判断字符串是否可安全视为数字（拒绝保留前导零的编码如 `00123`）。
pub(crate) fn looks_like_number(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    if s.parse::<i64>().is_ok() {
        // 防止保留前导零的编码（如 "00123"）误转数字，仅允许单个 "0"
        if s.len() > 1 && s.starts_with('0') {
            return false;
        }
        return true;
    }
    s.parse::<f64>().is_ok_and(|f| f.is_finite())
}

/// 将 JSON 对象数组展开为表头（按首次出现顺序去重）与二维行。
pub(crate) fn objects_to_table(
    objs: &[JsonMap<String, JsonValue>],
) -> (Vec<String>, Vec<Vec<JsonValue>>) {
    let mut headers: Vec<String> = Vec::new();
    for obj in objs {
        for key in obj.keys() {
            if !headers.iter().any(|h| h == key) {
                headers.push(key.clone());
            }
        }
    }
    let rows = objs
        .iter()
        .map(|obj| {
            headers
                .iter()
                .map(|h| obj.get(h).cloned().unwrap_or(JsonValue::Null))
                .collect()
        })
        .collect();
    (headers, rows)
}

/// 依据预览样本推断每列类型（integer / float / boolean / json / text / null）与最多 3 条样例值。
pub(crate) fn build_preview_columns(
    headers: &[String],
    rows: &[Vec<JsonValue>],
) -> Vec<DbDataPreviewColumn> {
    headers
        .iter()
        .enumerate()
        .map(|(col_idx, name)| {
            let mut samples = Vec::new();
            let mut all_int = true;
            let mut all_float = true;
            let mut all_bool = true;
            let mut all_json = true;
            let mut non_empty = 0usize;
            for row in rows {
                let Some(val) = row.get(col_idx) else {
                    continue;
                };
                match val {
                    JsonValue::Null => {}
                    JsonValue::Bool(b) => {
                        non_empty += 1;
                        all_int = false;
                        all_float = false;
                        all_json = false;
                        if samples.len() < 3 {
                            samples.push(b.to_string());
                        }
                    }
                    JsonValue::Number(n) => {
                        non_empty += 1;
                        if n.as_i64().is_none() && n.as_u64().is_none() {
                            all_int = false;
                        }
                        all_bool = false;
                        all_json = false;
                        if samples.len() < 3 {
                            samples.push(n.to_string());
                        }
                    }
                    JsonValue::String(s) => {
                        let t = s.trim();
                        if t.is_empty() {
                            continue;
                        }
                        non_empty += 1;
                        if samples.len() < 3 {
                            let preview: String = t.chars().take(48).collect();
                            samples.push(preview);
                        }
                        if !(t.parse::<i64>().is_ok() && !(t.len() > 1 && t.starts_with('0'))) {
                            all_int = false;
                        }
                        if !looks_like_number(t) {
                            all_float = false;
                        }
                        if !(t.eq_ignore_ascii_case("true") || t.eq_ignore_ascii_case("false")) {
                            all_bool = false;
                        }
                        if !((t.starts_with('{') && t.ends_with('}'))
                            || (t.starts_with('[') && t.ends_with(']')))
                        {
                            all_json = false;
                        }
                    }
                    JsonValue::Object(_) | JsonValue::Array(_) => {
                        non_empty += 1;
                        all_int = false;
                        all_float = false;
                        all_bool = false;
                        if samples.len() < 3 {
                            let text: String = val.to_string().chars().take(48).collect();
                            samples.push(text);
                        }
                    }
                }
            }
            let inferred_type = if non_empty == 0 {
                "null"
            } else if all_int {
                "integer"
            } else if all_float {
                "float"
            } else if all_bool {
                "boolean"
            } else if all_json {
                "json"
            } else {
                "text"
            };
            DbDataPreviewColumn {
                name: name.clone(),
                inferred_type: inferred_type.to_string(),
                sample_values: samples,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_type_inference_distinguishes_scalars() {
        let headers: Vec<String> = ["id", "score", "flag", "meta", "name", "none"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let rows = vec![vec![
            serde_json::json!(1),
            serde_json::json!(1.5),
            serde_json::json!(true),
            serde_json::json!({"a": 1}),
            serde_json::json!("abc"),
            JsonValue::Null,
        ]];
        let cols = build_preview_columns(&headers, &rows);
        assert_eq!(cols[0].inferred_type, "integer");
        assert_eq!(cols[1].inferred_type, "float");
        assert_eq!(cols[2].inferred_type, "boolean");
        assert_eq!(cols[3].inferred_type, "json");
        assert_eq!(cols[4].inferred_type, "text");
        assert_eq!(cols[5].inferred_type, "null");
        assert!(looks_like_number("-12.5"));
        assert!(!looks_like_number("00123"));
        assert!(!looks_like_number("NaN"));
    }

    #[test]
    fn objects_to_table_collects_union_of_keys_in_order() {
        let objs: Vec<JsonMap<String, JsonValue>> = vec![
            serde_json::json!({"id": 1, "name": "a"})
                .as_object()
                .unwrap()
                .clone(),
            serde_json::json!({"id": 2, "extra": true})
                .as_object()
                .unwrap()
                .clone(),
        ];
        let (headers, rows) = objects_to_table(&objs);
        assert_eq!(headers.len(), 3);
        assert!(headers.contains(&"extra".to_string()));
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[1][headers.iter().position(|h| h == "extra").unwrap()],
            serde_json::json!(true)
        );
    }
}
