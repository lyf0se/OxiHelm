//! IPC 命令模块集合，按业务域拆分，由 `lib.rs` 统一注册到 Tauri handler。

pub(crate) mod ai;
pub(crate) mod app;
pub(crate) mod backup;
pub(crate) mod connections;
pub(crate) mod db;
pub(crate) mod dialogs;
pub(crate) mod docker;
pub(crate) mod excel;
pub(crate) mod http;
pub(crate) mod mitm;
pub(crate) mod ops;
pub(crate) mod redis;
pub(crate) mod runtime;
pub(crate) mod sftp;
pub(crate) mod ssh;
pub(crate) mod test;
pub(crate) mod toolbox;
pub(crate) mod transfer;
pub(crate) mod tx;
pub(crate) mod update;
pub(crate) mod vault;
