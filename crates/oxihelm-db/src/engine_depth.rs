//! 引擎深度补齐（迭代 C P1-7）：PostgreSQL 扩展类型解码、ClickHouse 元数据/计划、
//! Redis 集合限长与游标读取、MongoDB 聚合安全校验的纯函数与辅助实现。

pub mod clickhouse_ext;
pub mod pg_types;
pub mod redis_ext;
pub(crate) mod redis_scan;
