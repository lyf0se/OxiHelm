# OxiHelm（迭代 A–D 后 `1f10aee`）vs 开源 DBX（`v0.6.86`）第二轮对比评估报告

> **评估基线**：OxiHelm `main`（[`1f10aee`](../Cargo.toml)）vs [`t8y2/dbx`](https://github.com/t8y2/dbx) `v0.6.86`（联网复核截至目前 `v0.6.86` 仍为 DBX 最新稳定版，`v0.6.87+` / `v0.7` 尚未发布 `(实测)`）。  
> **演进跨度**：相对第一轮基线 `v0.2.1`（`99a0306`），历经迭代 A–D 共 **32 次提交**，`512 files changed, +112,939 / -13,574` `(实测)`。  
> **标注约定**：`(实测)` = 命令实跑或直接读取源码确认；`(推断)` = 基于代码机制推导（未连真实目标库复测）；`(未验证)` = 受限于当前环境无目标库实例尚未实库验收。

---

## 一、总评结论

经过迭代 A（安全/失真止血）→ B（正确性/可用性）→ C（体验追平）→ D（架构收敛与三端同源），**OxiHelm 已彻底解决第一轮最致命的“有功能但假通/静默丢数据/风控可绕过”问题，在 8 种核心引擎的日常研发与 DBA 主路径上已基本追平 DBX `v0.6.86`，同时进一步放大了纯 Rust 轻量体量、零知识加密与三端同核风控的架构护城河** `(实测)`。

从代际对比来看，两轮评估后的格局变化如下：

| 评估维度 | 第一轮（`v0.2.1` vs DBX `v0.6.86`） | 第二轮（`1f10aee` vs DBX `v0.6.86`） | 结论 |
| :--- | :--- | :--- | :--- |
| **安全与风控闭环** | SQL/Redis/伪命令多处可绕过、事务面板硬编码 `dev` 绕开风控、锁库泄漏会话 | 补齐方言风控/绕过单测、只读拦截、锁库回收、MCP `--scope` + SQL AST 跨库守卫 + `--confirm-policy` `(实测)` | **反超 DBX**（零知识保险库 + 无 861 路由 Web 暴露面 + SQL AST 作用域守卫） |
| **数据保真与可靠度** | Excel 截断 2000 行、PG `NULL→""`、转储 BLOB 变 `NULL`、Oracle SQL 注入、MSSQL 混列 | P0-1 ~ P0-12 全部源码闭环，流式导出/BLOB 十六进制转储/MSSQL token 流修复均落地 `(实测)` | **消除系统性失真**（仅跨库传输遇 BLOB 为 fail-closed 拒写，见第三节） |
| **工程架构与纯 Rust 链** | 8+ 处重复转义、能力声明与实现错位、意外拉入 `aws-lc-rs`/`cmake`、大文件膨胀 | `driver-capabilities.json` 单一真相、`dialect.rs` 单一实现、零 `aws-lc-rs`/`cmake`/`openssl-sys`、大文件基线 60→54、IPC 183→193 全对齐 `(实测)` | **架构护栏达到高成熟度**（代价是新增 2 个本地 vendor 补丁） |
| **日常交互深度（树/网格/SQL）** | 表下无节点、固定行高、缺列冻结/统计/TSV、编辑器多结果割裂 | 补齐表下节点/树搜索过滤/拖拽引用、行密度/列宽/冻结/字段统计/TSV/公式防护/按需 `COUNT(*)`、Ctrl+Click/错误区间高亮/DDL Diff `(实测)` | **高频体验追平至 ~85%**，剩余细节项属长尾打磨 |
| **大数据量传输 / 导入 / 备份** | 全前端中转 2000 行、连弹 10 次风控、备份目录畸形无快照 | 下沉 Rust `transfer_runner`（流式读+批事务写+多表+自动建表+Upsert）、编码识别+SAVEPOINT、跨库快照+按表恢复 `(实测)` | **可用性追平，但极限吞吐仍落后**（缺 PG `COPY` / MSSQL Bulk，无后台常驻 worker） |
| **CLI / MCP 三端同源** | `oxh` 仅 3 引擎、`oxihelm-mcp` 14 工具且无作用域限权 | `oxh` 放开 7 引擎+安全连接参数+3 分析命令；`oxihelm-mcp` 扩至 19 工具（DB 7 个）+ `--scope` + `--confirm-policy` `(实测)` | **核心同源成型**，工具数仍少于 DBX `dbx-mcp`（54 个） |

---

## 二、第一轮 P0 / P1 / P2 逐项源码验收结果

### 2.1 迭代 A & B（P0-1 ~ P0-12 止血与正确性）：**12/12 源码闭环** `(实测)`
- **P0-1 Oracle 注入与元数据**：[oracle_meta.rs](../crates/oxihelm-db/src/oracle_meta.rs) 已统一标识符白名单与绑定参数，区分 `TABLE`/`VIEW`，[oracle_driver.rs](../crates/oxihelm-db/src/oracle_driver.rs#L322-L343) 补齐主键查询与 `V$SESSION` 取消钩子 `(实测)`。
- **P0-2 ~ P0-3 风控与事务安全**：[multi_query.rs](../crates/oxihelm-core/src/multi_query.rs#L20-L80) 补齐 `ensure_connection_writable` 与 `enforce_risk_guard`；[lib.rs](../crates/oxihelm-core/src/lib.rs#L188-L240) 在 `shutdown_all` 与 `vault_lock` 均调用 `clear_all_pools()` + `reclaim_all_db_sessions()` `(实测)`。
- **P0-4 Excel 导出**：[excel_admin.rs](../crates/oxihelm-core/src/excel_admin.rs#L3-L195) 改走 `stream_query_export` 独立通道（不受 `MAX_PREVIEW_ROWS=2000` 截断）并保留 MSSQL `[dbo].[...]`；[SqlResultPanel.tsx](../apps/desktop/src/modules/dev/SqlResultPanel.tsx#L375-L433) 与 [gridToolbar.tsx](../apps/desktop/src/modules/dev/gridToolbar.tsx#L290-L335) 均常驻导出按钮并显式展示错误/提示 `(实测)`。
- **P0-5 SQL 转储**：[sql_dump.rs](../crates/oxihelm-db/src/sql_dump.rs#L48-L307) 引入 `DumpCell::Bytes` 十六进制字面量、方言分页（MSSQL/Oracle `OFFSET … FETCH`）及 MySQL/PG/SQL Server 快照事务 `(实测)`。
- **P0-6 SSL/TLS 与 PG 取消**：[pool.rs](../crates/oxihelm-db/src/pool.rs#L117-L119) 修复 `Preferred` 与 `Disabled` 语义；[pg_tls.rs](../crates/oxihelm-db/src/pg_tls.rs) 统一建连与 `CancelToken`；[http_tls.rs](../crates/oxihelm-db/src/http_tls.rs) 接线 ClickHouse CA/mTLS；UI 能力完全受 [driver-capabilities.json](../crates/oxihelm-types/src/driver-capabilities.json) 门控 `(实测)`。
- **P0-7 ~ P0-12**：数据传输下沉 Rust 一次性风控（[transfer_runner.rs](../crates/oxihelm-core/src/transfer_runner.rs)）、备份清单加密存储且支持清理旧明文（[backup_scheduler.rs](../crates/oxihelm-core/src/backup_scheduler.rs#L52-L63)）、SQL Server 通过 [vendor/tiberius/PATCHES.md](../vendor/tiberius/PATCHES.md) 同流返回结果集与 `RowsAffected`、只读禁写与弹窗防误关落地 `(实测)`。

### 2.2 迭代 C & D（P1-1 ~ P1-7 & P2-1 ~ P2-4）：**主干全部落地，但核出若干深度差异** `(实测)`
- **连接池与超时**：[managed_pools.rs](../crates/oxihelm-db/src/managed_pools.rs) 实现 PG 独占 `LeasePool`（`DISCARD ALL` 重置）、ClickHouse/Mongo 客户端缓存、MSSQL/Oracle 元数据租借池；[statement_timeout.rs](../crates/oxihelm-core/src/statement_timeout.rs) 实现 `Cancel / Detach / Unlimited` 语义 `(实测)`。
- **对象树/网格/编辑器**：[SchemaTreeToolbar.tsx](../apps/desktop/src/modules/dev/SchemaTreeToolbar.tsx)（树搜索、隐藏系统库、包含/排除过滤）、[SchemaTableChildren.tsx](../apps/desktop/src/modules/dev/SchemaTableChildren.tsx)（表下子节点与拖拽）、[gridLayout.ts](../apps/desktop/src/modules/dev/gridLayout.ts) + [gridHeader.tsx](../apps/desktop/src/modules/dev/gridHeader.tsx)（3 档行密度、列宽/列序/冻结持久化、字段统计）、[TablePaginationBar.tsx](../apps/desktop/src/modules/dev/TablePaginationBar.tsx)（精确分页文案与按需 `COUNT(*)`）、[gridExport.ts](../apps/desktop/src/modules/dev/gridExport.ts)（CSV/TSV 公式注入防护 + Markdown）、[SqlCodeMirror.tsx](../apps/desktop/src/modules/dev/SqlCodeMirror.tsx)（MSSQL/PLSQL 方言、Ctrl+Click 跳定义、错误区间波浪线高亮）均已落地 `(实测)`。
- **三端同源与左移护栏**：[tools_db.rs](../crates/oxihelm-mcp/src/tools_db.rs) + [tools_defs.rs](../crates/oxihelm-mcp/src/tools_defs.rs) 共 19 个 MCP 工具；`pnpm verify:guard` 新增 TLS 依赖锁、Manifest 同步、方言单一实现 3 道硬守卫 `(实测)`。

---

## 三、本轮独立审计新发现的残余差距与隐性问题

以下为直接审计源码后确认的**真实未完项 / 偏差**（非自述文档已覆盖项）：

### 3.1 高优先级（功能缺口 / 运维隐忧）
1. **超时策略无用户配置入口（硬编码默认）** `(实测)`：
   - [statement_timeout.rs](../crates/oxihelm-core/src/statement_timeout.rs#L94) 的 `set_policy` 仅在 `crates/oxihelm-core/tests/statement_timeout_test.rs` 中被调用，未接入 Tauri IPC、设置页或 CLI 参数。用户当前无法修改默认 `60s 读取消 / 0 写不限时`，无法真正启用 `Detach` 写超时策略。
2. **跨库传输与导入的吞吐机制 & BLOB 限制** `(实测 / 推断)`：
   - [transfer_runner.rs](../crates/oxihelm-core/src/transfer_runner.rs#L4-L45) 与 [data_import.rs](../crates/oxihelm-db/src/data_import.rs) 仍通过多行 `INSERT` 事务批写（默认 200 行/批），未采用 PG `COPY` / MSSQL Bulk Insert / MySQL 字节自适应批，大表吞吐预计落后 DBX `v0.6.86`（PG COPY 40k/s、MSSQL Bulk 24k/s）一个数量级 `(推断：基于源码写路径，未连实库压测)`。
   - [value_literal.rs](../crates/oxihelm-db/src/data_io_ext/value_literal.rs#L165) 在流式传输中遇到驱动占位文本（`<BINARY N bytes>` / `0x...`）会安全中止（fail-closed），这意味着**含二进制/BLOB 列的表仍无法经数据传输向导直传**（只能绕走 SQL 转储/导入）`(实测)`；且 `autoCreate` 仅复制列与主键，不复制索引/外键/默认值 `(实测)`。
3. **文档口径滞后（第一轮第九节遗留 + 迭代 A–D 未同步）** `(实测)`：
   - [docs/USER_GUIDE.md](USER_GUIDE.md#L3-L45) 仍停留在 **`v0.1.0`** 与“14 种连接类型”（漏 ClickHouse 及 v0.2.x / 迭代 A–D 全部新能力）；
   - [docs/DBX_GAP_ANALYSIS.md](DBX_GAP_ANALYSIS.md#L179-L183) 仍写 IPC `172/172`（实测 `193/193`），仍把 Excel/定时备份/多结果/Oracle 列为“后续候选”；
   - [CHANGELOG.md](../CHANGELOG.md#L5-L120) `[Unreleased]` 仅记录了迭代 D，**缺失迭代 A / B / C 变更条目**，且 `[0.2.1]` 历史段夸大口径未加勘误；
   - [docs/DBX_DIFF_OPTIMIZATION.md](DBX_DIFF_OPTIMIZATION.md#L214-L315) 第十三、十四节日期混用 `2026-01-01` 与 `2027-01-01`。

### 3.2 中优先级（相对 DBX `v0.6.86` 的能力代差）
4. **8 引擎真实能力仍不均衡** `(实测，见 [driver-capabilities.json](../crates/oxihelm-types/src/driver-capabilities.json))`：
   - **Oracle（实验性）**：`indexes`/`foreign_keys` 恒空、`ddl: None`、`list_database_objects` 缺定义与 `parent_table` 且静默吞错（[oracle_driver.rs](../crates/oxihelm-db/src/oracle_driver.rs#L266-L343)），`explain`/`sessions`/`transactions`/`multiResult`/`tableDesignerAlter`/`dataImport` 全为 `false`，且不支持作为传输目标端；
   - **SQL Server**：手动事务会话与原生多结果集（[multi_query.rs](../crates/oxihelm-db/src/multi_query.rs#L185-L315)）、`explain`、`tableRestore` 与自定义 PEM 均为 `false`；用户 SQL 仍每次新开连接（仅元数据走池）；
   - **自定义 PEM**：MongoDB / SQL Server / Oracle 不支持 `sslCaPem`，MySQL / MariaDB / Redis 不支持 `sslClientCertPem`（mTLS）；运行时 TLS 构建仍分散在 `pg_tls.rs` / `http_tls.rs` / `pool.rs` 三处；
   - **NoSQL**：MongoDB 仍无集合管理、批量文档 CRUD 与流式 BSON 恢复；Redis 无跨库传输与备份还原。
5. **桌面高频体验与 DBX `v0.6.86` 剩余差距** `(实测)`：
   - **连接管理**（[ConnectionSidebar.tsx](../apps/desktop/src/modules/dev/ConnectionSidebar.tsx)）：无嵌套分组、置顶连接、拼音首字母搜索、外部客户端（Navicat/DBeaver/DataGrip）配置导入；
   - **SQL 编辑器**（[SqlCodeMirror.tsx](../apps/desktop/src/modules/dev/SqlCodeMirror.tsx#L70-L89)）：ClickHouse 回退 `StandardSQL`；缺 Vim 模式、参数化 SQL、CTE 未使用列淡化与多结果集对比；
   - **表设计器**（[TableDesignerModal.tsx](../apps/desktop/src/modules/dev/TableDesignerModal.tsx)）：缺触发器页签、索引包含列/过滤条件、分区表；
   - **后台定时备份**：[backup_schedule.rs](../crates/oxihelm-core/src/backup_schedule.rs#L4-L30) 仅固定时区偏移（无 IANA 夏令时），且因零知识边界约束暂未提供关应用后运行的独立 worker。
6. **维护债务关注点** `(实测)`：
   - [Cargo.toml](../Cargo.toml#L112-L114) 引入了 2 个 `[patch.crates-io]` 本地副本（[vendor/tiberius](../vendor/tiberius/PATCHES.md) 与 [vendor/oracle-rs](../vendor/oracle-rs/PATCHES.md)），其中 `oracle-rs` 编译仍有 1 条上游 `deprecated` 警告；长期升级需跟进上游合并以减负。
   - 非测试大文件基线仍剩 54 个（如 `oxihelm-core/src/lib.rs` 2,001 行、`diagnostics.rs` 1,081 行），虽已止血且大幅瘦身，后续迭代仍需继续拆出。

### 3.3 继续坚持不跟进的 DBX 方向（维持战略定力）
- 不引入 Java/JDBC Agent（避免 690–704 MB 离线包与杀软误报）、不堆砌 100+ 别名驱动、不自托管 861 路由 Web 服务、不弱化零知识保险库边界。

---

## 四、实证核查清单、未覆盖范围与后续建议

### 4.1 评估基线与验证范围
- **代码基线**：`main` 分支 `1f10aee`（本轮对比评估未修改任何业务代码）。
- **已核查命令与结果**：
  1. `pnpm verify:guard` → **PASS (0.31s)**：IPC `193/193` 双向对齐；扫描 `455` 源码文件，600 行门禁违规 `0`（基线 `54`）；代码卫生红线 `0`；`Cargo.lock` 753 包零 `aws-lc-rs`/`aws-lc-sys`/`cmake`；驱动能力清单 JSON↔TS 同步；`dialect.rs` 转义单一实现全绿。
  2. `node scripts/verify.mjs --doctor` → **PASS (0.37s)**：`node v24.22.0`、`pnpm 12.30.1`、`cargo 1.100.1`、`rustc 1.100.1`，关键路径 `11/11` 齐全。
  3. `cargo tree --workspace --exclude oxihelm-desktop -e normal,build -i aws-lc-rs` / `-i cmake` / `-i openssl-sys` → `aws-lc-rs` 与 `cmake` 均无匹配（exit 101: did not match any packages），Windows 目标下 `openssl-sys` 无输出（nothing to print）。
  4. `pnpm verify:fast` → **PASS (96.29s)**（护栏 + Biome Lint + TypeScript + Vitest 全绿）。
  5. `cargo test --workspace --exclude oxihelm-desktop --no-run` → **PASS (48.21s)**（仅 `oracle-rs` 产生 1 条上游编译警告）。
  6. `cargo test --workspace --exclude oxihelm-desktop` → **PASS (47.27s)** 全量通过。
  7. `git log --oneline 99a0306..HEAD` & `git diff --shortstat 99a0306..HEAD` → 实测 32 次提交、`512 files changed, 112939 insertions(+), 13574 deletions(-)`。
  8. 联网核查 `t8y2/dbx` GitHub Releases → 实测最新稳定版仍为 `v0.6.86`（无 `v0.6.87+` / `v0.7`）。
  9. 源码级抽审：通读或定向检视了 `driver-capabilities.json`、`managed_pools.rs`、`statement_timeout.rs`、`transfer_runner.rs` + `sql_build.rs`、`data_import.rs`、`sql_dump.rs`、`oracle_driver.rs` + `oracle_meta.rs`、`multi_query.rs`、`pool.rs`、`pg_tls.rs`、`http_tls.rs`、`engine_depth/*`、`mongo_admin.rs`、`local_file_query*.rs`、`oxihelm-mcp/src/tools_*.rs`、`vendor/*/PATCHES.md`、前端 `SchemaTree*` / `TableDataGrid` / `gridLayout` / `gridHeader` / `gridToolbar` / `TablePaginationBar` / `SqlCodeMirror` / `SqlResultPanel` / `TableDesignerModal` / `ConnectionSidebar` 及 `docs/{DBX_DIFF_OPTIMIZATION,DBX_GAP_ANALYSIS,DB_UPGRADE_PLAN,USER_GUIDE}.md`、`CHANGELOG.md`。

### 4.2 未覆盖范围与原因
1. **真实外部数据库实库回归与性能基准**：评估环境无运行中的 MySQL / MariaDB / PostgreSQL / Redis / MongoDB / ClickHouse / SQL Server / Oracle 服务，未做实库连接、大表传输吞吐、Oracle/SQL Server 线上元数据及真库取消实测（已在结论中显式标注 `(推断)` / `(未验证)`）。
2. **`cargo test -p oxihelm-desktop`、`cargo fmt --check`、`cargo clippy`、`pnpm build` 与桌面真机 UI 点测**：本轮聚焦对比评估而非发版终检，核心护栏与前后端主测试集已由 `verify:guard` + `verify:fast` + `cargo test --workspace --exclude oxihelm-desktop` 实证覆盖。
3. **DBX 源码逐行二次克隆对比**：已通过联网确认 DBX 最新稳定版仍停留在第一轮对标的 `v0.6.86`，直接复用第一轮已核实的 DBX `v0.6.86` 源码基准。

### 4.3 后续建议与开放项
- **发版前必做（低成本高收益）**：
  1. 同步清理 4 处文档口径滞后（`CHANGELOG.md` 补全迭代 A–C 并勘误 `v0.2.1`；`docs/USER_GUIDE.md` 从 `v0.1.0` 升级至当前版本；`docs/DBX_GAP_ANALYSIS.md` 与 `docs/DBX_DIFF_OPTIMIZATION.md` 日期/数据对齐）；
  2. 为 `StatementTimeoutPolicy` 补齐设置页/IPC 读写超时配置入口，让已实现的 `Cancel / Detach` 策略对用户可配；
  3. 在发版前针对 Docker/测试环境补跑一轮 7 引擎（尤其 ClickHouse / SQL Server / Oracle）实库冒烟，消除 `(未验证)` 盲区。
- **下一阶段可选立项（迭代 E 候选）**：
  - 大数据吞吐升级（PG `COPY` / MSSQL Bulk Insert + 跨库传输原生字节流支持 BLOB）；
  - 连接侧栏嵌套分组/置顶/外部客户端导入；
  - 补齐 SQL Server 手动事务与 `EXPLAIN`、Oracle 索引/外键/DDL 元数据及 MongoDB 集合管理。

---

## 五、迭代 E 修复记录（2027-01-01）

> 本节为评估完成后对第三节残余差距与 4.3 发版前必做项的修复回执；标注约定沿用 `(实测)` / `(未验证)`。

### 5.1 已修复并实测

| 报告条目 | 修复内容 | 实证 |
| :--- | :--- | :--- |
| 3.1-1 超时策略无配置入口 | `StatementTimeoutPolicy` 范围校验（0–86400000 ms）与 `try_set_policy`/`apply_overrides`；桌面 `DesktopSettings` 持久化 `readTimeoutMs`/`writeTimeoutMs`（默认 60000/0，旧配置兼容、坏值回退）并即时/启动应用；设置 → 数据库新增「语句超时」区块；`oxh` 与 `oxihelm-mcp` 新增 `--read-timeout-ms`/`--write-timeout-ms` 及同名环境变量 | `(实测)` core 单测 6 项、CLI e2e、MCP e2e、`QueryTimeoutSection.test.tsx` 4 项、`app.e2e.settings.test.tsx` 13b 均通过 |
| 3.1-2 BLOB 无法经传输向导直传 | 流式导出单元格升级为 `ExportCell::{Json, Bytes}`；SQLite/PostgreSQL/MySQL·MariaDB/SQL Server/Oracle 二进制列保留原始字节（MySQL 以 `character_set() == 63` 区分真 BLOB/BINARY 与 TEXT 家族及 `utf8mb4_bin` 文本列），目标端按方言输出 `X'..'` / `'\x..'::bytea` / `0x..` / `unhex('..')` / `HEXTORAW('..')`；文本占位仍 fail-closed，Excel 保持占位文本 | `(实测)` SQLite→SQLite e2e 逐字节断言；MySQL 8.4 作源端（TEXT/LONGTEXT/BLOB/VARBINARY/utf8mb4_bin VARCHAR）传输与 Excel 导出回归；PostgreSQL 18.6 与 MySQL 8.4 实库 BLOB 往返。ClickHouse 源二进制未纳入保真通道 `(未验证)` |
| 3.1-2 autoCreate 仅复制列与主键 | 映射可移植默认值（数值/标准字符串/布尔/时间关键字按方言输出，MySQL JSON 跳过默认值）；复制非主键普通/唯一索引；内联外键约束（`CONSTRAINT ... FOREIGN KEY`，自动建表风控保持 L1）；MySQL/MariaDB/SQL Server 对索引/外键/默认值列收窄为有界类型（VARCHAR(255)/VARBINARY(255)/NVARCHAR(450) 等）；索引/约束名按目标表名限定并限长哈希；PG 源 `schema.table` 引用归一化；同批次先前规划的目标表可作为外键引用 | `(实测)` SQLite e2e + 单测；PostgreSQL 18.6 同批次 `[parent, child]` 实库；MySQL 8.4 约束列/外键/索引/默认值实库回归 |
| 3.1-2 大表吞吐落后（PG COPY / MySQL 自适应） | 新增 `oxihelm-db::bulk_write::PgCopyWriter`：PG 目标 append/replace 走单连接复用 + `COPY ... FROM STDIN` 文本流（Upsert 回落 `INSERT ... ON CONFLICT`）；MySQL/MariaDB 单趟按已序列化字节累加切批（上限 1 MB，无重复格式化）；PG/MySQL/MariaDB 默认批大小 200 → 1000；桌面端每批行数默认「自动（引擎默认）」 | `(实测)` PostgreSQL 18.6 实库 COPY/replace/upsert 通过；MySQL 8.4 2 MB 宽表拆为 3 批、10 行数据与 BLOB 零丢失。SQL Server Bulk Insert 未实现 `(未验证：无实例)` |
| 3.1-3 文档口径滞后 4 处 | `CHANGELOG.md` 补全迭代 A–C 与 E、勘误 `[0.2.1]`；`docs/USER_GUIDE.md` 升至 v0.2.1（含迭代 A–E）与 15 种连接类型；`docs/DBX_GAP_ANALYSIS.md` IPC 172/172 → 193/193 并移除已完成候选；`docs/DBX_DIFF_OPTIMIZATION.md` 日期统一为 2027-01-01、重写勘误清单并追加第十五节；`docs/CLI_AND_MCP.md` 补超时参数 | `(实测)` 文档 grep 复核 + `git diff --check` |
| 4.3-3 发版前实库冒烟 | 本地临时 Docker 容器（PostgreSQL 18.6 / MySQL 8.4.13 / Redis 8.10.2）上既有 `live_env_suite` 全链路（MySQL/PG/Redis）与新增传输用例全部通过 | `(实测)`；ClickHouse / SQL Server / Oracle / MongoDB 无可用镜像未做实库回归 `(未验证)` |

### 5.2 本轮未落地（留待后续迭代）

- 3.2-4 引擎能力代差：SQL Server 手动事务 / 原生多结果 / EXPLAIN / tableRestore / 自定义 PEM；Oracle 索引·外键·DDL 元数据与 `list_database_objects` 定义；MongoDB 集合管理、批量文档 CRUD 与流式 BSON 恢复；Redis 跨库传输与备份还原；MongoDB / SQL Server / Oracle 自定义 PEM 与 MySQL / MariaDB / Redis mTLS。
- 3.2-5 桌面长尾体验：连接侧栏嵌套分组/置顶/拼音搜索/外部客户端导入；SQL 编辑器 Vim 模式、参数化 SQL、CTE 未使用列淡化、多结果对比；表设计器触发器页签/包含列/过滤条件/分区表；备份调度 IANA 时区与关应用后独立 worker。
- 3.2-6 维护债务：`vendor/oracle-rs` 上游 `deprecated` 编译警告（1 条）；剩余 54 个基线大文件继续拆解。
- 语句超时覆盖边界（P3 记录）：`StatementTimeout` 当前覆盖 `db_execute_query` 单语句（读 Cancel / 写 Detach / DDL Unlimited）、`db_explain_query` 与 MongoDB 只读操作；不覆盖原生多结果集 `db_execute_multi_result` 与手动事务会话 `db_execute_in_transaction`（`oxihelm-db::multi_query`），以及数据导入、数据传输、SQL 转储等由取消标志控制的长任务；已在 `crates/oxihelm-core/src/statement_timeout.rs` 模块文档明确标注。

### 5.3 复审修复回执（Neno Request Changes，P0/P1/P2/P3 全量闭环）

1. **P0 MySQL 文本列误判为二进制**：`mysql_export.rs` 改用 `character_set() == 63`（MYSQL_BINARY_CHARSET）判定，仅 GEOMETRY 或二进制字符集的 BLOB/STRING/VAR_STRING/VARCHAR 返回 `ExportCell::Bytes`，TEXT/LONGTEXT 与 `VARCHAR ... COLLATE utf8mb4_bin` 按文本处理；补单元测试与 MySQL 作源端的传输 + Excel 导出实库回归 `(实测)`。
2. **P1 MySQL/MariaDB/SQL Server autoCreate 有界类型**：`map_structure_for_target` 对主键、非主键索引列、外键列（含自引用引用列）与带字面量默认值的列按方言收窄为 VARCHAR(255)/VARBINARY(255) 或 NVARCHAR(450)/VARBINARY(450)；MySQL JSON 跳过字面量默认值与相关索引/外键；`CURRENT_DATE`/`CURRENT_TIME` 仅 SQLite/PG 原样、MySQL/MariaDB 输出带括号表达式默认值、SQL Server 跳过 `(实测：单测 + MySQL 8.4 实库)`。
3. **P1 设置页超时保存错误被吞**：`updateDesktopSetting` 失败分支调用 `onNotify` 并透传 `desktopError` 给 `QueryTimeoutSection` 在区块内展示；补组件与 e2e 失败用例 `(实测)`。
4. **P1 autoCreate 命名冲突 / PG schema 外键 / 同批父子表**：索引与外键约束名统一 `{table}__{name}`（超方言长度上限截断 + FNV-1a 哈希）；`normalize_fk_ref_table` 将 PG 源 `public.orgs` 对非 PG 目标去 schema、PG 自引用改写为目标表名；`run_transfer` 规划时把同批先前目标表纳入外键可用集合 `(实测：单测 + PostgreSQL 18.6 / MySQL 8.4 实库)`。
5. **P2 桌面批大小与摘要文案**：`DataTransferModal` 每批行数默认 `null`（自动，后端按引擎默认 1000/200）；`buildRunnerPlanSummary` 的 COPY/字节自适应提要与 autoCreate 解耦且仅按目标引擎与模式显示（PG Upsert 不提示 COPY） `(实测：Vitest)`。
6. **P2 超时区块文案**：明确桌面设置仅写 `desktop-settings.json`，CLI/MCP 需各自通过参数或环境变量配置 `(实测：Vitest)`。
7. **P2 极小小数解析**：`parseTimeoutSeconds` 对 `seconds > 0 && ms === 0` 拒绝（提示不小于 0.001 秒） `(实测：Vitest)`。
8. **P2 MySQL 切批复杂度**：`build_mysql_insert_chunks` 单趟逐行格式化并按已序列化字节累加切批，不再整条构造后二分重算 `(实测：单测 + MySQL 8.4 实库 3 批)`。
9. **P3 过期注释**：`sql_build_auto_create_tests.rs` 注释更正为内联外键 `(实测)`。
10. **P3 超时覆盖边界**：`statement_timeout.rs` 模块文档与本节明确 `db_execute_query`/`db_explain_query`/Mongo 只读已覆盖，原生多结果集、手动事务会话与导入/传输/转储长任务不覆盖，留待后续接线。

---

## 六、迭代 F 修复记录（2027-01-01，3.2 中优先级：能力代差 / 桌面体验 / 维护债务）

> 本节为第二轮报告 3.2 中优先级条目的补齐回执；标注约定沿用 `(实测)` / `(未验证)`。

### 6.1 已修复并实测

| 报告条目 | 修复内容 | 实证 |
| :--- | :--- | :--- |
| 3.2-4 Oracle 索引 / 外键 / DDL 恒空 | 新增 `oracle_structure.rs`：`ALL_INDEXES`/`ALL_IND_COLUMNS`、`ALL_CONSTRAINTS`/`ALL_CONS_COLUMNS`（含 `DELETE_RULE`）绑定变量查询与解析；列查询补齐长度/精度/小数位/字符长度并本地合成 `CREATE TABLE` DDL（含非主键索引与外键 `ALTER TABLE`）；`fetch_table_structure` 全量填充 `indexes`/`foreign_keys`/`ddl` | `(实测)` 单测 `oracle_structure::tests`（参数化绑定位、索引/外键解析、DDL 合成）；`(未验证)` 无 Oracle 实例实库回归 |
| 3.2-4 `list_database_objects` 缺定义/所属表且静默吞错 | 新增 `oracle_objects.rs`：`ALL_SOURCE` 拼接函数/过程/触发器定义（单对象 256 KB 上限）、`ALL_TRIGGERS` 取触发器 `parent_table`、`ALL_SEQUENCES` 合成 `CREATE SEQUENCE`；所有查询错误显式上抛不再吞错 | `(实测)` 单测 `oracle_objects::tests`；`(未验证)` 无 Oracle 实库 |
| 3.2-4 Oracle `explain`/`sessions`/`killSession`/`transactions`/`multiResult` 全 `false` | 新增 `oracle_diagnostics.rs`：`EXPLAIN PLAN` + `PLAN_TABLE` 结构化执行计划树（全表扫描/高估行数告警）；`V$SESSION` 活跃会话解析与 `ALTER SYSTEM KILL SESSION 'SID,SERIAL#' IMMEDIATE`（严格 `SID,SERIAL#` 校验，拒绝 `query_only`）；多结果集按词法切分顺序执行与 `TxBackend::Oracle` 手动事务；能力清单对应位翻转为 `true` | `(实测)` 单测 `oracle_diagnostics::tests`、`session_kill` Oracle 用例、`multi_query`/`dialect` 断言；`(未验证)` 无 Oracle 实库 |
| 3.2-4 SQL Server 多结果 / 手动事务 / EXPLAIN / tableRestore / 自定义 PEM 全 `false` | 新增 `multi_query_mssql.rs` 复用同一次 TDS token 流归集多结果、`TxBackend::Mssql` 手动事务；`diagnostics_sqlserver.rs` 执行 `SET SHOWPLAN_ALL ON` 并解析计划树；`sql_import_tx.rs` 方言保存点（`SAVE TRANSACTION`/`ROLLBACK TRANSACTION`）与事务化放弃导入；按表恢复启用（方括号标识符与 `SET IDENTITY_INSERT` 分类测试）；`sqlserver_tls.rs` + 本地 `tiberius` 补丁支持内存 CA PEM 与 mTLS（PKCS#8） | `(实测)` 单测 `multi_query_mssql`、`diagnostics_sqlserver`、`sqlserver_tls`、`sql_import_tx`、`table_restore::tests::sqlserver_dump_filter_keeps_bracket_identifiers_and_identity_insert`、vendor tiberius 77 passed；`(未验证)` 无 SQL Server 实例实库回归 |
| 3.2-4 自定义 PEM / mTLS 缺口 | 新增 `tls_pem.rs` 统一读取与成对校验（只填一半明确报错）；Redis 启用 mTLS（`ClientTlsConfig`）；MongoDB 通过 `mongo_tls.rs` 支持自定义 CA 与 mTLS（进程私有临时目录、Unix 0600、连接失效/锁库清理）；Oracle 经本地 `oracle-rs` 内存 PEM 补丁支持 CA + mTLS；MySQL/MariaDB 仍仅支持自定义 CA（`mysql_async` native-tls 身份仅接受 PKCS#12，未切换 TLS 后端） | `(实测)` 单测 `tls_pem`、`pool_redis`、`mongo_tls`、`oracle_tls`、`sqlserver_tls`（含非法 PEM / 半对身份拒绝）；`(未验证)` 无 mTLS 服务端实库握手 |
| 3.2-5 连接侧栏置顶 / 嵌套分组 / 拼音首字母搜索 | 新增 `connectionSidebarModel.ts` + `ConnectionSidebarCard.tsx` + `ConnectionGroupSection.tsx`：置顶连接、嵌套分组（新建根/子分组、移动连接、折叠、删除分组不删连接）、基于 ICU 拼音排序边界的首字母搜索（零新增依赖），`localStorage` 持久化并清洗坏数据/分组环 | `(实测)` Vitest `connectionSidebarModel.test.ts` 5 项、`ConnectionSidebar.test.tsx` 5 项 |
| 3.2-5 SQL 编辑器 ClickHouse 方言 / Vim / 参数化 SQL / CTE 未使用列淡化 | 新增 `sqlDialects.ts`（ClickHouse 专属关键字/类型/函数/反引号+双引号/`#` 注释，替代 `StandardSQL`）、`sqlParams.ts`（`:name` 提取与方言安全替换，跳过字符串/注释/`::`/`:=`，支持 NULL）、`sqlCteColumns.ts`（保守启发式 CTE 未使用列淡化，CodeMirror 装饰）；`@replit/codemirror-vim` 离线打包并接入 Vim 切换（本地持久化） | `(实测)` Vitest `sqlEditorEnhancements.test.ts` 7 项、`sqlCodeMirrorEnhancements.test.tsx`、`capabilityManifestUi.test.tsx`；`pnpm verify:fast` PASS |
| 3.2-5 备份调度 IANA 时区 | `backup_schedule.rs` 支持 IANA 时区（复用依赖树已有纯 Rust `jiff` 捆绑 tzdb，处理夏令时前跳缺失后移 1 小时与回拨重复取较早一次，结果严格晚于当前时刻），兼容 UTC 固定偏移；前端 `backupScheduleUi.ts` 接受 IANA 形态并保留错误提示 | `(实测)` 单测 `schedule_iana_timezone_handles_dst_transitions_and_rejects_unknown`（Asia/Shanghai、Europe/Berlin 春跳/秋回拨、America/New_York 周调度、非法时区拒绝）与 Vitest `backupScheduleUi.test.ts`、`dbBackupModal.test.tsx` |
| 3.2-6 `vendor/oracle-rs` 弃用告警 | 本地补丁改用 `ClientConfig::builder_with_provider(ring::default_provider())` 并局部 `#[allow(deprecated)]` 注明 rustls 0.23.48+ 弃用原因 | `(实测)` `cargo check -p oracle-rs` 零告警 |
| 3.2-6 基线大文件拆解 | `sql_io.rs` 596 行退出 600 行基线；拆出 `diagnostics_sqlite.rs` / `diagnostics_sqlserver.rs` / `multi_query_mssql.rs` / `sql_import_tx.rs` / `sqlserver_tls.rs` / `mongo_tls.rs` / `pool_redis.rs` / `tls_pem.rs` / `oracle_structure.rs` / `oracle_objects.rs` / `oracle_diagnostics.rs` / `oracle_tls.rs`；基线条目 54 → 53（`diagnostics.rs` 1081→906、`sqlserver.rs` 941→924、`mongodb_driver.rs` 734→716、`DevWorkbench.tsx` 3414→3412 行锁定上限下调） | `(实测)` `pnpm verify:guard` PASS（基线跟踪 53 个大文件，违规 0） |
| 3.2-5 关应用后独立 worker | 维持不跟进：与零知识保险库边界冲突（凭据仅在解锁态内存可用），按报告既有约束记录 | `(实测)` 设计原则第 3 节与报告 3.2-5 原文 |

### 6.1.1 复审修复回执（Neno Request Changes，2027-01-01）

1. **P1 SQL Server SQL Batch**：`multi_query_mssql::{execute_mssql_multi, exec_control}` 改用 `client.simple_query`（TDS SQL Batch），避免 `sp_executesql` RPC 子作用域导致 `SET IDENTITY_INSERT ... ON`、`USE`、`#temp` 立即失效；按表恢复与事务化导入的会话状态在真库保持一致 `(实测：源码与单测；真库未复测，无 SQL Server 实例)`。
2. **P1 Oracle STATEMENT_ID**：`explain_statement_id` 生成 `OXH_<pid hex>_<低 48 位纳秒 hex>`，最长 25 字符 ≤ `VARCHAR2(30)`，并补边界单测（pid=u32::MAX、nanos=u128::MAX） `(实测)`。
3. **P1 Oracle DDL 约束顺序**：`build_create_table_ddl` 先 `DEFAULT` 后 `NOT NULL`，补 `FLAG NUMBER(1) DEFAULT 0 NOT NULL` 共存单测 `(实测)`。
4. **P1 Redis TLS 回归**：`effective_ssl_plan` 第二参数恢复为 `custom_ca.is_some()`；`redis_ssl_transport` 恢复 `Opportunistic { use_custom_ca: false } → insecure=true`；仅 `Opportunistic` 且未配置任何自定义 PEM 时允许明文降级，补策略矩阵单测 `(实测)`。
5. **P1 MongoDB TLS 临时文件与后端一致性**：源码核实 `Client::with_options → Topology::new → ConnectionEstablisher::new → TlsConfig::new` 构造期同步读取 PEM；改为 RAII 守卫 `MongoTlsFiles`（Drop 删除文件与专属空目录；Unix `DirBuilderExt::mode(0o700)` / `OpenOptionsExt::mode(0o600)` 原子创建）；预校验改用 `rustls-pemfile`（与 mongodb rustls 运行时同口径，接受 ECDSA/RSA PKCS#8）；移除全局注册表与锁库清理依赖；新增 `#[tokio::test]` 证明构造期同步读取 + 守卫释放即清理 `(实测)`。
6. **P2 Oracle 会话活跃判定**：改用 `V$SESSION.STATUS`（`ACTIVE/INACTIVE`），单测 mock `STATUS=ACTIVE + STATE=WAITING` `(实测)`。
7. **P2 Oracle SSL 模式对齐**：`oracle_tls::build_oracle_tls_config` 返回 `Option<TlsConfig>`：`Disabled` 忽略 PEM；`Preferred` 仅配置自定义 PEM 时启用 TLS；`Required` 无 CA 时 `danger_accept_invalid_certs()`（本地 `oracle-rs` 补丁新增 `NoCertificateVerification` 使 `verify_server=false` 真正生效）；补 4 模式矩阵单测 `(实测)`。
8. **P2 tiberius CA bundle 切片**：`split_cert_blocks` 从 `BEGIN CERTIFICATE` 切到 `END CERTIFICATE`，剥离前导注释/空行；vendor 单测 78 passed `(实测)`。
9. **P2 参数化 SQL 方言词法**：数值字面量不加引号；反斜杠转义与 `#` 注释仅 MySQL 家族；`SqlEditorPanel` 传入 `connection.kind`；补 PG 反斜杠字面量、`#>>` JSON 操作符、MySQL `#` 注释与数值/LIMIT 单测 `(实测)`。
10. **P2 CTE 淡化三处修复**：多行/Tab `AS` 别名偏移反推、正则 `i` 标志、非限定列引用识别；补 `multiline` / `MyCte` / `SELECT c.id, name FROM c` 单测 `(实测)`。
11. **P3 打磨**：侧栏操作栏 `group-focus-within` 与 `text-2xs`；分组深度上限隐藏 `+`、创建反馈（空名称/重复/超深）；搜索隐藏空分组并强制展开命中分组；修正 `backupScheduleUi` 注释；Oracle 计划合并保留 `ACCESS_PREDICATES AND FILTER_PREDICATES`；外键读取 `rc.OWNER` 并跨 Schema 生成正确 DDL；Oracle 首关键字跳过前导注释 `(实测：Vitest / db 单测)`。

### 6.2 本轮未落地（留待后续迭代）

- 3.2-4 NoSQL 深度能力：MongoDB 集合管理、批量文档 CRUD 与流式 BSON 恢复；Redis 跨库传输与备份还原。
- 3.2-4 MySQL / MariaDB mTLS（需 PKCS#12 客户端身份或调整 TLS 后端与信任库策略）；Oracle 数据导入 / 表设计器 / 传输目标端；运行时 TLS 构建仍按驱动分散（仅 PEM 读取与配对校验收敛到 `tls_pem.rs`）。
- 3.2-5 桌面长尾：外部客户端（Navicat / DBeaver / DataGrip）配置导入；多结果集对比；表设计器触发器页签、索引包含列/过滤条件、分区表。
- 3.2-6 剩余 53 个基线大文件继续拆解。
- **未验证范围**：Oracle 与 SQL Server 无可用实例，全部为源码 + 单元测试验证；mTLS 仅离线构建与非法 PEM 拒绝测试，未对真实 mTLS 服务端握手。

### 6.3 本轮验证命令与结果（均为实测）

1. `pnpm verify:guard` → **PASS**：IPC 193/193；上帝文件违规 0（基线 53 条）；卫生红线 0；零 `aws-lc-rs`/`cmake`；清单同步；方言单一实现。
2. `pnpm verify:fast` → **PASS (68.28s)**：护栏 + Biome Lint + TypeScript + Vitest（84 文件 / 489 用例）。
3. `cargo clippy -p oxihelm-db -p oxihelm-core --all-targets --offline -- -D warnings` → **PASS**。
4. `cargo test --manifest-path vendor/tiberius/Cargo.toml --lib --offline` → **77 passed**。
5. `cargo check -p oracle-rs` → **PASS，0 告警**。
6. `cargo tree -p oxihelm-core --offline -i aws-lc-rs` / `-i cmake` → 无匹配。
7. `cargo test --workspace --exclude oxihelm-desktop --offline --no-fail-fast` → **全部测试二进制通过**（含 `oxihelm-db` 223 项、`oxihelm-cli` e2e 6 项、`oxihelm-mcp` / `oxihelm-core` / `oxihelm-types` 等；0 failed）。
8. 本地 Docker 实库回归（`cargo test -p oxihelm-core --test live_env_suite --offline -- --ignored --test-threads=1`）：`live_mysql_full_flow`（MySQL 8.4）、`live_postgres_full_flow`（PostgreSQL 18）、`live_redis_full_flow`（Redis 8）均 **ok**。

---

## 七、迭代 G 修复记录（2027-01-02，3.2 剩余项清零）

> 本节为迭代 F 6.2 所列 3.2 剩余项的修复回执；标注约定沿用 `(实测)` / `(未验证)`。

### 7.1 已修复并实测

| 报告条目 | 修复内容 | 实证 |
| :--- | :--- | :--- |
| 3.2-4 MySQL / MariaDB mTLS 与运行时 TLS 收敛 | `mysql_async` 切至纯 Rust `rustls-tls + ring`（`ClientIdentity` 直接接受 PEM 客户端证书/私钥）；新增 `tls_policy.rs` 统一 `SslPlan`（明文/Opportunistic/强制 TLS、`verifies_server`、`uses_custom_ca`）与 `TlsMaterial`（PEM 读取 + 成对校验），MySQL / Redis / PostgreSQL / ClickHouse / MongoDB / SQL Server / Oracle 共用；MySQL/MariaDB `sslClientCertPem` 能力置 `true` | `(实测)` 单测 `tls_policy`/`pool_tests`；本地 MySQL 8.4 真机 `live_mysql_mtls_pem_handshake`：`REQUIRE X509` 用户不带证书被拒、携带 PEM 客户端证书/私钥握手成功（8.4.13，15 ms）；`Cargo.lock` 753 包零 `aws-lc-rs`/`cmake` |
| 3.2-4 Oracle 数据导入 / 表设计器 / 传输目标端 | `oracle_driver::execute_batch_tx`（单连接顺序执行 + 失败 `ROLLBACK`）；SQL 导入与数据导入接入 Oracle 事务会话 + 行级 `SAVEPOINT`（无独立 RELEASE）；传输目标端放开 Oracle append/replace（拒绝 Upsert），自动建表补齐 Oracle 类型/有界约束类型/内联外键索引/30 字节标识符限长，显式目标 Schema 归一化 `OWNER.TABLE`；表设计器新增 Oracle 方言（IDENTITY、`MODIFY (...)`、`ADD (...)`、`COMMENT ON COLUMN`，外键 `ON UPDATE`/`SET DEFAULT` 显式阻断）；`dataImport`/`tableDesignerAlter` 能力置 `true` | `(实测)` core 传输纯函数/自动建表 35 项单测、`ddlBuilderIterG` 5 项 Vitest、capability 单测；`(未验证)` 无 Oracle 实例，未做实库 |
| 3.2-4 MongoDB 集合管理 / 批量文档 CRUD / 流式 BSON 恢复 | 新增 `mongo_crud`（db + core）：集合 create/drop/rename（`renameCollection` + `dropTarget`）、`insert_many`（JSON 数组、5000 上限）、`update_many`（非空筛选 + 更新操作符强制）、`delete_many`（非空筛选强制）、`.bson`/`.bson.gz` 流式恢复（逐文档读取、批写 `insert_many`、`dropBefore` 升格 L2、坏文件先校验不误删、进度/取消）；8 个 Tauri IPC + MongoDB 面板集合/批量工具区；全部经服务端风控复核 | `(实测)` 单测 `mongo_crud` 6 项 + Mongo 8.0 真机 `live_mongo_crud_and_bson_restore_flow`（新建集合、批量插入/更新/删除、空筛选与替换式更新拒绝、重命名、`.bson` 3 条与 `.bson.gz` dropBefore 2 条恢复、清理全通过）；`mongoCrudUi` 5 项 Vitest |
| 3.2-4 Redis 跨库传输与备份还原 | 新增 `redis_backup.rs` / `redis_transfer.rs`：`SCAN` + 管道批量 `PTTL`/`DUMP` → 逐行 Base64 JSON（`.part` 原子重命名）；`RESTORE [REPLACE]` 流式还原；跨逻辑库/跨实例迁移（覆盖/跳过 `BUSYKEY`/迁移后 `DEL` 源键）；毫秒 TTL 保留；核心 L2 风控（删除源键且源端生产按源端语境）、取消与进度；Redis 面板「备份/迁移」弹窗 | `(实测)` 单测 4 项 + Redis 8.10 真机 `live_redis_backup_restore_transfer_flow`（备份 4 键 → db1 还原 4 键且 TTL/hash/zset 保留 → db1→db2 迁移 4 键 → db2→db3 迁移+删源键，冲突键跳过 4/1） |
| 3.2-5 外部客户端（Navicat / DBeaver / DataGrip）配置导入 | 新增 `connection_import.rs` + `connection_import_parse.rs` + `connection_import_formats.rs`：解析 Navicat `.ncx`（嵌套 `<Connection>`/`<Connections>`）、DBeaver `data-sources.json`（provider/configuration/JDBC URL）、DataGrip `dataSources.xml`（driver-ref/jdbc-url/user-name）；忽略且不序列化任何密码字段；去重、重名编号、默认端口补齐；Tauri 2 IPC + 连接侧栏导入预览弹窗 | `(实测)` core 5 项单测（三格式解析、密码不泄漏断言、未知/缺失文件报错、保险库写入无密码连接与重名编号）；`(未验证)` 未用真实客户端导出的超大/异构配置实机点测（夹具覆盖常见结构） |
| 3.2-5 多结果集对比 | 新增 `resultCompare.ts`（按行序或公共键列对齐、对象值稳定比较、列并集、逐单元格差异与汇总、maxRows 截断仅影响展示）；`ResultCompareLauncher` 挂载结果区（≥2 个结果集时出现） | `(实测)` Vitest `resultCompare.test.ts` 6 项 |
| 3.2-5 表设计器触发器页签 / 索引 INCLUDE 与过滤条件 / 分区表 | 新增 `triggers.rs` + `db_list_triggers` IPC + `TableDesignerTriggersTab`（PG/MySQL/SQLite/SQL Server/Oracle 触发器元数据、复制定义、`DROP TRIGGER` 走风控）；`DbIndexMeta` 增加 `includeColumns`/`filter` 并由 PG/MSSQL/SQLite 真实读取填充，DDL 生成 `INCLUDE`/`WHERE` 并按方言阻断；新建表支持 HASH/KEY/RANGE/LIST 分区（MySQL/MariaDB/Oracle/PG，PG HASH 自动派生分区子表）；表设计器拆分为字段/索引/外键/分区/触发器组件 | `(实测)` Rust SQLite 真库触发器（2 个）与部分索引 `WHERE` 元数据测试；Vitest `ddlBuilderIterG` 5 项、`tableDesignerModal` 5 项；`(未验证)` PG/MySQL/SQL Server/Oracle 触发器元数据与 PG/MSSQL 索引 include/filter 实库读取未连线复测（编译 + 纯函数/单测） |
| 3.2-6 剩余基线大文件拆解 | 内联测试外移 `src/tests/`（mysql/sqlserver/mongodb_driver/oracle_driver/mongo_crud/redis_backup）；新增 `tls_policy.rs`/`postgres_meta.rs`/`redis_transfer.rs`/`triggers.rs`/`vault_admin.rs`/`connection_import*.rs`/`db_structure.rs`/`db_triggers.rs` 与表设计器页签组件；`TableDesignerModal.tsx` 757→442、`oxihelm-types/src/db.rs` 616→565、`ErDiagramModal.tsx`(579) 移出基线，基线条目 53→50，并下调 `postgres.rs`/`sqlserver.rs`/`mysql.rs`/`mongodb_driver.rs`/`oxihelm-core/src/lib.rs` 锁定上限 | `(实测)` `pnpm verify:guard` PASS（违规 0，基线跟踪 50 项） |

### 7.2 本轮未落地与未验证边界

- **Oracle / SQL Server 实库**：仍无可用实例，Oracle 数据导入/表设计器/传输目标与 SQL Server 触发器/索引 include·filter 读取仅源码 + 单测 + 编译验证 `(未验证)`；
- **触发器元数据**：仅 SQLite 做了真库验证，PostgreSQL / MySQL / SQL Server / Oracle 触发器查询为源码 + 纯函数单测 `(未验证)`；
- **PG / SQL Server 索引 include/filter 实库读取**：SQL 已按系统目录字段编写，未在实库比对结果 `(未验证)`；
- **mTLS 真机握手**：仅 MySQL 8.4（rustls + PEM）完成真机 `REQUIRE X509` 正反握手实测；PostgreSQL / Redis / ClickHouse / MongoDB / SQL Server / Oracle 仍为单测级 PEM 校验 `(实测/未验证)`；
- **剩余基线大文件**：仍有 50 个基线内历史大文件（`DevWorkbench.tsx` 3412 行、`oxihelm-core/src/lib.rs` 1951 行等），后续迭代继续拆解；
- **CLI / MCP**：MongoDB 集合/批量/BSON 恢复、Redis 备份还原迁移、外部连接导入与触发器查询本轮以桌面端 + Headless Core 方法落地，未新增 CLI/MCP 子命令或工具。

### 7.3 本轮验证命令与结果（均为实测）

1. `pnpm verify:guard` → **PASS**：IPC 208/208 双向对齐；上帝文件违规 0（基线 50 条）；卫生红线 0；零 `aws-lc-rs`/`cmake`；清单同步；方言单一实现。
2. `pnpm verify:full` → **PASS**：护栏 + Biome Lint + TypeScript + Vitest + `cargo fmt --check` + `cargo clippy --workspace --all-targets -- -D warnings` + Rust workspace 测试 + `vendor/tiberius` 测试/文档示例 + `pnpm build` 全绿。
3. 本地 Docker 实库回归（`cargo test -p oxihelm-core --test live_env_suite --offline -- --ignored --test-threads=1`）：
   `live_redis_backup_restore_transfer_flow`（Redis 8.10）、`live_mongo_crud_and_bson_restore_flow`（MongoDB 8.0）、`live_mysql_mtls_pem_handshake`（MySQL 8.4 `REQUIRE X509`）均 **ok**。

### 7.4 复审修复回执（Neno Request Changes：8 P1 + 7 P2 + 4 P3，2027-01-02）

**P1 阻断**
1. **Redis 迁移只读目标绕过**：`redis_transfer_keys` 在风控前无条件 `ensure_connection_writable(target)`，`delete_source` 时同时校验源连接；补 PROD 源 + 只读目标 / 只读源删除 / 只读还原回归测试 `(实测)`。
2. **外部导入 URL 凭据泄漏**：`source_detail` 统一经 `redact_connection_detail` 脱敏（整体移除 `scheme://user:password@` userinfo，遮蔽 query `?`/`&` 与 SQL Server `;` 参数中的 `password`/pwd/passwd/pass），补 DBeaver/DataGrip 不泄漏断言 `(实测)`。
3. **UTF-8 探测边界 panic**：2048 字节切片先回退至 `is_char_boundary`，补 2048 落在中文字符中间的 Navicat XML 夹具测试 `(实测)`。
4. **Oracle 目标多行 VALUES**：新增 `build_single_row_insert_cells_sql` 逐行生成单条 INSERT，经 `BatchPayload::SqlBatch` 交给 `execute_sql_batch_tx` 同事务顺序执行并单次 COMMIT；补单行语句纯函数测试 `(实测)`。
5. **Oracle autoCreate 外键 / Schema 限定**：Oracle 外键省略 `ON UPDATE` 与 `RESTRICT`/`NO ACTION`（仅保留 `CASCADE`/`SET NULL`）；`normalize_fk_ref_table` 在显式目标 Schema 时保留 / 补齐 `OWNER.` 前缀（外键引用与自引用），补 Oracle 自动建表与外键/索引限定测试 `(实测)`。
6. **PostgreSQL 分区 DDL**：HASH 子表名先拼 `${table}_p${i}` 再 `ddlTableIdent` 引用（`orders_p0`）；抽取 `partitionStrategiesFor` 支持矩阵与 DDL 单测 `(实测)`。
7. **触发器元数据**：SQL Server 改用 `tr.is_instead_of_trigger`；Oracle 按 `oracle_trigger_timing` 拆出 timing / `FOR EACH ROW`，无 owner 时不再伪造 `CURRENT_USER`；MySQL 保留 schema 大小写，标识符校验放行连字符/中文（仅拒绝空值、控制字符与首尾点号）；补 timing/白名单/SQLite 真库测试 `(实测)`。
8. **Oracle 修改列 DDL**：仅 `nullableChanged` 时输出 `NULL`/`NOT NULL`；清空默认值输出 `DEFAULT NULL`；`autoIncrementChanged` 输出阻断警告；补四类变更 Vitest `(实测)`。

**P2 建议**
1. MySQL Preferred 配置 mTLS（无 CA）时 `should_fallback_to_plaintext` 以 `has_custom_pem` 阻断明文降级 `(实测)`。
2. Redis 备份在重命名前显式 `BufWriter::flush()` 并上抛刷盘错误、清理 `.part` `(实测：Redis 8.10 实库回归)`。
3. Navicat 解析支持 `ConnType` / `ConnectionName`，嵌套连接优先真实内层名称，隔离 `<Connections>` / `<SSH>` 子块避免误读 `Host` `(实测)`。
4. `RedisDataIoModal` 按页签区分实际写入连接：还原使用当前 `connection` 的只读状态与风控语境，迁移 `deleteSource` 校验源连接只读并禁用提交；补组件回归测试 `(实测)`。
5. 表设计器 INCLUDE 包含列输入改为本地文本草稿（敲逗号不丢），续写解析为列数组；补组件测试 `(实测)`。
6. `compareResultSets` 新增 `onlyDiff` 在截断前过滤并返回 `totalRows`；对比弹窗截断提示改用准确总行数并补 `tabular-nums`，补纯函数测试 `(实测)`。
7. 表设计器 Oracle 外键 `ON DELETE RESTRICT` / `NO ACTION` 显式阻断；`DROP TRIGGER` 对 MySQL 限定库、SQL Server 限定 Schema、Oracle 限定 Owner `(实测：Vitest)`。

**P3 顺手**
- 新增 Redis / MongoDB 核心方法连接类型校验（补测试）；BSON 恢复文件读取/gzip 解压移入阻塞线程池、空文件 `dropBefore` 删除错误不再吞掉并拆出 `mongo_restore.rs`（保 600 行门禁）；MySQL/HTTP/Redis/SQL Server 在 `Disabled` 模式统一忽略半对 PEM（`TlsMaterial::load_for_mode`）；Oracle 批量事务回滚路径补齐 `conn.close().await`；对比弹窗总行数/tabular-nums；触发器页签对只读连接禁用删除按钮。

