# OxiHelm v0.2.1 vs 开源 DBX v0.6.86：数据库实现偏差审计与差异优化方案

> **审计日期**：2026-12-31  
> **OxiHelm 基线**：`v0.2.1`（`99a0306`）｜ `pnpm verify:guard` 实测：IPC `183/183` 双向对齐、扫描 `270` 个源码文件、上帝文件基线 `60` 个（违规 `0`）、卫生红线 `0` `(实测)`  
> **DBX 基线**：[`t8y2/dbx`](https://github.com/t8y2/dbx) `main`（`v0.6.86`，2026-12-29 发布，最新推送 `2026-12-31T09:07:12Z`，35.5k★，Apache-2.0，全仓 9,992 文件）`(实测)`  
> **历史对照**：[`docs/DBX_GAP_ANALYSIS.md`](DBX_GAP_ANALYSIS.md)（v0.2.0 盘点与 P0–P2 初轮落地记录）  
> **标注约定**：`(实测)` = 直接读取源码/锁文件/GitHub 原文或运行命令确认；`(推断)` = 基于代码机制推导的运行期影响（未连真实目标库复测，需在修复时补实库回归）。

---

## 一、总览结论（先说人话）

经过 `v0.2.1` 连续落地 P0 / P1 / P2 之后，OxiHelm 的**功能清单已经跟 DBX 很接近了，但真正落到源码层面的“可靠度、一致性、安全闭环和交互深度”，还有明显偏差**。简单讲，这次复盘不是“又少几个菜单”，而是抓出了四类更要命的问题：

1. **有功能、但会静默丢数据或假通（最优先修）**：
   - Excel 导出宣称支持 100 万级行，实际经 `db_execute_query` 被硬截断在 **2000 行**，而且按钮被藏在 EXPLAIN 条件栏里、报错还被 `catch {}` 吞掉 `(实测)`；
   - PostgreSQL 原生多结果把 SQL **`NULL` 静默转成空字符串 `""`**，且全列转字符串 `(实测)`；
   - SQL 转储把二进制 `<BINARY/BLOB ...>` **静默写成 `NULL`**，分页写死 `LIMIT/OFFSET`（SQL Server / Oracle 必崩）`(实测)`；
   - Oracle 元数据查询存在 **SQL 注入风险**、把视图误标为 `TABLE`、主键恒为 `false` `(实测)`；
   - 自定义 SSL PEM 输入框对 8 种库全量展示，但 **ClickHouse / SQL Server / MongoDB / Oracle 根本没读 PEM** `(实测)`；
   - 对象浏览器挂载时没传 `structures` 导致表详情常空；表设计器对 ClickHouse / SQL Server 改列静默丢弃且无告警 `(实测)`。
2. **风控与只读存在可绕过缺口**：
   - SQL 解析器固定 `GenericDialect`，`pg_terminate_backend (`（括号前加空格）可绕过 L2 降为 L0，未解析 SQL 黑名单用带尾空格的 `"DROP "` 可被换行/Tab/注释绕过 `(实测)`；
   - `db_import_sql` 与 `db_import_data_file` 仅送检伪命令，不扫描 `.sql` 文件内容，`Replace` 覆写仍送 `INSERT INTO` `(实测)`；
   - `MultiResultAndTxPanel` 硬编码 `env: "dev"`、`targetName: "当前数据库"` 且自造简易弹窗，绕开了 `RiskConfirmModal`；`db_begin_transaction` 漏调只读连接拦截；锁定保险库/退出时未回收 `TX_SESSIONS` 与 `local_file_query::SESSION_STORE` `(实测)`。
3. **深度与 DBX `v0.6.86` 仍有代差**：
   - 差距集中在：对象树表下子节点与树内搜索/过滤、连接池统一化与查询超时模型（读取消/写分离/DDL 不限时）、数据网格动态行高/列宽/冻结/TSV 粘贴/高级复制、数据传输下沉 Rust 流式执行（避免前端中转与连弹 10 次风控窗）、定时备份的一致性快照与常驻 worker、三端（桌面 / `oxh` CLI / `oxihelm-mcp`）同源性 `(实测)`。
4. **DBX 也有明显短板，OxiHelm 绝不该盲目照搬**：
   - DBX 宣传 “100+ 数据库”（文档列表 106 项），实际驱动 manifest 为 **89 个**，其中 **50/89（56.2%）依赖独立 Java/Agent**，离线包高达 **690–704 MB/平台**，桌面离线包 **321.3 MB**，并持续遇到杀软拦截与损坏 Java 回退 `(实测)`；
   - DBX 的 `dbx-web` 暴露 **861 个路由**，`Secure` Cookie 默认关闭、默认无显式 CORS/CSRF 中间件，且便携版/Docker 默认把 `secret.key` 与数据库同卷存放 `(实测)`。
   - 因此 OxiHelm 的正确策略是：**守住 5–8 MB 纯 Rust、零 JRE/OpenSSL/CMake、零知识保险库与统一风控优势，把已有 8 种核心引擎和现有功能做深、做真、做安全，而不是去拼驱动数量或自托管 Web 面**。

---

## 二、DBX v0.6.86 一手架构与规模基准（去营销口径）

| 维度 | OxiHelm `v0.2.1` | DBX `v0.6.86` | 关键差异与实测依据 |
| :--- | :--- | :--- | :--- |
| **驱动真实规模** | 7 个常用原生驱动 + 1 个实验性 Oracle（共 8）`(实测)` | manifest **89** 个驱动（文档展示 106 项为变体/别名）：`agent` 50 / `native` 34 / `external` 3 / `file` 2 `(实测)` | DBX `verified` 跨库传输仅 **5 个**（MySQL/PG/SQLite/SQL Server/Oracle）；向量库仅 `browse` 只读；`sqlExplain` 14/89、`userAdmin` 12/89 `(实测)` |
| **安装包体与依赖** | ~5–8 MB 纯 Rust，无 JRE/OpenSSL/CMake（注：`mongodb` 用 `rustls-tls`，其余驱动用 `native-tls`）`(实测)` | 桌面离线包 **321.3 MB**；`agents-v0.2.181` 离线包 **690–704 MB/平台**（含 JRE 21）`(实测)` | OxiHelm 轻量优势巨大；但需统一内部 `mongodb` 与其余驱动的 TLS 后端关注点 `(实测)` |
| **Workspace 分层** | 核心集中在 `oxihelm-core/src/lib.rs`（3,117 行）、`oxihelm-db` 单 crate、`oxihelm-types` 等 `(实测)` | **27 个 crate**（`dbx-core` 仅编排；拆出 `dbx-drivers`、`dbx-driver-*`、`dbx-sql-*`、`dbx-formats`、`dbx-ai-provider`、`dbx-plugin-runtime`、`dbx-platform`），另 exclude 9 个 vendored fork `(实测)` | DBX 依赖方向由 `scripts/core-architecture.test.mjs` CI 强制守护，但多栈与 vendored 维护成本高 `(实测)` |
| **方言与能力注册** | 标识符转义与方言判断散落在 `ddlBuilder.ts`、`sql_io.rs`、`data_import.rs` 等 **8+** 文件 `(实测)` | `plugins/dialects/*.yaml` 构建期生成 `core_dialects.rs`；前端读 manifest，禁硬编码 `Set<DatabaseType>` `(实测)` | DBX 新增方言不会漏改前端或能力表，OxiHelm 易出现“某引擎静默掉进 MySQL 分支”`(实测)` |
| **安全与凭据** | 零知识保险库（`Argon2id + AES-256-GCM + AAD + zeroize`）+ 三端 `L0/L1/L2` 风控 `(实测)` | `dbxenc1`（AES-256-GCM + AAD）走系统钥匙串，但便携版/Docker 默认 `secret.key` 与 `dbx.db` 同存数据卷；`dbx-web` 861 路由 `(实测)` | OxiHelm 凭据与暴露面模型更强，但 SQL/伪命令/前端弹窗实现细节存在多处绕过漏洞（见 P0-2 / P0-3）`(实测)` |
| **MCP 与 CLI** | `oxh` 仅支持 MySQL/PG/SQLite，`oxihelm-mcp` 拒绝 Oracle，缺 10+ 项核心 DB 能力 `(实测)` | `dbx-mcp` 源码实测 **54** 个 `#[tool]`（stdio + Streamable HTTP），按 manifest 裁剪，含 `McpConfirmPolicy`（`off\|high_risk\|full`）与按分组/库路径限权（#18010）`(实测)` | DBX 的 MCP/CLI 与桌面更同源；OxiHelm 目前“桌面远强于 CLI/MCP” `(实测)` |

---

## 三、OxiHelm 8 种驱动真实能力实测矩阵

> 来源：`crates/oxihelm-db/src/{mysql,postgres,sqlite,redis_driver,mongodb_driver,clickhouse,sqlserver,oracle_driver,pool,multi_query,diagnostics,lib}.rs` `(实测)`。

| 能力 | MySQL / MariaDB | PostgreSQL | SQLite | Redis | MongoDB | ClickHouse | SQL Server | Oracle（实验性） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 列库 / 表 | ✅（默认展开 10 库） | ✅（仅当前库展开表） | ✅（固定 `main`） | 仅 `SCAN`（写死 8 轮，不返游标） | ✅（8 库） | ✅（10 库） | ✅（8 库） | 🟡 `owners.take(20)`；**视图误标 `TABLE`** |
| 扩展对象元数据 | ✅ 函数/过程/触发器/事件（跳过 4 系统库） | ✅ 函数/过程/聚合/窗口/触发器/序列 | 🟡 仅触发器 | ❌ | ❌ `objects:[]` | ❌ `objects:[]` | ❌ `objects:[]` | 🟡 仅名/类型，无源码/`parent_table`，吞错 |
| 列 / 索引 / 外键 | ✅ / ✅ / ✅ | ✅ / ✅ / ✅ | ✅ / ✅ / ✅ | — | 🟡 采样 20 文档 / ✅ / ❌ | ✅ / ✅（跳过索引）/ ❌ | ✅ / ✅ / ✅ | 🟡 列（**PK 恒 `false`**）/ ❌ / ❌ |
| 统计 / DDL | ✅ / `SHOW CREATE` | 估算行数 / 手拼 DDL 缺索引·FK·CHECK | ❌ / `sqlite_master` | — | 估算 / 采样 JSON | `total_rows` / `SHOW CREATE` | ❌ / 手拼 DDL 缺索引·FK | ❌ / `ddl: None` |
| 查询上限 / 取消 | 2000 行 / `KILL QUERY` | 2000 行 / `CancelToken`（**丢 TLS 配置**） | 2000 行 / `InterruptHandle` | 200 键 / 无取消 | 分页 ≤200 / 无取消 | 2000 行 / `KILL QUERY` | 2000 行 / `KILL spid` | 2000 行 / **无取消**（`lib.rs:264` 丢 `query_id`） |
| 连接池 / 自定义 PEM | 池化 / 仅 CA（无 mTLS） | **无池** / CA + PKCS#8 | 本地文件 | 池化 / 仅 CA（无 mTLS） | **无池** / **忽略 PEM** | **无池** / **忽略 PEM** | **无池** / **忽略 PEM** | **无池** / **忽略 PEM** |
| 事务 / 多结果 / 诊断 | ✅ / ✅ / ✅ | ✅ / 🟡 **`NULL→""`** / ✅ | ✅ / 模拟 / ✅ | 无 | 单文档 CRUD / 聚合 / 索引 | 顺序 HTTP 无回滚 / ❌ / 仅查+Kill | ✅ / **混列 BUG** / 仅查+Kill | ❌ / ❌ / ❌ |

---

## 四、分域对比：OxiHelm v0.2.1 vs DBX v0.6.86 偏差明细

| 业务域 | OxiHelm v0.2.1 实测现状 | DBX v0.6.86 实测标准 | 核心偏差 |
| :--- | :--- | :--- | :--- |
| **连接与网络** | 支持 SSH 隧道、4 种 `DbSslMode`、连接色条、`PROD`/只读徽标；`pool.rs:154,311` 把 `Preferred` 等同 `Disabled`，Redis `Disabled` 配 CA 反倒强开 TLS `(实测)` | 按引擎证书校验、多跳/代理、嵌套分组、置顶、拼音首字母搜索（#17166）、从 Navicat/DBeaver/DataGrip 导入、单库表名过滤规则（#17939）`(实测)` | SSL 语义错误 + 4 引擎 PEM 静默忽略；前端缺嵌套分组/置顶/过滤规则/外部连接导入 `(实测)` |
| **对象树与导航** | 库下渲染 7 组并支持只读定义弹窗 (`SchemaTree.tsx:22-28,319-374`)；右键仅库/表/视图 `(实测)` | 库 → Schema → 对象 → **表下字段/索引/外键/触发器**；节点级搜索、固定、拖拽表/列/Schema 进 SQL 编辑器（#18088）、表头按连接色与生产范围着色（#17989）、批量删表错误继续（#18091）`(实测)` | 表下无子节点；搜索只过滤连接卡片不定位树节点 (`DevWorkbench.tsx:498-522`)；无例程/触发器/序列/事件/集合右键；缺跨库复制粘贴、UPDATE/DELETE 模板 `(实测)` |
| **表结构与设计器** | 结构视图 4 区 + DDL；设计器 3 页签 (`columns`/`indexes`/`foreignKeys`)；`TableDesignerModal.tsx:397,417` alter 禁用主键/自增 `(实测)` | 5 标签（含触发器）+ 对象源码改动高亮与保存前 diff（#18095）+ 复制字段同步类型（#17838）+ 索引包含列/过滤条件 + 分区表/统计信息 `(实测)` | `ddlBuilder.ts:253-270,456,518-555` 对 CH/MSSQL 落入 MySQL 语法或静默丢弃改列；缺 DDL 高亮对比与触发器页签；`findTableTriggers` 子串误匹配 (`helpers.ts:365-374`) `(实测)` |
| **SQL 编辑器与查询** | CodeMirror 6 + 历史/片段 + `useBulkColumns`（并发 8/限 200 表）+ 折叠式 `MultiResultAndTxPanel` `(实测)` | 并行多结果标签（#18012）、按连接指令分段执行（#18006）、多结果对比（#17843）、键盘/Ctrl+Click 跳定义（#16709/#18039）、CTE 未使用列淡化（#16923）、SQL 库撤销删除（#17920）、参数化 SQL、Vim 模式、`StatementTimeout::{Cancel,Detach,Unlimited}`、补全含类型/键信息（#17907）`(实测)` | `SqlCodeMirror.tsx:55-68` 方言不全；`useBulkColumns.ts:20-36` 建/改表不刷新缓存；`simpleFormatSql` 正则误改字面量 (`helpers.ts:334-358`)；多结果与主工具栏割裂成两套体验 `(实测)` |
| **数据网格与导出** | 纵向虚拟滚动、行内编辑、可视化 WHERE、单元格抽屉、4 格式行复制、分页栏上限 500；导出 Excel 藏在 EXPLAIN 条件分支 `(实测)` | 双向滚动与自适应体验、列宽/顺序/冻结、悬停预览全文（#17841）、字段已加载数据统计（#16927）、点击列名筛选（#17899）、行内垂直边距（#17881）、TSV 粘贴指定起始列（#16925）、克隆行/测试数据、CSV 公式防护、原文单列无转义、数据修改保存前预览（#16937）`(实测)` | 固定 34px 行高/460px 容器易裁切；列筛选下自动滚动用原始 `rIdx` 错位 (`TableDataGrid.tsx:147-170`)；分页无 `COUNT(*)` 总数却写「共 N 行」；导出缺 TSV/Markdown/独立 XLSX 入口 `(实测)` |
| **导入、传输与备份** | CSV/TSV/JSON/NDJSON/Excel 导入（仅首 Sheet、无编码/SQL 预览）；前端中转数据传输（≤2000 行）；明文 60s 定时器备份 `(实测)` | 导入实测 PG COPY **40k 行/s**、MSSQL Bulk **24k 行/s**、MySQL 自适应批 **10.6k 行/s**；导入前建表/写入 SQL 预览（#16469/#16755）；独立 `transfer_runner`（5 引擎 `verified`）；备份用独立 `backup-worker` + `state.db` + 跨库只读快照事务回滚 + `retention_count` 仅清成功记录 + MySQL 按表恢复 `(实测)` | 传输全前端拼 INSERT、每 200 行弹 1 次风控、MySQL `TRUNCATE` 同批不可回滚；备份用文件选框裁目录、无快照、关应用失效、共享目录误删；Excel 导 2000 行截断；`sql_io.rs` 无编码检测、无快照、二进制变 `NULL` `(实测)` |
| **分析、文档与 NoSQL** | 对象浏览器（只读、未传 `structures`）、文档（Markdown/HTML/DBML，排除视图/例程）、血缘（FK+正则+同名）、ER 图与 Diff（限 80 表，排除视图）、Mongo 聚合/索引、Redis 面板 `(实测)` | 字段血缘组合 FK + 视图源码 + 本地查询历史；数据字典导 HTML/Word（#17487/#17515）；Oracle Data Pump 与过程编译错误跳行（#17488）；Mongo 流式恢复（兼容 100.18.0 + `--objcheck`）；Redis 跨库传输与备份还原 `(实测)` | 对象浏览器空详情；血缘缺视图/历史来源；文档 HTML 仅展示 `<pre>` 源码且串行拉结构；Mongo 聚合未拦 `$function`/`$accumulator` 且硬限 200、无批量写/集合管理/流式恢复；Redis 缺批量删键/改 TTL/Stream/JSON/Slowlog `(实测)` |

---

## 五、P0 必须立刻修的 12 个偏差（安全 / 数据失真 / 假通）

> 遵循 [`design-principles`](../.agents/skills/design-principles/SKILL.md)：修复逻辑优先沉淀到独立子模块或领域文件，**不得撑大 `oxihelm-core/src/lib.rs` / `DevWorkbench.tsx` 等基线大文件**。

| 编号 | 问题与偏差描述 | 精确源码证据 | 根因与修复方案 | 最小验收标准 |
| :---: | :--- | :--- | :--- | :--- |
| **P0-1** | **Oracle `fetch_table_structure` SQL 注入 + 视图误标 `TABLE` + PK 恒 `false`** | `crates/oxihelm-db/src/oracle_driver.rs:170,186-191,278-289,318` `(实测)` | `schema.table` 分支漏对 `t` 调 `sanitize_owner`，缺省分支漏对 `database` 校验；`UNION ALL` 后硬写 `"TABLE"`；不查 `ALL_CONSTRAINTS`。修复：两端统一参数校验/绑定变量、`SELECT TABLE_NAME, 'TABLE' ... UNION ALL SELECT VIEW_NAME, 'VIEW'`、补主键查询，或将实验驱动显式限制并修复注入 | 含 `'` / `;` 表名单测拦截；视图返回 `VIEW`；PK 正确识别 |
| **P0-2** | **SQL / Redis / 伪命令风控多处可绕过** | `crates/oxihelm-ai/src/lib.rs:42,59-77,179-185,342-510`；`crates/oxihelm-core/src/lib.rs:1055,1105-1114` `(实测)` | 固定 `GenericDialect`；`pg_terminate_backend(` 可被空格绕过；未解析黑名单 `"DROP "` 带尾空格可被换行/Tab/注释绕过；漏判 `lo_unlink`/`setval`/`dblink_exec`/`load_extension` 与 Redis `EVAL`/`EVALSHA`/`FCALL`/`MODULE LOAD`/`RESTORE`；`db_import_sql` 仅送检 `"IMPORT SQL FILE ..."`、`db_import_data_file` 的 `Replace` 仍送 `INSERT INTO`。修复：按驱动切换方言解析、去空白规范化 AST/词法匹配、补齐高危函数与 Redis 脚本指令、`db_import_sql` 前置流式扫描高危语句定级、`Replace` 按 `TRUNCATE/DELETE` 升格 L2 | 新增绕过回归单测（空格/换行/注释/Redis 脚本/含 `DROP` 的 `.sql` 文件导入）全部命中预期级别 |
| **P0-3** | **手动事务与多结果集：PG `NULL` 变 `""`、风控上下文硬编码、锁库泄漏、漏拦只读** | `crates/oxihelm-db/src/multi_query.rs:173-176,381,400,421,480`；`apps/desktop/src/modules/dev/MultiResultAndTxPanel.tsx:44-49,105,259,284-322`；`crates/oxihelm-core/src/multi_query.rs:47`；`crates/oxihelm-core/src/lib.rs:133-152,193-203` `(实测)` | `row.get(i).unwrap_or("")` 抹掉 `NULL`；`exec_in_session` 丢弃第 2+ 结果集；前端硬编码 `env: "dev"`/`targetName: "当前数据库"` 且自造弹窗、结果截断 50 行、事务仅吐首行 JSON；`db_begin_transaction` 未调 `ensure_connection_writable`；`vault_lock`/`shutdown_all` 未清理 `TX_SESSIONS` 与 `local_file_query::SESSION_STORE`。修复：PG 按 `Option<&str>` 保留 `JsonValue::Null`；`split_sql_simple` 复用 `sqlSplit`/词法器；透传真实连接 `env`/`name` 并复用 `RiskConfirmModal`；补 `TX_SESSIONS` 全局上限与锁库/退出回收；补只读拦截 | PG 往返保留 `NULL` vs `""`；只读连接 `begin_tx` 拒执行；锁库后活跃事务归零 |
| **P0-4** | **Excel 导出静默截断于 2000 行，且按钮隐藏在 EXPLAIN 条件分支并吞错** | `crates/oxihelm-core/src/excel_admin.rs:36,46-59,63`；`crates/oxihelm-db/src/excel_io.rs:13,15,75,182,266,281`；`apps/desktop/src/modules/dev/SqlResultPanel.tsx:119,143-179` `(实测)` | 复用带 `MAX_PREVIEW_ROWS=2000` 的 `db_execute_query`，与 `max_rows` 上限 `1_048_000` 矛盾；按钮套在 `hasExplain && onChangeView` 内且 `catch {}`；`n.as_f64()` 损毁 `>2^53` 大整数；表名过滤剥离 `[]` 破坏 MSSQL；扩展名区分大小写；`.xls/.ods` 预览误标 `Xlsx`。修复：新增流式导出通道（不走预览截断）；按钮移至常驻结果工具栏并显式 toast 错误；大整数转字符串或精确单元格类型；修复大小写与 `[]` 过滤 | 导出 5,000 行 `.xlsx` 实读行数=5,000；无 EXPLAIN 时按钮可见；失败弹窗提示；`9007199254740993` 不失真 |
| **P0-5** | **SQL 转储将二进制静默写成 `NULL`、硬编码 `LIMIT/OFFSET`、无快照** | `crates/oxihelm-db/src/sql_io.rs:296-300,395-406,554,568-583` `(实测)` | `format_dump_value` 把 `<BINARY/BLOB N bytes>` 直接返回 `"NULL"`；写死 `LIMIT/OFFSET` 导致 MSSQL/Oracle 崩；无只读快照事务；`import_sql_file` 无事务与行号。修复：驱动层提供字节流/HEX 字面量导出（禁止靠展示占位符反向序列化）；按方言分派分页（`OFFSET ... FETCH` / 游标）；MySQL/PG 导出开启一致性快照事务 | 含 `BLOB` 的 SQLite/MySQL 表导出再导入后字节一致；MSSQL 转储语法单测通过 |
| **P0-6** | **自定义 SSL PEM 4 引擎静默失效 + `Preferred` 退化明文 + PG `CancelToken` 丢 TLS** | `crates/oxihelm-db/src/pool.rs:154,311-314`；`crates/oxihelm-db/src/postgres.rs:782-797`；`apps/desktop/src/components/ConnectionModal.tsx:346-356,1127-1195`；`crates/oxihelm-db/src/oracle_driver.rs:41-45` `(实测)` | `pool.rs` 将 `Preferred` 当 `Disabled`，Redis `Disabled` 配 CA 反强开 TLS；PG `CancelToken` 裸建 `TlsConnector` 丢掉 `NoTls`/自定义 CA `(推断：自签或明文 PG 取消失效)`；CH/MSSQL/Mongo/Oracle 未读取 PEM 却在 UI 全量展示。修复：修复 `pool.rs` 分支语义；PG 取消复用同一 TLS 构建器；驱动支持 PEM 的补齐接线，暂不支持的在 `ConnectionModal` 按能力清单禁用并明确注明 | `pool.rs` 模式单测覆盖全部组合；自签/明文 PG 取消实测；不支持引擎 UI 不误导 |
| **P0-7** | **数据传输向导全前端中转、连弹风控窗、MySQL `TRUNCATE` 不可回滚** | `apps/desktop/src/modules/dev/dataTransfer.ts:4,116-143`；`DataTransferModal.tsx:97-99,167-169,198-206,224-228` `(实测)` | 上限 2000 行全靠前端拼 `INSERT`；每 200 行弹一次风控窗（2000 行弹 10 次）；MySQL `replace` 把 `TRUNCATE` 与首批 `INSERT` 放同批，但 `TRUNCATE` 会隐式提交；无卸载取消。修复：短期在弹窗启动前一次性做 L1/L2 总评估并将 `TRUNCATE` 独立前置警示、补卸载取消与 BLOB 保真；中期下沉 Rust `transfer_runner` 流式直传（见 P1-5） | 2000 行传输仅 1 次风控确认；中途卸载能触发取消；明确提示 `TRUNCATE` 不可回滚 |
| **P0-8** | **定时备份目录选择畸形、无快照、误删他任务、明文落盘且关应用失效** | `apps/desktop/src/modules/dev/DbBackupModal.tsx:26,108-115,144,210-217`；`crates/oxihelm-core/src/backup_scheduler.rs:44-63,169`；`apps/src-tauri/src/lib.rs:55-65` `(实测)` | `pickFolder` 调文件选框再正则裁文件名（无法选空目录）；`apply_retention` 按 `<prefix>*.sql` 删共享目录文件；放行不支持 `sql_io` 的引擎；`db_backup_jobs.json` 明文、`output_dir`/恢复路径缺 `canonicalize`。修复：新增原生目录选择器（Win32 STA `FOS_PICKFOLDERS`）；任务独立子目录或绑定清单清理且仅删旧成功记录；前端按能力白名单筛选引擎；补路径校验与失败告警弹窗 | 可选中空目录；双任务共享父目录互不误删；不支持引擎不可选 |
| **P0-9** | **`ddlBuilder.ts` 对 ClickHouse/SQL Server 落入 MySQL 分支并静默丢弃改列** | `apps/desktop/src/modules/dev/ddlBuilder.ts:253-270,456,518-555` `(实测)` | 无 ClickHouse/MSSQL 专属 DDL 分支，建表产出 `AUTO_INCREMENT`/`COMMENT` 且缺 `ENGINE`；`buildAlterTableDdl` 修改列静默跳过且无警告。修复：用 TypeScript `satisfies Record<DbDialect, ...>` 穷举约束各引擎，补齐 CH/MSSQL DDL 或对不支持项显式报错阻断保存 | CH/MSSQL 建改表单测覆盖，严禁再生成 MySQL 反引号或静默空语句 |
| **P0-10** | **对象浏览器空详情 + 会话监控 ClickHouse 错误预览 SQL** | `apps/desktop/src/modules/dev/DevAnalysisTools.tsx:113-125`；`ObjectBrowserModal.tsx:274-311`；`SessionMonitorDrawer.tsx:27-37` `(实测)` | 挂载 `ObjectBrowserModal` 未传 `structures`；`buildKillSessionPreviewSql` 非 PG 一律产出 MySQL `KILL QUERY <id>`，ClickHouse 语法错。修复：按需懒加载并注入 `structures`；预览 SQL 直接复用后端 `build_kill_session_sql` 语义或按引擎分派 | 打开对象浏览器能看到字段/索引/DDL；ClickHouse 预览为 `KILL QUERY WHERE query_id = ...` |
| **P0-11** | **SQL Server 查询混列与 `affected_rows` 恒 0** | `crates/oxihelm-db/src/sqlserver.rs:732,754` `(实测)` | `if columns.is_empty()` 导致后续结果集行混入首结果集表头；写操作未累加受影响行数。修复：识别 `QueryItem::Metadata` 重置结果集边界，累加 `done_count` | MSSQL 多语句/写操作单测不再混列且返回正确受影响行数 |
| **P0-12** | **只读连接前端未禁写 + 原生遮罩误关弹窗** | `AppShell.tsx:97-110`；`ErDiagramModal.tsx:230`、`SchemaDiffModal.tsx:314`、`SessionMonitorDrawer.tsx:262`、`MongoPanel.tsx:797` `(实测)` | 只读连接虽有后端拦截，但表编辑/删行/Redis 写按钮均未禁用；4 个弹窗裸用 `<div onClick={onClose}>` 拖选易误关。修复：统一复用 `ModalBackdrop`；只读连接下禁用写按钮并附 Tooltip 说明原因 | 拖选弹窗文本划出边框不误关；只读连接下编辑/删行/写入按钮不可误点 |

---

## 六、P1 拉齐 DBX v0.6.86 专业体验的核心优化

1. **驱动连接池与超时模型统一**（对标 DBX `docs/query-timeout-statement-scope.md`）：
   - 将 PostgreSQL / ClickHouse / SQL Server / MongoDB / Oracle 纳入受管池或复用连接，避免每次点树重握手 `(实测)`；
   - 将查询超时建模为 `StatementTimeout::{Cancel, Detach, Unlimited}`：读默认 60s 主动取消服务端，写默认 0（设限时只 detach 不强杀），DDL 不限时。
2. **对象树与导航深水区**：
   - 支持**表下展开「字段 / 索引 / 外键 / 触发器」**（点击直达结构定位），补齐**树内节点搜索 + 表名过滤规则 + 固定常用对象 + 系统库隐藏开关**；
   - 支持从侧栏**拖拽表名 / 字段名 / Schema 名到 SQL 编辑器**；
   - 补齐例程/触发器/序列/事件/集合右键菜单，以及表右键的 `UPDATE`/`DELETE` 模板、跨库复制粘贴与跳转血缘/文档/备份入口；
   - 修复 `findTableTriggers` 子串误匹配（`helpers.ts:365-374`，严格基于 `parentTable` 匹配，仅在驱动缺失时做词边界解析）`(实测)`。
3. **数据网格与分页精确化**：
   - 修复列筛选开启后虚拟滚动用原始 `rIdx` 导致定位错位（`TableDataGrid.tsx:147-170`）`(实测)`；
   - 修复分页栏文案（「当前页 N 行」而非误导的「共 N 行」），提供按需 `COUNT(*)` 总数按钮并避免末页整除多翻空页；放宽 `pageSize` 合理上限；
   - 升级悬停预览全文弹窗、列宽拖拽/列序调整/列冻结、字段统计（空值率/唯一数/最小最大）、TSV 批量粘贴新增、克隆行、CSV 公式防护导出，以及独立 TSV/Markdown/XLSX 结果导出；
   - 评估动态行高测量或可切换行密度（紧凑/舒适），解决固定 `34px/460px` 裁切长文本/换行问题 `(实测)`。
4. **SQL 编辑器与工作流体验**：
   - `useBulkColumns.ts` 接入建表/改表/删表/刷新树事件失效机制，避免补全陈旧 `(实测)`；
   - 用轻量词法器替代 `simpleFormatSql` 纯正则替换（避免篡改字符串字面量）`(实测)`；
   - 补齐 SQL Server / ClickHouse / Oracle 语法高亮与补全类型/键信息展示；
   - 将 `MultiResultAndTxPanel` 与主编辑器工具栏融合，结果区提供原生多结果集标签页（并限制渲染性能而非硬 `.slice(0,50)`）；
   - 将 `DevAnalysisToolbarButtons` 移出挤占 `SqlTabBar` 的位置，改放侧栏/独立「工具」下拉；
   - 支持 `Ctrl/Cmd+Click` 跳表结构、错误位置精准定位（保留驱动 1-based offset）、多标签并行执行、对象源码改动高亮与保存前 diff。
5. **数据传输、Excel 导入与本地文件查询**：
   - **数据传输下沉 Rust `oxihelm-core::transfer_runner`**，支持流式分页读 → 批量事务写（参考 DBX `docs/table-import-live-benchmark.md` 的 PG `COPY` / MSSQL Bulk / MySQL 字节自适应批策略），突破 2000 行上限，支持多表批量、自动建表、`Upsert` 与后台进度；
   - **Excel 导入**：支持多 Sheet 选择、编码检测（GBK/UTF-16，同步补齐 `sql_io.rs` 与 `data_import.rs`）、写入 SQL 预览、`continueOnError` 改用批内 `SAVEPOINT` 而非逐行独立事务 `(实测)`；
   - **本地文件即拖即查**（`local_file_query.rs`）：支持 `.xlsx`，CSV/JSON 改为流式读取（不再 `fs::read_to_string` 整文件进内存），JSON 采样可扩展，拦截非只读 `PRAGMA`（如 `writable_schema`），Parquet `Decimal` 精确格式化 `(实测)`。
6. **定时备份进阶**：
   - 对标 DBX `docs/background-database-backups.md`：支持 `hourly|daily|weekly` + 时区、跨库一致性只读快照事务、独立备份状态库、按表恢复（优先 MySQL/PG）、失败告警通知，并评估可选独立 `oxh --backup-worker`（保持桌面关闭后仍能定时运行，不强制装系统服务）。
7. **引擎深度补齐**：
   - PostgreSQL `pg_cell_to_json` 补齐 `TIMETZ`/`INTERVAL`/数组/`INET` 解码（避免回落 `<BINARY N bytes>`）`(实测)`；
   - ClickHouse 补结构化 `EXPLAIN`、索引与合理 DDL；
   - Redis 游标持续 `SCAN`（返回游标分批加载）、`HGETALL`/`SMEMBERS` 改用 `HSCAN`/`SSCAN` 限长、补 `stream`/`json` 类型、批量删键/直接改 TTL/Slowlog `(实测)`；
   - MongoDB `mongo_admin.rs` 拦 `$function`/`$accumulator` 与服务端 JS、加默认 `$limit` 与聚合结果表格视图、修复创建索引伪 SQL 丢失复合键/唯一性；长期评估集合管理、批量文档 CRUD 与流式 BSON 恢复 `(实测)`。

---

## 七、P2 长期演进与三端同源（CLI / MCP）

1. **`oxh` CLI 与 `oxihelm-mcp` 补齐三端同源**（直接服务 `project-goals`）：
   - `oxh sql` 放开 ClickHouse / SQL Server / Oracle，`conn add` 补 `--read-only` / `--ssl-mode` / `--ssl-ca` / `--ssh-tunnel` `(实测)`；
   - `oxihelm-mcp` 放开 Oracle，逐步补齐只读的表结构、对象元数据、EXPLAIN、数据库文档/血缘只读工具；
   - 借鉴 DBX `mcp-capability-platform-design` 与 PR #18010：引入按连接分组/库路径的 MCP 作用域限权与细粒度确认策略，**继续坚守零明文凭据泄漏铁律**。
2. **架构收敛与大文件拆解**：
   - 收敛单一 `ident_quote` / `dialect_profile` 模块（消灭 8+ 文件重复方言转义）与**驱动能力清单 Manifest**（桌面/CLI/MCP 与 `ConnectionModal` 共用同一份能力定义）；
   - 逐步拆分 5 个超重后端文件：`oxihelm-core/src/lib.rs`（3,117 行）、`diagnostics.rs`（2,056）、`data_import.rs`（1,662）、`postgres.rs`（1,448）、`local_file_query.rs`（1,163）`(实测)`；
   - 顺手下调 `scripts/verify.mjs` 中已瘦身的 4 个历史大文件基线 `(实测)`。
3. **分析与建模深度升级**：
   - 数据库文档纳入视图/例程/触发器/序列/事件、并发拉取、HTML 内嵌预览、备注编辑；
   - 字段血缘接入 `sqlparser` AST 解析视图定义与本地查询历史（区分“确定外键 / 视图 AST / 历史推测 / 同名推测”）；
   - Schema Diff 与 ER 图取消 80 表硬截断、支持视图/函数/触发器/序列、重命名检测、回滚脚本与数据行差异对比；
   - 对象浏览器补齐批量删除（含错误继续）、批量导出 SQL 文件。
4. **TLS 后端统一体检**：
   - `Cargo.toml:49-56` 实测 `mongodb` 走 `rustls-tls`，其余驱动走 `native-tls`；建议用 `cargo tree -e features` 复核传递依赖是否仍零 OpenSSL / `aws-lc-rs` / CMake，并评估统一 TLS 配置抽象以减少 `SslCaPem` 接线分叉 `(实测)`。

---

## 八、明确不跟进 / 有意取舍（避免走 DBX 弯路）

- **不引入 Java / JDBC Agent 运行时**：拒绝 690–704 MB 离线包与杀软误报负担，坚守 OxiHelm 5–8 MB 纯 Rust 开箱直编优势 `(实测)`。
- **不堆砌 100+ 别名驱动清单**：先将已宣称的 8 种引擎做到“零假通、零静默失真、真池化、全能力对齐”。
- **不盲目自托管 860+ 路由 Web 服务**：避免扩大默认暴露面与 CSRF/CORS/密钥同卷风险。
- **不引入第三方算力赞助广告或未签名的外部插件市场**：守住本地优先与零遥测信任边界。

---

## 九、OxiHelm 文档口径勘误与同步状态

下表口径偏差已于迭代 E 文档同步中全部修复（2027-01-01 实测）：

| 文档位置 | 原偏差文案 | 同步后事实 |
| :--- | :--- | :--- |
| [`docs/DBX_GAP_ANALYSIS.md`](DBX_GAP_ANALYSIS.md) | 写 IPC `172/172` | 已更新并标注历史口径：`pnpm verify:guard` 实测 **`193/193`** 双向对齐 `(实测)` |
| [`docs/DBX_GAP_ANALYSIS.md`](DBX_GAP_ANALYSIS.md) | 将 Excel/定时备份/多结果/Oracle 列为“后续候选” | 已标注四项均随 `v0.2.1` 合入、发布偏差已由迭代 A–D 修复 `(实测)` |
| [`CHANGELOG.md`](../CHANGELOG.md)（v0.2.1 段） | 宣称支持自定义 SSL PEM、一键导出 `.xlsx`（100 万级）、对象浏览器、Oracle 对象树/结构、多结果与事务 | 已加勘误说明（PEM 仅部分引擎、Excel 曾截断 2000 行、对象浏览器缺结构、Oracle 元数据偏差与注入风险、多结果/事务曾绕开风控），并补齐迭代 A–C 与迭代 E 条目 `(实测)` |
| [`docs/USER_GUIDE.md`](USER_GUIDE.md) | 仍写 `v0.1.0` 与“14 种连接类型” | 已升级至 `v0.2.1`（含迭代 A–E）与 15 种连接类型（含 ClickHouse / Oracle），同步超时配置、传输、备份与 CLI/MCP 能力 `(实测)` |
| [`docs/DBX_DIFF_OPTIMIZATION.md`](DBX_DIFF_OPTIMIZATION.md) 第十三、十四节 | 日期混用 `2026-01-01` 与 `2027-01-01` | 已统一为 `2027-01-01` `(实测)` |

## 十、工程左移护栏建议（把纠偏固化进自动化）

按 [`AGENTS.md`](../AGENTS.md) “同一类纠偏 `>= 2` 次必须左移”纪律，建议随迭代 A/B 同步补齐以下机械守卫：

1. **驱动能力 Manifest 单一真相测试**：在 Rust 与 TS 共享枚举上断言“UI 开放的 SSL PEM / 定时备份 / 多结果 / 设计器改列 / Kill 预览能力”与后端实际支持严格一致，禁止 UI 展示后端静默忽略的字段。
2. **风控绕过回归测试套件**：固定覆盖空格绕过（`pg_terminate_backend (`）、换行/Tab/注释绕过（`DROP\nTABLE`）、Redis 脚本/模块命令、含 `DROP` 的 `.sql` 文件导入、`Replace` 覆写、只读连接 `begin_tx`、事务面板风控上下文透传。
3. **数据保真往返回归**：自动化断言 >2000 行 Excel 导出不截断、大整数 `>2^53` 不丢精度、PG `NULL` vs `""` 往返无损、SQL 转储 `BLOB` 往返无损。
4. **`scripts/verify.mjs` 增设轻量红线**：新增弹窗禁止裸写 `<div onClick={onClose}>`（强制复用 `ModalBackdrop`）；业务层禁新增重复标识符引号函数。

---

## 十一、推荐执行路线（4 个小步迭代）

```mermaid
flowchart LR
  A["迭代 A：止血与安全<br/>P0-1 ~ P0-6"] --> B["迭代 B：正确性与可用性<br/>P0-7 ~ P0-12"]
  B --> C["迭代 C：体验追平 DBX v0.6.86<br/>对象树/网格/SQL/传输/备份"]
  C --> D["迭代 D：架构收敛与三端同源<br/>Manifest/大文件/CLI&MCP/AST血缘"]
```

- **迭代 A（优先发 `v0.2.2`）**：Oracle 注入与元数据修复、SQL/Redis/伪命令风控补洞、PG `NULL` 与事务泄漏/风控上下文、Excel 导出流式与按钮露出、SQL 转储 BLOB/方言分页、SSL/TLS/CancelToken 语义修复。
- **迭代 B**：数据传输一次性风控与 `TRUNCATE` 保护、定时备份原生目录选择与隔离、CH/MSSQL `ddlBuilder` 穷举分支、对象浏览器注入 `structures` 与 ClickHouse Kill 预览、MSSQL 混列修复、只读 UI 与 `ModalBackdrop`。
- **迭代 C**：对象树表下节点/搜索/拖拽、数据网格动态行高与高级复制/TSV 粘贴、SQL 词法格式化/补全刷新/并行结果标签、Excel 多 Sheet/编码/SQL 预览、传输下沉 Rust `transfer_runner`、备份快照与 worker。
- **迭代 D**：驱动能力 Manifest 与标识符转义收敛、大文件拆分、`oxh` CLI 与 `oxihelm-mcp` 同源补齐、AST 级血缘与全量文档/Schema Diff。

---

## 十二、主要参考证据

- **DBX 一手源码与文档**：
  - 仓库与驱动清单：[`t8y2/dbx`](https://github.com/t8y2/dbx) · `crates/dbx-core/assets/database-drivers.manifest.json` · `crates/ARCHITECTURE.md` · `scripts/core-architecture.test.mjs`
  - 专题设计：`docs/background-database-backups.md` · `docs/database-object-dependencies.md` · `docs/mongo-index-management.md` · `docs/mongodb-database-restore-streaming.md` · `docs/data-grid-copy-formats.md` · `docs/table-import-live-benchmark.md` · `docs/sqlserver-manual-transactions-7542.md` · `docs/query-timeout-statement-scope.md` · `docs/data-security-migration.zh-CN.md` · `docs/mcp-capability-platform-design.md` · `docs/oracle-data-pump.md`
  - 近期 Release：`v0.6.84`（2026-12-21）· `v0.6.85`（2026-12-24）· `v0.6.86`（2026-12-29，PR `#16709` `#16755` `#16923` `#16925` `#16927` `#16937` `#17166` `#17487` `#17488` `#17515` `#17838` `#17841` `#17843` `#17864` `#17881` `#17899` `#17907` `#17920` `#17939` `#17989` `#18006` `#18007` `#18010` `#18012` `#18039` `#18088` `#18091` `#18095`）
- **OxiHelm 关键核查文件**：
  - 后端：`crates/oxihelm-db/src/{oracle_driver,multi_query,excel_io,sql_io,data_import,pool,postgres,redis_driver,mongodb_driver,clickhouse,sqlserver,mongo_admin,local_file_query,diagnostics,lib}.rs` · `crates/oxihelm-core/src/{lib,excel_admin,backup_scheduler,multi_query,mongo_admin}.rs` · `crates/oxihelm-ai/src/lib.rs` · `crates/oxihelm-cli/src/main.rs` · `crates/oxihelm-mcp/src/tools.rs` · `apps/src-tauri/src/lib.rs`
  - 前端：`apps/desktop/src/modules/DevWorkbench.tsx` · `apps/desktop/src/components/ConnectionModal.tsx` · `apps/desktop/src/modules/dev/{SchemaTree,SchemaContextMenu,TableStructureView,TableDesignerModal,ddlBuilder,TableDataGrid,TablePaginationBar,SqlCodeMirror,SqlResultPanel,MultiResultAndTxPanel,useBulkColumns,DataTransferModal,dataTransfer,DbBackupModal,ObjectBrowserModal,DevAnalysisTools,DatabaseDocsModal,FieldLineageLoader,fieldLineage,DataImportModal,ErDiagramModal,SchemaDiffModal,SessionMonitorDrawer,MongoPanel,MongoAdminTools,RedisPanel,LocalDataFilePanel,helpers}.ts(x)`

---

## 十三、迭代 C（P1）落地记录与评估结论（2027-01-01）

- **P1-6 独立备份状态库：选 A（不拆分）**：`DbBackupJob` 清单继续保存在零知识保险库的 `sealed_configs`（`db_backup_jobs`）中，不另建明文 `state.db`。现有加密存储已满足跨重启持久化与机密性，拆分明文状态库会削弱零知识边界且需维护双轨迁移；仅当未来引入无保险库上下文的后台常驻 worker 时再评估加密状态库方案。
- **P1-6 按表恢复（优先 MySQL/PG，同时支持 SQLite）**：`OxiHelmCore::restore_sql_backup_tables` 通过 `oxihelm_db::table_restore::extract_table_restore_sql` 流式（自动编码识别）筛选所选表的 `DROP/CREATE/ALTER TABLE`、`CREATE INDEX`、`INSERT/REPLACE`、`TRUNCATE/DELETE`、`SET IDENTITY_INSERT`、`COMMENT ON` 及会话控制语句，写入临时过滤文件后复用 `db_import_sql`（文件内容预扫描风控 + 事务导入 + 行号错误定位），结束后清理临时文件；所选表在备份文件中不存在时直接报错且不执行任何写入；SQL Server / ClickHouse / Oracle 返回明确不支持错误。
- **P1-6 失败告警通知**：后台调度 ticker 在 `run_due_backup_jobs` 出错时推送 `backup-scheduler-error` 事件，`App.tsx` 订阅后弹出 warning toast；弹窗内对最近失败任务显示告警横幅（既有实现，已核对）。
- **P1-6 `oxh --backup-worker` 评估结论（暂不实现）**：① 常驻 worker 需脱离保险库主密码上下文运行，与零知识加密（备份任务清单与数据库凭据需解锁后使用）冲突，必须引入新的本地密钥托管（OS 钥匙串或加密状态库）与解锁授权模型；② 桌面端 Tauri 运行时已按 tick 调度 `run_due_backup_jobs`，覆盖个人桌面场景；③ 若需桌面关闭后仍定时备份，优先方案是复用系统计划任务（Windows 任务计划 / launchd / systemd timer）周期性调用 `oxh` 一次性子命令（需在 CLI 侧设计非交互解锁或受控密钥环），属于 P2「三端同源」范畴，不在本轮自建守护进程。

---

## 十四、迭代 D（P2 1–4）落地记录与评估结论（2027-01-01）

> 标注约定延续全文：`(实测)` 为命令 / 单测 / 源码实证；`(未验证)` 为当前环境缺少真实目标库而尚未做实库回归的项目。

### P2-1 三端同源（`oxh` CLI / `oxihelm-mcp`）

- **`oxh` CLI**
  - `sql` 引擎门槛改由 `oxihelm_types::supports_sql` 驱动能力清单判定，放开 ClickHouse / SQL Server / Oracle；实际执行经 `oxihelm_db::execute_sql_cancellable` 已支持 7 种 SQL 引擎 `(实测)`。
  - `conn add` 新增 `--read-only`、`--ssl-mode <disabled|preferred|required|verify-ca>`、`--ssl-ca`、`--ssl-cert`、`--ssl-key`、`--ssh-tunnel`；
    按驱动能力清单显式拒绝不支持项（如 SQLite 传 `--ssl-mode`、SQL Server 传 `--ssl-ca`、非 SSH 连接作跳板机），PEM 支持文件路径或内联文本（`allow_hyphen_values`）`(实测：cli_e2e 5 项通过)`。
  - 新增 `explain` / `lineage` / `docs` 只读分析子命令（JSON 与可读表格双输出）`(实测)`。
- **`oxihelm-mcp`**
  - 工具 14 → 19：新增 `oxihelm_db_table_structure`、`oxihelm_db_objects`、`oxihelm_db_explain`、`oxihelm_db_docs`、`oxihelm_field_lineage` 五个只读工具；
    `oxihelm_db_query` 放开 Oracle（不再命中「不支持 SQL 查询接口」，Oracle 占位连接实测进入驱动连接阶段）`(实测：mcp_e2e 6 项通过)`。
  - `--scope` 作用域限权：`<目标匹配>[/<库名 glob>]`，目标匹配支持 `*`、`name:<glob>`、`id:<glob>`、`kind:<kinds>`、`env:<envs>`、
    `group:<groups>`（含 `relational` / `embedded` / `analytics` / `cache` / `document` / `ssh` / `remote` / `sql` / `db` / `network` 分组别名）或精确连接名；
    `oxihelm_list_connections` 按连接级过滤，表结构 / 文档 / 血缘 / 查询等全部受库路径校验；非法规则启动即退出（fail-closed）`(实测)`。
  - `--confirm-policy off|high-risk|full`：默认 `high-risk` 保持既有行为；`off` 在 `--allow-write` 下 L1 自动确认但 L2 仍需 `confirmed + confirmPhrase`；
    `full` 要求所有非只读操作均带 `confirmed=true` 与非空 `confirmPhrase`；核心 `enforce_risk_guard` 仍二次校验 `(实测)`。
- **遗留**：ClickHouse / SQL Server / Oracle 仅验证了「引擎门槛 + 错误路径」，未连真实服务做实库 SQL / EXPLAIN / 元数据回归 `(未验证)`。

### P2-2 架构收敛与大文件拆解

- **方言转义单一实现**：新增 `oxihelm-db/src/dialect.rs`（`quote_ident` / `quote_table` / `dialect_profile`），收敛
  `sql_dump`、`data_import`、`data_io_ext/dump_meta`、`engine_depth/clickhouse_ext`、`local_file_query`、`mysql`、`postgres`、`sqlserver` 共 8 处重复实现；
  `verify.mjs` 新增「方言标识符转义单一实现」护栏（已用临时探针文件反向验证可拦截重复 `quote_pg_ident`）`(实测)`。
- **驱动能力清单 Manifest**：`crates/oxihelm-types/src/driver-capabilities.json` 为唯一真值，Rust 侧 `driver_capabilities.rs` 强类型读取并附覆盖穷举与后端接线一致性单测；
  `scripts/gen-driver-capabilities.mjs` 生成 `apps/desktop/src/lib/driverCapabilities.generated.ts`，`verify:guard` 校验 JSON↔TS 同步；
  `connectionCapabilities.ts`、`ConnectionModal`、`DbBackupModal`、`SessionMonitorDrawer`、`SchemaDiffModal` 与 core/CLI/MCP 引擎白名单统一改为清单派生 `(实测)`。
- **大文件拆解**（`(实测)` 行数为 `cargo fmt` 后文件计数）：

  | 文件 | 拆解前 | 拆解后 | 拆出模块 |
  | :--- | ---: | ---: | :--- |
  | `crates/oxihelm-core/src/lib.rs` | 3,118（基线） | 2,001 | `api_docker.rs` / `api_ops.rs` / `api_runtime.rs` / `tests/core_lib_tests.rs` |
  | `crates/oxihelm-db/src/diagnostics.rs` | 2,057 | 1,081 | `diagnostics_mysql.rs` / `tests/diagnostics_tests.rs` |
  | `crates/oxihelm-db/src/data_import.rs` | 1,672 | 931 | `data_import_preview.rs` / `tests/data_import_tests.rs` |
  | `crates/oxihelm-db/src/postgres.rs` | 1,449 | 872 | `postgres_cells.rs` / `tests/postgres_tests.rs` |
  | `crates/oxihelm-db/src/local_file_query.rs` | 1,164 | 328 | `local_file_query_loaders.rs` / `tests/local_file_query_tests.rs` |
  | `crates/oxihelm-cli/src/main.rs` | 1,815 | 1,409 | `handlers.rs` / `handlers_ops.rs` |
  | `crates/oxihelm-mcp/src/tools.rs` | 864 | 98 | `tools_common.rs` / `tools_db.rs` / `tools_rest.rs` / `tools_defs.rs` / `policy.rs`（+ `policy_tests.rs`） |

  - `scripts/verify.mjs` 上帝文件基线同步下调至各文件实测行数并移除 4 项已降至 ≤600 行的历史条目（`local_file_query.rs`、`oxihelm-mcp/tools.rs`、`TableViewer.tsx`、`RedisPanel.tsx`），基线 59 → 54 条 `(实测)`。
  - 仍高于 600 行的核心文件后续可继续拆出 `oxihelm-db` 各驱动元数据查询与 `oxihelm-core/src/lib.rs` 的 vault/db 编排区段（本轮已达成「首轮大幅瘦身 + 基线只缩不增」）。

### P2-3 分析与建模深度

- **数据库文档**：内核 `OxiHelmCore::db_database_docs` 并发读取表/视图结构与例程/触发器/序列/事件对象；桌面端单次 IPC 获取后由
  `databaseDocs.ts` / `databaseDocsHtml.ts` 生成 Markdown / HTML / DBML（纳入视图清单与详情、对象清单与定义、备注）；HTML 默认沙箱 `iframe` 内嵌预览并可切换源码；
  `databaseDocNotes.ts` 按连接 + 库持久化对象备注并并入导出 `(实测：core 文档 E2E + 前端 databaseDocs 10 项测试通过)`。
- **字段血缘 AST**：`oxihelm-db/src/lineage_ast.rs` + `lineage_history.rs` 使用 `sqlparser 0.53` 解析视图定义（含 MySQL DEFINER/ALGORITHM 前缀兜底、通配符展开、别名与 JOIN）
  与查询历史等值谓词；`OxiHelmCore::db_field_lineage` 合并 `foreignKey` / `viewAst` / `historyHint` / `sameName` 四档证据（同一列对仅保留最高置信度）；
  桌面端 `FieldLineageLoader` 透传本地查询历史并按四档筛选展示，`oxh lineage` 与 `oxihelm_field_lineage` 复用同一内核 `(实测：SQLite 真实库 E2E 断言四档证据通过)`。
- **Schema Diff 与 ER**：取消 80 表硬截断（ER 与 Schema Diff 均经 `db_database_docs` 并发加载全部表/视图，85 表回归测试通过）；
  Schema Diff 新增视图差异（DROP + CREATE）、例程/触发器/序列/事件对象差异、表/列重命名启发式检测（列集合重合度 ≥ 0.6 / 同类型约束列名相似）、
  逆向回滚脚本 `generateRollbackSql` 与只读数据行差异（双端 `SELECT COUNT(*)`，仅差异筛选与失败继续）`(实测：前端 erAndSchemaDiff 8 项 + schemaDiffRows 2 项通过)`。
- **对象浏览器**：新增批量删除（`planBatchDrop` 按方言/对象类型生成 DROP，不支持项显式跳过；L1/L2 一次性风控确认后逐对象执行，单对象失败不中断并仅移除成功项；只读连接禁用）
  与批量导出 SQL 文件 `(实测：objectBrowser 13 项测试通过)`。

### P2-4 TLS 后端统一体检

- **依赖树复核**：`cargo tree --workspace --exclude oxihelm-desktop -e normal,build -i aws-lc-rs / -i aws-lc-sys / -i cmake` 在整治前全部命中
  （来源：`mongodb 3.11` 的 `rustls-tls` 特性硬编码 `rustls/aws_lc_rs` + `tokio-rustls/aws_lc_rs`；`oracle-rs 0.1.7` 默认特性依赖 `tokio-rustls 0.26` → `aws_lc_rs`）`(实测)`。
- **整治**：根 `Cargo.toml` 锁定 `mongodb = "=3.2.5"`（其 `rustls-tls` 不强制 aws-lc）；`oracle-rs` 走 `vendor/oracle-rs` 本地补丁副本，
  仅将 `tokio-rustls` 改为 `default-features = false, features = ["logging", "tls12", "ring"]`（源码零改动，见 `vendor/oracle-rs/PATCHES.md`）`(实测)`。
- **整治后复核**：`-i aws-lc-rs` / `-i aws-lc-sys` / `-i cmake` 均无匹配；`rustls 0.23` 与 `tokio-rustls 0.26` 仅启用 `ring`；`cargo test -p oxihelm-db --lib` 193 项通过 `(实测)`。
  `windows` 目标下 `openssl-sys` 仍不在依赖树（`Cargo.lock` 中 `openssl-sys` 仅为 `native-tls` 的类 Unix 传递依赖保留）`(实测)`。
- **左移守卫**：`scripts/verify.mjs` 新增「纯 Rust 编译链 TLS 依赖锁守卫」，扫描 `Cargo.lock` 禁止 `aws-lc-rs` / `aws-lc-sys` / `cmake`；
  已用旧锁文件反向验证会拦截 3 项 `(实测)`。
- **统一 TLS 抽象评估**：`SslCaPem` 能力声明已收敛进驱动能力清单（`sslCaPem` / `sslClientCertPem`，ConnectionModal 与 `oxh conn add` 共用）；
  运行时连接器目前仍为 `pg_tls.rs`（PostgreSQL 建连与 CancelToken 共用）、`http_tls.rs`（ClickHouse/reqwest 共用）与 `pool.rs`（MySQL/Redis 共用）三处适配器，
  三者语义（自定义 CA、mTLS、危险校验降级）尚未合并为单一 native-tls 构建器；后续可抽出公共 `native_tls_profile.rs` 统一，当前行为已有各自单测覆盖，未在本轮强行合并 `(推断：收益主要是减少重复代码，不影响现有 TLS 能力)`。

### 迭代 D 审查修复记录（2027-01-01，Codex 复审 P1/P2/P3 逐条闭环）

- **P1 阻断修复**
  1. **MCP 库路径作用域 SQL 跨库绕过**：新增 `oxihelm-mcp/src/sql_scope_guard.rs` + `sql_scope_ast.rs`，库路径受限时用 `sqlparser` AST 校验所有引用的关系名（MySQL/ClickHouse `db.table`、SQL Server 三段式且拒绝四段式链接服务器、Oracle `owner.table`、SQLite 仅 `main`/`temp`），SQLite 额外禁用 `ATTACH`/`DETACH`/`VACUUM INTO`，ClickHouse 禁用 `remote/url/file/s3` 等外部表函数，解析失败 fail-closed；`db_explain` 同样受检；回归测试覆盖 ATTACH 写入绕过与显式 `main.` 放行。
  2. **MCP Resource 绕过作用域**：`read_resource` 接收 `McpPolicy`，`oxihelm://connections` 按 `connection_allowed` 过滤，E2E 验证域外连接不再泄露。
  3. **Schema 树 / Oracle 表结构越界**：`oxihelm_db_schema` 新增可选 `database`，响应按 `scope_allows` 过滤库节点；Oracle `resolve_table_structure` 在指定 database（OWNER）时拒绝 `table=DENIED.USERS` 跨 Schema 覆盖，MCP 侧 `validate_scoped_table_name` 同步校验限定符。
  4. **PostgreSQL 触发器 DROP**：对象浏览器与 Schema Diff 均携带 `parentTable`，生成 `DROP TRIGGER <name> ON <parent>;`；缺少所属表时显式跳过不生成非法 SQL。
  5. **缺少目标定义不再生成不可逆 DROP**：视图/例程对象仅在源与目标双方定义文本齐全（且 DROP 语法可用）时才 `DROP + CREATE`；否则仅输出人工处理注释并告警，回滚同样不生成破坏性语句。
  6. **迁移依赖排序与回滚顺序**：正向权重 建表(1) → 列变更(2–4) → 索引(5) → 对象(6，序列→函数→过程→事件→触发器) → 外键(7) → 视图(8) → 删除类(9–13)；回滚严格按正向执行序列整体倒序（含同权重项反序）。
  7. **列重命名误判**：移除「唯一一对增删列绕过名称相似度」分支，统一要求名称相似度 ≥ 0.35，`created_at`/`amount` 判定为独立增删列。
  8. **结构读取失败被忽略**：`db_database_docs` 的 `failed` 透传至 Schema Diff（`sourceFailedNames`/`targetFailedNames`，失败对象跳过对比且绝不生成 DROP/变更，并在弹窗顶部告警）与 ER 图（`failures` 返回并在图中告警）。
  9. **旧 Schema Diff 报告可执行到新目标**：切换源/目标连接、库名或互换方向均清空旧报告、选中项与失败告警，杜绝旧报告 SQL 被误执行到新目标。
- **P2 重要修复**
  - MCP 确认预评估新增 `ConfirmRequest.connection_kind`，经 `OxiHelmCore::assess_risk_for_kind` 按连接驱动方言评估（SQL Server `[id] FROM [dbo].[users]` 与 `oxh` 同判 L0）。
  - Manifest 单一真相补齐：`backup_table_restore` 改用清单 `tableRestore`；`SqlEditorPanel` 按 `supportsExplain`/`supportsTransactions`/`supportsMultiResult` 展示；`SqlTabBar` 数据库选择器覆盖 Oracle、会话监控改用 `supportsSessions`；`SchemaContextMenu` 对不支持引擎隐藏可视化建表/设计结构与数据导入。
  - 方言单一实现：`sqlite.rs`、`dump_meta/sqlite.rs` 的 SQLite 标识符拼接改用 `dialect::quote_ident`，`table_restore/parse.rs::requote_like` 委托 `dialect::quote_ident_like`；`verify.mjs` 方言守卫扩展为函数名含 `ident`/`table` 的任意 `quote*/escape*/requote*` 与内联 `.replace('`', "``")` 等拼接模式（探针反证可拦截 `quote_ch_ident_local` 与内联拼接）。
  - Schema 定义比较：`normalizeDefinition` 仅统一换行/首尾空白/末尾分号，保留大小写与字符串字面量内部空白，`'A'`/`'a'`、`'a  b'`/`'a b'` 正确判为变更。
  - 血缘去重与 CTE：`RelationCollector` 改为按无向列对保留最高置信度证据（FK 与反向 historyHint 不再重复输出）；`lineage_ast`/`lineage_expr`/`lineage_names` 新增 `WITH` CTE 环境（支持嵌套 CTE、显式列别名、`SELECT *` 穿透与多表消歧），查询历史 JOIN/WHERE 谓词可穿透 CTE 解析到底层表列；`viewAstParsed`/`historyQueriesParsed` 计数与 CTE 解析结果一致（SQLite 真实库 E2E 验证）。
  - 跨引擎缺口：PostgreSQL 表重命名新名去除 schema 前缀（`ALTER TABLE "audit"."clients" RENAME TO "customers"`）；SQL Server 实现 `list_database_objects`（`sys.objects` + `OBJECT_DEFINITION` 读取函数/过程/触发器（附所属表）/序列），驱动能力清单 `sqlserver.objects` 更新为 `true`（无真实 SQL Server 实例，仅解析逻辑单测）。
- **P3 次要修复**：删除 `mysql.rs` 失效注释；文档备注改为分类复合键（`table:<name>` / `view:<name>` / `<TYPE>:<name>`，兼容旧纯键读取）避免同名对象串备注；清理 `databaseDocsHtml.ts`、`schemaDiffTables.ts` 文件尾空行（`git diff --check` 干净）。


---

## 十五、迭代 E（第二轮对比评估报告缺陷修复）落地记录与评估结论（2027-01-01）

> 对应 [docs/DBX_DIFF_OPTIMIZATION_ROUND2.md](DBX_DIFF_OPTIMIZATION_ROUND2.md) 第三节所列残余差距与 4.3 发版前必做项。

- **语句超时策略可配置（3.1-1）**：`oxihelm-core::statement_timeout` 新增 `MAX_TIMEOUT_MS`（24 小时）、`StatementTimeoutPolicy::validated`、`try_set_policy` 与 `apply_overrides`；桌面端 `DesktopSettings` 增加 `readTimeoutMs` / `writeTimeoutMs`（缺省 60000 / 0，旧配置向后兼容，非法值读取时回退默认），`save_desktop_settings` 校验并即时应用到内核，启动时自动应用；设置 → 数据库新增「语句超时」区块（自 `SettingsWorkbench` 抽出 `EditorSettingsSection` 守住大文件门禁）；`oxh` 与 `oxihelm-mcp` 新增 `--read-timeout-ms` / `--write-timeout-ms` 及同名环境变量，越界启动即退出码 2 `(实测：core 单测 + CLI e2e + MCP e2e + 前端组件/e2e 共 15 项通过)`。
- **跨库传输 BLOB 保真（3.1-2）**：`ExportSink` 单元格类型升级为 `ExportCell::{Json, Bytes}`，SQLite BLOB / PostgreSQL BYTEA / MySQL BLOB·BINARY·GEOMETRY / SQL Server Binary / Oracle Bytes 在流式导出中保留原始字节，目标端经 `format_export_cell_literal` 渲染为方言十六进制字面量；文本占位列仍 fail-closed，Excel 导出保持占位文本 `(实测：SQLite→SQLite e2e + 单测；PostgreSQL 18.6 / MySQL 8.4 实库 BLOB 往返)`；ClickHouse 源二进制仍按 JSON 字符串语义未纳入保真通道 `(未验证)`。
- **autoCreate 结构补全（3.1-2）**：`map_structure_for_target` 映射可移植默认值（数值 / 标准字符串 / 布尔 / `CURRENT_TIMESTAMP`/`CURRENT_DATE`/`CURRENT_TIME`，去掉外层括号，方言相关表达式跳过）；新增 `build_auto_create_statements` 生成非主键普通/唯一索引（SQLite 自动索引名改写）与内联外键约束（`CONSTRAINT ... FOREIGN KEY` 内联进 `CREATE TABLE`，自动建表风控保持 L1；非 SQLite 目标仅当引用表已存在或自引用时复制）；`plan_auto_create` 负责异步可用性检查 `(实测：SQLite e2e + 单测；PostgreSQL 18.6 实库验证外键/索引/默认值生效)`。
- **写入吞吐（3.1-2）**：新增 `oxihelm-db::bulk_write::PgCopyWriter`，PostgreSQL 目标 append/replace 走专用连接复用 + `COPY ... FROM STDIN` 文本流批写（Upsert 自动回落 `INSERT ... ON CONFLICT`）；MySQL/MariaDB 单条 INSERT 超过 1 MB 对半自适应拆分；PostgreSQL / MySQL / MariaDB 默认批大小 1000 行（显式 `batchSize` 仍优先） `(实测：PostgreSQL 18.6 COPY/replace/upsert 实库回归；MySQL 8.4 2 MB 宽表拆为 4 批且数据零丢失)`；SQL Server Bulk Insert 未落地 `(未验证：本机无 SQL Server 实例与镜像)`。
- **文档口径同步（3.1-3）**：`CHANGELOG.md` 补齐迭代 A–C 与 E 条目并勘误 `[0.2.1]`；`docs/USER_GUIDE.md` 升级至 v0.2.1（含迭代 A–E）与 15 种连接类型；`docs/DBX_GAP_ANALYSIS.md` 口径对齐 IPC `193/193` 并移除已完成候选；本文档第九节与日期勘误；`docs/CLI_AND_MCP.md` 补充超时参数 `(实测)`。
- **实库冒烟（4.3-3）**：本地临时 Docker 容器上 `live_env_suite` 既有全链路（MySQL 8.4.13 / PostgreSQL 18.6 / Redis 8.10.2）与新增传输用例全部通过 `(实测)`；ClickHouse / SQL Server / Oracle / MongoDB 因本机无可用镜像或服务未做实库回归 `(未验证)`。
- **仍未在本轮落地的报告中优先级项**：SQL Server 手动事务 / 原生多结果 / EXPLAIN / tableRestore / 自定义 PEM，Oracle 索引·外键·DDL 元数据，MongoDB 集合管理与流式 BSON 恢复，Redis 跨库传输与备份还原，连接侧栏分组/置顶/外部客户端导入、SQL 编辑器 Vim/参数化、表设计器触发器/包含列/分区、备份调度 IANA 时区与关应用后 worker，以及 `vendor/oracle-rs` 上游 `deprecated` 警告与剩余 54 个基线大文件 — 留待后续迭代。
