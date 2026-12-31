//! 数据库与缓存引擎支持清单（独立模块，便于 `lib.rs` 保持精简）。

use oxihelm_types::ConnectionKind;

/// 当前已支持的数据库与缓存引擎清单。
pub fn supported_engines() -> &'static [ConnectionKind] {
    &[
        ConnectionKind::Mysql,
        ConnectionKind::Mariadb,
        ConnectionKind::Postgres,
        ConnectionKind::Sqlite,
        ConnectionKind::Redis,
        ConnectionKind::Mongodb,
        ConnectionKind::Clickhouse,
        ConnectionKind::Sqlserver,
        ConnectionKind::Oracle,
    ]
}
