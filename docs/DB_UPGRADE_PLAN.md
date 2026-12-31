# OxiHelm 数据库工作台全面升级开发文档

> 制定日期：2026-12-30  
> 基线版本：`v0.1.8`  
> 目标：在保持 OxiHelm 轻量化（~5–8 MB）、本地零知识加密与 L0/L1/L2 统一风控优势的基础上，将数据库工作台（`oxihelm-db` + `DevWorkbench`）打磨至对标甚至超越开源 **DBX**、TablePlus 等专业客户端的水准。

---

## 一、现状盘点与核心差距

### 1. OxiHelm 已有优势（必须保留并放大）
- **三端统一风控闭环**：SQL 静态解析 + `L0 / L1 / L2` 分级确认 + 生产环境（`PROD`）红线口令 + 脱敏审计日志。
- **零知识加密保险库**：`Argon2id + AES-256-GCM + AAD`，内存密钥自动清零。
- **行内数据编辑体验**：支持表查看器行内双击修改、顶部新增草稿行、多选删除、事务级批量提交（`db_execute_batch_tx`）。
- **特色能力**：Redis `db0–db15` 键空间自动探测 + Java 序列化对象/JSON/Hex 多视图解码；流式 SQL 转储/导入与进度取消；内建 `oxh` CLI 与只读默认 MCP Server。

### 2. 对标开源 DBX 的 7 大核心缺口

| 维度 | 当前状态（v0.1.8） | 目标能力（对标 DBX / 专业客户端） |
| :--- | :--- | :--- |
| **数据网格与筛选** | 表头筛选仅作用于当前页；无单元格详情抽屉；右键仅支持复制单格 | 服务端可视化条件筛选构建器（`WHERE` 生成）、右侧 JSON/长文本/时间戳详情抽屉、选中行多格式复制（`INSERT` / `JSON` / `Markdown` / `TSV`）、虚拟滚动 |
| **SQL 编辑器** | 自制 `<textarea>` + 底部静态补全条；无语法高亮与片段管理 | 升级 **CodeMirror 6**（语法高亮、Schema 感知表/字段弹窗补全、括号配对、光标单条语句执行、多结果集 Tab、SQL 片段收藏） |
| **网络连接与安全** | `oxihelm-db` 不支持 SSH 跳板机隧道转发与自定义 SSL/TLS 证书 | 复用现有 `russh` 实现数据库连接一键走 SSH 隧道 + SSL/TLS 模式（适配云 RDS / Supabase / Neon） |
| **对象与表结构管理** | 结构页仅只读查看字段与 DDL；对象树仅表/视图且无右键菜单 | 对象树扩展右键快捷菜单、可视化表设计器（新建表、增删改列、索引/主键/外键，DDL 预览走风控） |
| **数据导入导出** | 仅支持 `.sql` 导入/转储与 CSV/JSON 导出 | 增加 CSV / JSON 向导式导入到表（自动类型推断、列映射、分批事务写入与进度取消） |
| **性能诊断与可视化** | 仅返回耗时与原始结果集 | `EXPLAIN` 执行计划可视化 + AI 索引优化建议、活跃会话监控与慢查询 Kill、ER 关系图（SVG）、Schema Diff 结构对比 |
| **原生引擎覆盖** | 实际驱动仅 MySQL/MariaDB、PostgreSQL、SQLite、Redis 4 种 | 补齐 MongoDB、ClickHouse、SQL Server 原生驱动；支持拖拽本地 CSV/JSON/Parquet 文件即查 |

---

## 二、总体架构与工程原则

1. **轻量化优先**：前端编辑器采用按需组装的 **CodeMirror 6**（不引入数十 MB 的 Monaco Editor）；Rust 侧新增驱动均优先采用纯 Rust 异步 crate，不引入本地动态库构建负担。
2. **风控绝不绕过**：所有新增的写操作（可视化 DDL 变更、表清空/删表、CSV/JSON 导入、Kill 会话、MongoDB 文档写入）必须经过 `oxihelm-core` 统一风控评估（L1 二次确认 / L2 生产红线口令）并写入本地审计日志。
3. **向后兼容**：新增连接字段（如 `sshTunnelConnectionId`、`sslMode`）使用 `#[serde(default)]` 保证旧保险库 SQLite 零迁移无感兼容。
4. **小步快跑、每步必测**：拆分为 3 个阶段共 10 个独立里程碑（`M1.1` ~ `M3.3`），每个里程碑独立补齐单元测试、通过全量前后端校验后独立提交，并实时更新本文档进度看板。

---

## 三、分阶段迭代计划

### Phase 1：日常开发核心体验跃升（体感提升最大）

#### M1.1 数据网格增强：可视化筛选构建器 + 单元格详情抽屉 + 多格式行复制
- **目标**：解决大表手写 `WHERE` 麻烦、长 JSON/文本/时间戳看不清、导出测试数据不顺手三大高频痛点。
- **核心功能**：
  1. **可视化筛选构建器（`TableVisualFilterBar`）**：
     - 在表查看器筛选栏新增「条件构建器」开关，支持添加多条规则（列名 + 运算符 `=` / `!=` / `>` / `>=` / `<` / `<=` / `LIKE` / `NOT LIKE` / `IN` / `IS NULL` / `IS NOT NULL` + 值），支持 `AND` / `OR` 组合；
     - 自动按当前方言（MySQL 反引号 / PG 与 SQLite 双引号）安全转义并生成 `WHERE` 子句同步回输入框，点击应用直接查服务端；
     - 与现有手写 `WHERE` 完全兼容（老用例零破坏）。
  2. **右侧单元格详情查看器（`CellInspectorDrawer`）**：
     - 单元格右键点击「查看单元格详情」或点击行内详情图标，在表查看器右侧打开可关闭的详情抽屉（不遮挡表格）；
     - 自动识别 JSON 字符串（支持一键格式化 / 压缩 / 校验）、Unix 时间戳（10 位秒 / 13 位毫秒自动换算本地与 UTC 时间）、`NULL` 与二进制占位符；
     - 展示列元数据（类型、是否主键、可否 NULL、默认值、注释）与字符/字节长度统计；
     - 非只读视图且非二进制列时，支持在抽屉内直接编辑 JSON/长文本并写入行内待提交草稿（`pendingEdits`），统一走事务批量提交与风控。
  3. **多格式行复制（`TableContextMenu` + 工具栏快捷复制）**：
     - 支持对当前行或 Ctrl/Shift 多选行一键复制为：
       - `INSERT INTO ... VALUES ...`（按当前连接方言精确转义，可直接贴去另一个库执行）；
       - `JSON`（单行对象或多行数组）；
       - `Markdown 表格`（直接贴进文档/飞书/Issue）；
       - `TSV`（直接贴进 Excel / 飞书表格）。
- **主要涉及文件**：
  - `apps/desktop/src/modules/dev/gridFormatters.ts`（新建：可视化筛选 SQL 生成、多格式行序列化、JSON/时间戳检测纯函数）
  - `apps/desktop/src/modules/dev/TableVisualFilterBar.tsx`（新建）
  - `apps/desktop/src/modules/dev/CellInspectorDrawer.tsx`（新建）
  - `apps/desktop/src/modules/dev/TableViewer.tsx`、`TableContextMenu.tsx`、`DevWorkbench.tsx`
  - `apps/desktop/src/modules/dev/gridFormatters.test.ts`（新建单元测试）
- **验收标准**：
  - 纯函数单测覆盖所有运算符、方言转义、JSON/时间戳识别、4 种行复制格式；
  - 既有 70 项前端测试全部通过，新增组件交互可正常筛选、查看/编辑 JSON 单元格、复制多格式行。

#### M1.2 SQL 编辑器升级：CodeMirror 6 + Schema 智能补全 + 光标单条执行 + 片段收藏
- **目标**：彻底替换 `<textarea>`，提供专业 IDE 级 SQL 编写体验。
- **核心功能**：
  1. 接入 CodeMirror 6（`@codemirror/view`、`@codemirror/state`、`@codemirror/lang-sql`、`@codemirror/autocomplete`、`@codemirror/commands`），适配 OxiHelm 4 套主题（浅色/暖白/深海/极夜）与字体/缩进/换行偏好设置。
  2. **Schema 感知智能补全**：将当前连接已加载的库、表、视图与缓存字段元数据注入 `sql({ schema })`，实现输入表名/别名加 `.` 时在光标旁弹出字段补全（含类型提示）。
  3. **智能语句拆分与光标单条执行**：
     - 选中文本时执行选中部分；
     - 未选中文本时，支持「执行当前光标所在语句」与「执行全部语句（多语句顺序执行 + 多结果集 Tab 切换）」。
  4. **SQL 收藏片段（Snippets）**：支持将常用查询保存为带标题/标签的片段，按连接或全局快速检索插入，持久化在本地存储。
  5. **报错联动 AI 诊断**：SQL 执行出错时，在错误提示条旁增加「AI 一键诊断并修复」按钮，带入报错信息、当前 SQL 与相关表 Schema 给 AI 助手。
- **主要涉及文件**：
  - `apps/desktop/package.json`（引入 CodeMirror 6 核心包）
  - `apps/desktop/src/modules/dev/SqlCodeMirror.tsx`（新建）
  - `apps/desktop/src/modules/dev/SqlSnippetsModal.tsx`（新建）
  - `apps/desktop/src/lib/sqlSplit.ts`（新建：尊重引号/注释的 SQL 语句分割器 + 单元测试）
  - `apps/desktop/src/modules/dev/SqlEditorPanel.tsx`、`SqlResultPanel.tsx`、`DevWorkbench.tsx`

#### M1.3 数据库经由 SSH 跳板机隧道连接 & SSL/TLS 选项
- **目标**：打通生产/测试环境内网数据库与云数据库（RDS / Neon / Supabase）的直连能力。
- **核心功能**：
  1. **共享类型与配置扩展**（`oxihelm-types` / `oxihelm-vault`）：
     - `ConnectionSummary` / `SaveConnectionInput` 增加可选 `ssh_tunnel_connection_id: Option<String>` 与 `ssl_mode: Option<DbSslMode>`（`Disabled` / `Preferred` / `Required` / `VerifyCa`），所有字段 `#[serde(default)]` 向后兼容。
     - 敏感凭证 JSON 支持可选 `sslCaPem` / `sslCertPem` / `sslKeyPem`。
  2. **纯 Rust 本地隧道转发池**（`crates/oxihelm-db/src/tunnel_bridge.rs`）：
     - 复用 `oxihelm-ops` 中的 `russh` 连接配置，按 `(ssh_conn_id, target_host, target_port)` 在本机 `127.0.0.1:0` 建立动态端口转发；
     - 自动复用、断线重建，在锁定保险库、删除/编辑连接或退出应用时自动回收。
  3. **驱动适配**：MySQL (`mysql_async`)、PostgreSQL (`tokio-postgres` + `rustls`)、Redis (`redis`) 均支持透明走隧道地址与 SSL/TLS 参数。
  4. **前端配置 UI**：`ConnectionModal` 在数据库类型下提供「高级网络（SSH 跳板机选择 + SSL 模式）」折叠区。

---

### Phase 2：从“能查”升级到“能管”

#### M2.1 对象树右键菜单与扩展对象节点
- **目标**：让左侧对象树具备完整数据库管理入口。
- **核心功能**：
  1. 左侧树支持右键菜单：
     - **库节点**：新建查询、刷新表列表、导出整库 SQL、导入 SQL、新建表、删除库（L2）；
     - **表节点**：打开数据、查看结构/DDL、生成 `SELECT / INSERT / UPDATE` 模板、复制表名、导出单表 SQL、CSV/JSON 导入、重命名表（L1）、清空表 `TRUNCATE`（L2）、删除表 `DROP`（L2）。
  2. 扩展 `DbTableStructure` 返回**索引列表（`DbIndexMeta`）**与**外键列表（`DbForeignKeyMeta`）**，并在对象树中增加函数/触发器只读节点浏览。

#### M2.2 可视化表结构设计器（新建表 / 改列 / 索引 / 外键）
- **目标**：无需手写繁琐 `ALTER TABLE` 即可可视化建模与改表，同时坚守风控底线。
- **核心功能**：
  1. 「新建表」向导与「编辑表结构」模式：表格化编辑列名、类型（按 MySQL/PG/SQLite 给出常用类型下拉）、长度/精度、非空、主键、自增、默认值、注释。
  2. 索引页签（主键/唯一/普通索引增删）与外键页签（引用表/列、`ON DELETE` / `ON UPDATE`）。
  3. 底部实时生成待执行 DDL 预览（`CREATE TABLE` / `ALTER TABLE`），点击保存统一经 `oxihelm-core` L1/L2 风控弹窗确认后执行。

#### M2.3 CSV / JSON 向导式数据导入到表
- **目标**：补齐业务最常用的 CSV/JSON 批量入库能力。
- **核心功能**：
  1. 新增后端命令 `db_preview_data_file`（读取前 20 行 + 推断列头与类型）与 `db_import_data_file`（分批 200 行事务写入，支持进度事件与中途取消，走风控确认）。
  2. 前端向导弹窗：选文件 → 分隔符/编码/首行表头选项 → 源列到目标表列映射（支持跳过列、空值转 `NULL`、冲突策略）→ 进度条与失败行报告。

#### M2.4 查询性能诊断（EXPLAIN 可视化 + AI 索引建议 + 活跃会话监控）
- **目标**：内置轻量 DBA 诊断能力。
- **核心功能**：
  1. SQL 编辑器工具栏新增「执行计划（EXPLAIN）」按钮：自动按引擎运行 `EXPLAIN FORMAT=JSON`（MySQL）/ `EXPLAIN (FORMAT JSON)`（PG）/ `EXPLAIN QUERY PLAN`（SQLite），渲染层级卡片树，**标红全表扫描与高估行数**。
  2. 执行计划面板内置「AI 优化建议」按钮，一键将执行计划 + 表索引结构发给 AI 助手给出建索引/改写方案。
  3. 新增「会话监控」抽屉：展示 `SHOW FULL PROCESSLIST` / `pg_stat_activity`，支持按耗时排序、筛选慢查询，支持经 L1/L2 风控 Kill 会话。

---

### Phase 3：追平并超越 DBX 的进阶亮点

#### M3.1 补齐原生数据库驱动（MongoDB / ClickHouse / SQL Server）
- **MongoDB**：引入纯 Rust `mongodb` crate，实现数据库/集合树、文档分页浏览、Filter/Sort JSON 查询、文档行内/弹窗 CRUD（走风控）。
- **ClickHouse**：通过 HTTP JSONCompact 接口轻量实现库表树、DDL、大表查询与执行统计（几乎零体积增量）。
- **SQL Server**：引入纯 Rust `tiberius`，实现库表树、表结构、分页查看与 SQL 执行。

#### M3.2 ER 关系图与 Schema Diff 结构对比
- **ER 关系图**：读取库内全部表字段与外键元数据，前端基于纯 SVG 实现自动布局、缩放平移、连线高亮、点击定位到表与导出 SVG。
- **Schema Diff**：选定源库与目标库，逐表逐列逐索引对比差异（新增/删除/类型变更），可视化展示变更清单并一键生成可执行迁移 SQL 脚本。

#### M3.3 本地数据文件即拖即查（CSV / JSON / Parquet）
- 支持将本地 `.csv` / `.json` / `.sqlite` 文件直接拖入开发工作台打开为临时数据标签页预览与筛选；
- 评估按需引入本地查询引擎（SQLite 临时表或轻量 DuckDB 绑定），支持对本地文件直接编写 SQL 聚合分析并导出。

---

## 四、实施进度看板

| 阶段 | 里程碑 | 内容摘要 | 状态 | 对应提交 |
| :---: | :---: | :--- | :---: | :--- |
| **Phase 1** | **M1.1** | 数据网格增强（可视化筛选构建器 + 单元格详情/JSON 抽屉 + 多格式行复制） | ✅ 已完成 | `d1ab3f7` |
| **Phase 1** | **M1.2** | SQL 编辑器升级（CodeMirror 6 + Schema 智能补全 + 光标单条执行 + 片段收藏） | ✅ 已完成 | `ab4168b` |
| **Phase 1** | **M1.3** | 数据库 SSH 跳板机隧道连接 + SSL/TLS 配置（含自定义 CA / 客户端证书 PEM） | ✅ 已完成 | `8704945` / `79543ba` / P0 补齐 |
| **Phase 2** | **M2.1** | 对象树右键菜单与索引/外键/函数/触发器/序列/事件对象扩展 + 重命名表（L1） | ✅ 已完成 | `bd93d4d` / P0 补齐 |
| **Phase 2** | **M2.2** | 可视化表结构设计器（建表 / 改列 / 索引 / 外键 + 风控 DDL 预览） | ✅ 已完成 | `c153b86` / P0 补齐 |
| **Phase 2** | **M2.3** | CSV / JSON 向导式数据导入到表 | ✅ 已完成 | `a62c627` |
| **Phase 2** | **M2.4** | EXPLAIN 执行计划可视化 + AI 索引建议 + 活跃会话监控 | ✅ 已完成 | `ba3a5b7` / `1010201` |
| **Phase 3** | **M3.1** | MongoDB / ClickHouse / SQL Server 原生驱动 | ✅ 已完成 | `2c83f82` |
| **Phase 3** | **M3.2** | ER 关系图（SVG）与 Schema Diff 结构对比 | ✅ 已完成 | `a1341d2` |
| **Phase 3** | **M3.3** | 本地 CSV / JSON / Parquet 文件拖拽即查 | ✅ 已完成 | `3b742b4` |

> 对标开源 DBX 的全量差距盘点与后续优化路线见 [docs/DBX_GAP_ANALYSIS.md](DBX_GAP_ANALYSIS.md)。P0 承诺项与 P1 高频项（虚拟滚动 / 2000 行上限、全库列目录补全、数据库文档、字段血缘、ClickHouse Kill）已全部补齐。
