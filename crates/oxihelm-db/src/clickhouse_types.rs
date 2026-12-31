//! ClickHouse 类型可空性判定（独立小模块，便于单测覆盖 `LowCardinality(Nullable(...))` 等嵌套包装）。

/// 判断 ClickHouse 列类型是否为可空（`Nullable(T)` 或 `LowCardinality(Nullable(T))` / `LowCardinality(Nullable(T))` 变体）。
pub(crate) fn clickhouse_type_is_nullable(data_type: &str) -> bool {
    let trimmed = data_type.trim();
    if starts_with_ignore_ascii_case(trimmed, "Nullable(") {
        return true;
    }
    if starts_with_ignore_ascii_case(trimmed, "LowCardinality(") {
        let inner = &trimmed["LowCardinality(".len()..];
        return starts_with_ignore_ascii_case(inner.trim_start(), "Nullable(");
    }
    false
}

fn starts_with_ignore_ascii_case(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len() && text[..prefix.len()].eq_ignore_ascii_case(prefix)
}

#[cfg(test)]
mod tests {
    use super::clickhouse_type_is_nullable;

    #[test]
    fn detects_nullable_and_low_cardinality_nullable_wrappers() {
        assert!(clickhouse_type_is_nullable("Nullable(String)"));
        assert!(clickhouse_type_is_nullable(
            "LowCardinality(Nullable(String))"
        ));
        assert!(clickhouse_type_is_nullable(
            " lowcardinality( nullable(UInt64) )"
        ));
        assert!(!clickhouse_type_is_nullable("String"));
        assert!(!clickhouse_type_is_nullable("LowCardinality(String)"));
        assert!(!clickhouse_type_is_nullable("Array(Nullable(String))"));
    }
}
