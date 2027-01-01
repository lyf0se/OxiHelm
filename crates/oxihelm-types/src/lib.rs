//! OxiHelm 全局公共数据类型与错误契约。
//!
//! 本 crate 严禁依赖任何 UI 框架、数据库驱动或网络库，确保能够被桌面端、CLI 与 MCP 共同复用。
//!
//! 内部按业务域拆分为多个子模块，并在此统一重导出，保证 `oxihelm_types::Xxx` 的公开路径保持不变。

pub mod ai;
pub mod app;
pub mod connection;
pub mod connection_import;
pub mod db;
pub mod db_analysis;
pub mod db_data_io;
pub mod db_structure;
pub mod db_triggers;
pub mod docker;
pub mod driver_capabilities;
pub mod error;
pub mod http;
pub mod loadtest;
pub mod mitm;
pub mod office;
pub mod ops;
pub mod redis;
pub mod risk;
pub mod runtime;
pub mod ssh;
pub mod test;
pub mod toolbox;
pub mod vault;

pub use ai::*;
pub use app::*;
pub use connection::*;
pub use connection_import::*;
pub use db::*;
pub use db_analysis::*;
pub use db_structure::*;
pub use db_triggers::*;
pub use docker::*;
pub use driver_capabilities::*;
pub use error::*;
pub use http::*;
pub use loadtest::*;
pub use mitm::*;
pub use office::*;
pub use ops::*;
pub use redis::*;
pub use risk::*;
pub use runtime::*;
pub use ssh::*;
pub use test::*;
pub use toolbox::*;
pub use vault::*;

pub mod mongo_admin;
pub use mongo_admin::*;
pub mod excel;
pub use excel::*;
pub mod backup;
pub use backup::*;
pub mod multi_query;
pub use multi_query::*;
