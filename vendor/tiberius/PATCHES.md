# OxiHelm 本地补丁说明（tiberius 0.12.3）

本目录是 `tiberius 0.12.3`（Apache-2.0 / MIT）的最小本地副本，仅用于让 SQL Server 驱动在同一次 TDS token 流中
同时归集结果集与 DONE 行数（受影响行数），避免依赖分号拆段重放而破坏 T-SQL 批次作用域。

补丁内容（仅 `src/tds/stream/query.rs`）：

- `QueryItem` 新增 `RowsAffected(u64)` 变体，并在 `QueryStream::poll_next` 中把 `Done` / `DoneInProc` /
  非最终 `DoneProc` token 按原始顺序抛出（最终 `DoneProc` 仍跳过）；
- `QueryStream` 新增 `pending` 队列：`forward_to_metadata` / `columns` 预读阶段跳过的 Done token 先暂存，
  `poll_next` 优先按序吐出，保证纯写批次（无结果集元数据）也能拿到受影响行数；
- `src/lib.rs` 增加 `#![allow(dead_code, deprecated)]` 以抑制裁剪默认特性后的依赖告警。

升级 tiberius 时请先确认上游是否已提供等价的「结果集 + DONE 行数同流」API，再决定是否移除本目录与
根 `Cargo.toml` 中的 `[patch.crates-io]`。
