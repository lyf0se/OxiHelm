//! 数据 I/O 扩展（迭代 C P1-5/P1-6）：文本编码识别、本地文件流式读取与备份一致性辅助。

pub(crate) mod dump_meta;
pub mod encoding;
pub(crate) mod import_tx;
pub(crate) mod local_files;
pub(crate) mod local_guard;
pub(crate) mod parquet_fmt;
pub(crate) mod preview;
pub mod value_literal;

#[cfg(test)]
mod local_guard_e2e_tests;
#[cfg(test)]
mod parquet_decimal_tests;
