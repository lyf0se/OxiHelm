# OxiHelm vs 开源 DBX：数据库工作台全量差距分析与深度优化路线

> **口径说明（2027-01-01 迭代 E 同步）**：本文是 `v0.2.0` 基线的历史评估快照；其中「后续候选 / 未实现」条目多数已在 `v0.2.1` 及迭代 A–E 落地并修正。当前实现与最新实测口径请以 [docs/DBX_DIFF_OPTIMIZATION.md](DBX_DIFF_OPTIMIZATION.md)、[docs/DBX_DIFF_OPTIMIZATION_ROUND2.md](DBX_DIFF_OPTIMIZATION_ROUND2.md) 与 `CHANGELOG.md` 为准（`pnpm verify:guard` 实测 IPC `193/193`）。
>
> 基线版本：`v0.2.0`（`dc6ea50`）  
> 对标对象：[t8y2/dbx](https://github.com/t8y2/dbx)（官网 [dbxio.com](https://dbxio.com/cn/docs/what-is-dbx)，官方 manifest 当前 89 个 driver profile，100+ 连接 profile）  
> 调研方式：DBX 官方文档 26 篇逐页阅读 + OxiHelm `crates/oxihelm-db` / `oxihelm-core` / `apps/src-tauri` / `apps/desktop/src/modules/dev` 全量源码审计。  
> 说明：DBX 官方明确「能连接 ≠ 支持所有高级功能」，菜单与能力由 driver capability 门控；本分析同样区分通用能力与方言限定能力。

---

## 一、总览结论

OxiHelm v0.2.0 在**轻量化（~5–8 MB）、零知识加密保险库、L0/L1/L2 三端统一风控、CLI + MCP 一体化**上具备 DBX 没有的差异化优势；Phase 1~3 完成后，高频能力与 DBX 的差距已从「代际」缩小到「深度与覆盖面」。

但源码审计发现两类问题：

1. **计划与实现不符（P0）**：`docs/DB_UPGRADE_PLAN.md` 把 M2.1~M2.2 全部标为已完成，实际有 6 项承诺未落地（详见第四节）。用户实测到的「数据库节点下只有表 / 视图两项」正是其中最直观的一项。
2. **深度与专业度差距（P1）**：DBX 在对象元数据层级、数据网格虚拟化、表结构编辑方言覆盖、连接只读与生产保护、跨连接数据传输、字段血缘/数据库文档等方面明显更深。

---

## 二、能力矩阵（v0.2.0 实测代码 vs DBX）

图例：✅ 已实现 ｜ 🟡 部分实现 ｜ ❌ 未实现 ｜ ⚠️ 计划声称完成但代码缺失

### 2.1 连接与网络

| 能力 | OxiHelm v0.2.0 | DBX | 差距与依据 |
| :--- | :--- | :--- | :--- |
| 原生驱动 | ✅ 7 种（MySQL/MariaDB、PostgreSQL、SQLite、Redis、MongoDB、ClickHouse、SQL Server）+ Oracle 仅端口探测 | 89 个 driver profile（34 native / 50 agent / 3 external / 2 file），含 Oracle / 达梦 / openGauss / DuckDB / Access / Doris / StarRocks 等 | 覆盖面差距主要在企业与国产数据库、文件型分析库；[DBX manifest](https://github.com/t8y2/dbx/blob/main/crates/dbx-core/assets/database-drivers.manifest.json) |
| SSH 跳板机隧道 | ✅ `russh` `direct-tcpip` 本地回环转发池（`oxihelm-ops/src/forward.rs`） | 私钥/密码/none、known_hosts 指纹校验、固定本地端口、共享隧道、多跳、SOCKS5/HTTP CONNECT/PHP HTTP 隧道 | 我们已覆盖核心场景；缺多跳、known_hosts 校验、代理复用；[DBX 隧道文档](https://dbxio.com/cn/docs/ssh-tunnel) |
| SSL/TLS | ✅ `DbSslMode`（Disabled/Preferred/Required/VerifyCa）全驱动统一 | 按引擎证书参数（SQL Server 证书链 + hostname 校验、Oracle Wallet、MongoDB SRV） | ⚠️ 计划承诺的 `sslCaPem`/`sslCertPem`/`sslKeyPem` 自定义证书未实现 |
| 连接只读模式 | ❌ 无连接级 `read_only` 字段 | 核心执行路径阻断写入，支持临时解锁 1/5 分钟、生产水印与逐次确认 | 我们有 PROD 红线口令（`oxihelm-ai/src/lib.rs:664`），但缺连接只读开关；[DBX 安全文档](https://dbxio.com/cn/docs/production-safety) |
| 连接分组/置顶/颜色 | 🟡 颜色、环境标签、搜索；无嵌套分组与置顶 | 嵌套分组、拖拽、批量移动、置顶、数据库级逻辑分组 | 中优先级体验差距 |
| 连接导入 | ❌ | 可从 Navicat / DBeaver / DataGrip / SQLark / RedisDesktopManager 导入 | 低优先级 |

### 2.2 对象树与元数据（本次重点）

| 能力 | OxiHelm v0.2.0 | DBX | 差距与依据 |
| :--- | :--- | :--- | :--- |
| 层级 | `连接 → 数据库 → 表/视图`（固定两组，`SchemaTree.tsx:62-66`） | `连接分组 → 连接 → Catalog/数据库 → Schema → 表/视图/例程/其他对象 → 字段/索引/外键/触发器` | **最直观差距**，也是 M2.1 未落地项；[DBX 对象树文档](https://dbxio.com/cn/docs/schema-browser) |
| 库下对象类型 | 仅表、视图 | 表、视图、例程（函数/存储过程/包）、序列、触发器组、索引分组、扩展、用户、任务；MongoDB 集合/索引/GridFS | ⚠️ 函数/触发器为 M2.1 明确承诺但缺失 |
| 表下子节点 | 无（元数据在独立标签页） | 字段、索引、外键、触发器；点字段/索引直达结构编辑器定位 | 导航效率差距 |
| 列/索引/外键元数据 | ✅ 列全驱动；索引 6 驱动；外键 MySQL/PG/SQLite/SQL Server | 同类元数据 + 行数/大小/创建时间等统计列 + 元数据显示设置 | ClickHouse/MongoDB 外键恒空；缺统计信息 |
| 对象浏览器（列表/网格批量） | ❌ | 列表/网格双视图、按类型/Schema/注释筛选、多选批量操作、DDL/源码侧栏 | 中高价值，大库场景明显 |
| 树内搜索/固定/拖拽引用/可见范围 | 🟡 仅连接侧栏按已加载名称过滤 | 节点级搜索（可下推驱动）、固定、拖字段到 SQL 编辑器、系统 Schema/前缀可见性配置 | 中优先级 |

### 2.3 表与结构管理

| 能力 | OxiHelm v0.2.0 | DBX | 差距与依据 |
| :--- | :--- | :--- | :--- |
| 表右键菜单 | ✅ 14 项（打开数据/结构/设计表/DDL/SELECT·INSERT 模板/复制表名/导出 SQL/CSV·JSON 导入/清空/删除/ER 图/Schema Diff） | 另含复制粘贴跨库、重命名表、UPDATE·DELETE 模板、字段血缘、数据库文档、传输数据、Dashboard/进程 | ⚠️「重命名表（L1）」为 M2.1 承诺但缺失 |
| 表结构视图 | ✅ 三区：字段 / 索引 / 外键 + 独立 DDL 页 | 五标签：字段 / 索引 / 外键 / 触发器 / DDL | 缺「触发器」区 |
| 可视化表设计器 | 🟡 columns + indexes 两页签，实时方言 DDL 预览 | 字段（拖拽排序/预设字段）、索引（包含列/过滤条件）、外键、触发器、DDL 预览 | ⚠️「外键页签」为 M2.2 承诺但缺失；改表模式禁用主键编辑；CH/SQL Server 落入 MySQL DDL 分支；[DBX 表结构文档](https://dbxio.com/cn/docs/table-structure) |
| 函数/过程/触发器源码浏览与编辑 | ❌ | 源码面板/弹窗、Oracle 系触发器启停/编译/完整源码编辑 | 本次先补只读浏览 |

### 2.4 查询与数据编辑

| 能力 | OxiHelm v0.2.0 | DBX | 差距与依据 |
| :--- | :--- | :--- | :--- |
| SQL 编辑器 | ✅ CodeMirror 6 + Schema 补全 + 片段收藏 + 历史 + AI 诊断 | 同类 + 语义诊断、未执行 DDL overlay、Vim 模式、参数化 SQL、`Ctrl+Click` 跳转 | 补全当前只依赖已打开表缓存（`DevWorkbench.tsx:2713`），未拉全库列目录 |
| 多结果集 | 🟡 前端按分句逐条执行模拟 Tab；PG `simple_query` 仅留最后结果集，SQLite 多语句仅返影响行数 | 多运行记录、横向标签/列表、固定结果、进度与取消 | 后端原生多结果集缺失 |
| 执行计划 | ✅ MySQL/PG/SQLite/ClickHouse 解析 + AI 索引建议 | 14 驱动，节点成本/预估行数/索引摘要；Oracle 会话已有计划诊断 | ClickHouse 仅把 `EXPLAIN PLAN` 文本按行塞成无类型节点 |
| 数据网格 | ✅ 行内双击编辑/新增草稿行/多选删除/可视化筛选/单元格抽屉/4 种行复制格式 | 虚拟滚动、列宽列序冻结、列格式化器、TSV 批量粘贴、克隆行、测试数据生成、XLSX 导出、按 WHERE 更新 | ⚠️「虚拟滚动」为计划目标但代码是全量 `<table>` + 各驱动 `MAX_PREVIEW_ROWS=500` 硬截断；[DBX 数据网格文档](https://dbxio.com/cn/docs/data-grid) |
| 结果导出 | CSV / JSON / SQL 转储 | 另含 TSV / Markdown / XLSX（超上限自动拆表） | 中优先级 |

### 2.5 迁移、分析与运维

| 能力 | OxiHelm v0.2.0 | DBX | 差距与依据 |
| :--- | :--- | :--- | :--- |
| 文件导入 | ✅ CSV/TSV/JSON/NDJSON/JSONL 向导，列映射、分批事务、进度取消 | 另含 Excel(.xlsx/.xls)、字面量 INSERT `.sql`、编码自动检测、失败继续逐行重试与错误清单 | Excel 与失败重试是高频业务诉求 |
| SQL 转储/导入 | ✅ 流式状态机、`DELIMITER`/`$$`、进度取消 | 另含多文件共享会话、`-- @include`、大 INSERT 按行拆分 | 覆盖核心场景 |
| 跨连接数据传输 | ❌ | 向导多表、复制粘贴、重建/追加/覆盖/Upsert、后台进度中心 | 高价值大缺口 |
| ER 图 | ✅ 纯 SVG、布局/缩放/导出 SVG | 另支持从指定表打开并追加表、保留布局、>10 字段折叠 | 我们已覆盖主路径 |
| Schema Diff | ✅ 跨库表/列/索引/外键差异 + 迁移 SQL 风控执行 | 另含视图/函数/序列/触发器、重命名检测、跨方言映射、部署/回滚脚本、数据行差异同步 | 对象范围与数据对比是后续方向 |
| 字段血缘 / 数据库文档 | ❌ | 四级可信度血缘；Markdown 笔记 + DBML/HTML 导出 | 纯前端可基于现有元数据低成本实现 |
| 会话监控 / Kill | ✅ MySQL/PG/ClickHouse/SQL Server 监控；MySQL/PG/SQL Server Kill | Dashboard / 进程视图；Oracle 会话诊断只读、不终止会话 | 我们在 Kill 上反而更完整（ClickHouse Kill 可补） |
| 定时备份与恢复 | 🟡 仅 `.oxhvault` 保险库备份（`SettingsWorkbench`） | MySQL/PG/openGauss 一致性只读快照定时备份、保留策略、按表恢复 | 数据库级定时备份缺失 |

### 2.6 安全与风控

OxiHelm 的 `L0/L1/L2` 静态解析（`sqlparser` AST）+ PROD 目标名口令 + 脱敏审计 + 桌面/MCP/CLI 共享服务端内核，在统一性上不输 DBX；DBX 更细的是**连接级只读、库级生产范围、临时解锁窗口、MCP 库级 allowlist**。

---

## 三、按用户价值的优化优先级

### P0 — 修复「计划声称完成但代码缺失」与最直观体验缺口

1. **对象树元数据扩展**：库下新增「函数 / 存储过程 / 触发器 / 序列 / 事件」只读分组，表下支持展开「字段 / 索引 / 外键 / 触发器」，点击查看定义。
2. **表设计器补外键页签**，并补全 ClickHouse / SQL Server 方言 DDL 分支与改表主键编辑。
3. **表结构视图补「触发器」区**。
4. **表右键补「重命名表（L1）」**。
5. **连接级只读开关 `readOnly`**，在服务端 `enforce_risk_guard` 强制阻断非 L0 写入，界面加开关与徽标。
6. **自定义 SSL CA / 客户端证书**（`sslCaPem` / `sslCertPem` / `sslKeyPem`），修复 M1.3 承诺缺口。

### P1 — 拉开专业度差距

7. 全库列目录懒加载，升级 CodeMirror Schema 补全（不再依赖已打开表缓存）。
8. 数据网格虚拟滚动 + 突破 500 行硬截断（分页/流式读取）。
9. 对象树节点级搜索、固定常用对象、系统库可见范围配置。
10. 数据库文档 / 数据字典一键生成（Markdown / HTML / DBML）。
11. 字段血缘 / 表依赖影响分析（基于已有外键元数据）。
12. 跨连接数据传输向导（结构/数据/仅结构）。
13. Excel(.xlsx) 导入导出与导入失败继续/错误清单。
14. ClickHouse 会话 Kill 与结构化 EXPLAIN。

### P2 — 长期差异化

15. 数据库级定时备份与恢复调度。
16. 后端原生多结果集与用户可控事务会话。
17. MongoDB 聚合管道 / 索引管理 / 批量文档 CRUD。
18. Oracle 原生驱动与国产数据库 profile 扩展。

---

## 四、`docs/DB_UPGRADE_PLAN.md` 看板勘误（逐条源码证据）

| # | 看板声称 | 源码证据 | 判定 |
| :---: | :--- | :--- | :--- |
| 1 | M2.1「对象树中增加函数/触发器只读节点浏览」 | `SchemaTree.tsx:62-66,124-265` 仅表/视图；`crates/oxihelm-db/src/` 无 ROUTINES/TRIGGERS 查询 | ⚠️ 缺失 |
| 2 | M2.1 表节点「重命名表（L1）」 | `SchemaContextMenu.tsx:210-378` 无该项 | ⚠️ 缺失 |
| 3 | M2.2「外键页签（引用表/列、ON DELETE / ON UPDATE）」 | `TableDesignerModal.tsx:55,171-215` 仅 columns/indexes；`ddlBuilder.ts:14-34` 无外键草稿 | ⚠️ 缺失 |
| 4 | M1.3「`crates/oxihelm-db/src/tunnel_bridge.rs` 本地隧道池」 | 文件不存在；功能落在 `oxihelm-ops/src/forward.rs:70` | ⚠️ 路径不符（功能已达成） |
| 5 | M1.3「`sslCaPem`/`sslCertPem`/`sslKeyPem`」 | `connection.rs:140-160`、`ConnectionModal.tsx:1055-1112`、`pool.rs:290` 均无 | ⚠️ 缺失 |
| 6 | 差距表「虚拟滚动」 | `TableDataGrid.tsx:154-850` 原生 `<table>`；各驱动 `MAX_PREVIEW_ROWS=500` | ⚠️ 缺失 |
| 7 | M2.2「索引页签主键增删」 | `TableDesignerModal.tsx:318` alter 模式禁用主键；`ddlBuilder.ts:134-137` 过滤主键索引 | 🟡 部分缺失 |
| 8 | M1.2「Schema 感知表/字段弹窗补全」 | `DevWorkbench.tsx:2713-2740` 仅用已打开表标签缓存 | 🟡 部分达成 |

同时看板 M3.3 的「对应提交」列仍写着「已合入 `main`」，实际提交为 `3b742b4`，一并勘误。

---

## 五、参考资料

- DBX：[GitHub 仓库](https://github.com/t8y2/dbx) · [什么是 DBX](https://dbxio.com/cn/docs/what-is-dbx) · [结构浏览与对象树](https://dbxio.com/cn/docs/schema-browser) · [对象浏览器](https://dbxio.com/cn/docs/object-browser) · [表结构编辑器](https://dbxio.com/cn/docs/table-structure) · [数据表格](https://dbxio.com/cn/docs/data-grid) · [查询编辑器](https://dbxio.com/cn/docs/query-editor) · [生产环境与写入安全](https://dbxio.com/cn/docs/production-safety) · [表数据导入](https://dbxio.com/cn/docs/table-import) · [数据传输](https://dbxio.com/cn/docs/data-transfer) · [Schema 与数据对比](https://dbxio.com/cn/docs/schema-diff) · [字段血缘](https://dbxio.com/cn/docs/field-lineage) · [数据库文档](https://dbxio.com/cn/docs/database-docs) · [SQL 快捷操作](https://dbxio.com/cn/docs/sql-quick-actions)
- OxiHelm：[数据库升级计划](DB_UPGRADE_PLAN.md) · [变更日志](../CHANGELOG.md)

---

## 六、P0 深度优化落地记录（本轮已完成）

对照上表 P0 清单，本轮已全部落地并通过前后端全量质量门禁：

| 项 | 落地内容 | 关键位置 |
| :--- | :--- | :--- |
| P0-1 对象树元数据扩展 | 新增 `DbObjectNode`（含 `parentTable`），MySQL / PostgreSQL / SQLite 按库读取**函数、存储过程、触发器、序列、事件**及定义；`db_list_database_objects` 全链路（Core → Tauri → bridge）；前端库下渲染 7 类分组并支持只读定义弹窗 | `crates/oxihelm-types/src/db.rs`、`crates/oxihelm-db/src/{mysql,postgres,sqlite,lib}.rs`、`apps/desktop/src/modules/dev/SchemaTree.tsx`、`DbObjectDefinitionModal.tsx` |
| P0-2 表设计器外键页签 | 新增 `foreignKeys` 页签与多方言 FK DDL 生成（MySQL/PG/SQLite/SQL Server），SQLite 修改外键安全拦截；改表主键编辑限制如实标注 | `TableDesignerModal.tsx`、`ddlBuilder.ts` |
| P0-3 表结构触发器区 | 表结构视图新增「关联触发器」区，展示名称/定义并支持一键复制；驱动补齐 `parentTable` 精确关联 | `TableStructureView.tsx`、`TableViewer.tsx`、`DevWorkbench.tsx` |
| P0-4 重命名表（L1） | 表/视图右键新增「重命名（L1）」，多方言安全转义，经风控确认后执行并同步标签与刷新树 | `SchemaContextMenu.tsx`、`renameSchemaObject.ts` |
| P0-5 连接级只读开关 | `read_only` 字段 + 保险库幂等迁移 + `enforce_risk_guard` 服务端强制阻断所有非 L0 写入（确认口令不可绕过）+ 连接弹窗开关与侧栏徽标 | `crates/oxihelm-types/src/connection.rs`、`oxihelm-vault/src/lib.rs`、`oxihelm-core/src/lib.rs`、`ConnectionModal.tsx`、`ConnectionSidebar.tsx` |
| P0-6 自定义 SSL 证书 | `sslCaPem` / `sslCertPem` / `sslKeyPem` 保险库加密持久化与幂等迁移；MySQL/Redis 自定义根 CA、PostgreSQL 自定义 CA + PKCS#8 客户端身份；连接池指纹纳入 PEM 哈希；连接弹窗输入框（私钥掩蔽且禁止日志输出） | `crates/oxihelm-db/src/{pool,postgres}.rs`、`ConnectionModal.tsx` |

验证结果：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace --exclude oxihelm-desktop`、`cargo test -p oxihelm-desktop`、`pnpm --filter @oxihelm/desktop run typecheck / lint / test`（37 文件 / 133 用例）、`pnpm build` 全绿。新增端到端用例覆盖只读连接服务端拦截与 SQLite 触发器对象元数据。

## 七、P1 深度优化落地记录（本轮已完成）

| 项 | 落地内容 | 关键位置 |
| :--- | :--- | :--- |
| P1-7 全库列目录懒加载 | 新增 `dbTableColumnsBulk`（并发 8、最多 200 表、单表失败跳过），`buildCmSchema` 合并全库列目录与已打开表结构；未打开的表也能获得带类型/注释的字段补全 | `crates/oxihelm-db/src/lib.rs`、`oxihelm-core/src/lib.rs`、`apps/desktop/src/modules/DevWorkbench.tsx` |
| P1-8 虚拟滚动 + 2000 行上限 | 各驱动 `MAX_PREVIEW_ROWS` 500 → 2000；`TableDataGrid` 与 `SqlResultPanel` 零依赖虚拟滚动（460px 容器 / 34px 行高 / 12 行缓冲），保留行编辑、选中、右键与分页语义 | `crates/oxihelm-db/src/*.rs`、`TableDataGrid.tsx`、`SqlResultPanel.tsx` |
| P1-10 数据库文档 / 数据字典 | 一键生成 Markdown / 自包含 HTML（含目录与 XSS 转义）/ DBML（含 `Ref` 推导），预览、复制与下载 | `databaseDocs.ts`、`DatabaseDocsModal.tsx`、`DevWorkbench.tsx` |
| P1-11 字段血缘 / 表依赖影响 | 外键精确血缘 + 同名类型兼容推测、上下游递归影响与防环、置信度筛选、点击跳表 | `fieldLineage.ts`、`FieldLineageModal.tsx`、`FieldLineageLoader.tsx`、`DevWorkbench.tsx` |
| P1-14 ClickHouse 会话 Kill | `KILL QUERY WHERE query_id = ...` 白名单严格校验（1–255 位 `[A-Za-z0-9_-]`），会话列表 `query_id → sessionId` 全链路与 L1/L2 风控 | `crates/oxihelm-db/src/diagnostics.rs`、`clickhouse.rs`、`oxihelm-core/src/lib.rs` |

验证结果：Rust `fmt` / `clippy -D warnings` / 全量测试（含 2020 行 2000 行截断、ClickHouse Kill 端到端、SQLite 批量列目录）、前端 `typecheck` / `lint` / **40 文件 154 用例** / `pnpm build` 全绿。

**后续（P2 / 剩余 P1）**：对象浏览器批量操作、跨连接数据传输向导、Excel(.xlsx) 导入导出、定时数据库备份与恢复调度、多结果集后端原生支持、MongoDB 聚合管道/索引管理。

---

## 八、P2 落地记录（本轮已完成）

| 项 | 落地内容 | 关键位置 |
| :--- | :--- | :--- |
| 对象浏览器 | 列表/网格双视图、类型筛选/搜索/排序、多选批量复制名称与 DDL、Markdown 清单导出与详情侧栏 | `objectBrowser.ts`、`ObjectBrowserModal.tsx` |
| 跨连接数据传输向导 | 源连接/目标连接/目标表选择与预览（≤2000 行）、多方言 `SELECT`/`INSERT` 转义防注入、仅追加/先清空模式、分批 ≤200 行走 `dbExecuteBatchTx` 与 L1/L2 风控 | `dataTransfer.ts`、`DataTransferModal.tsx` |
| MongoDB 聚合与索引 | 只读聚合管道（拒绝 `$out`/`$merge`）与结果预览、索引列表/新增（L1）/删除（L2，禁删 `_id_`）；以独立子模块落地满足大文件止血门禁 | `crates/oxihelm-db/src/mongo_admin.rs`、`oxihelm-core/src/mongo_admin.rs`、`oxihelm-types/src/mongo_admin.rs`、`MongoAdminTools.tsx` |
| 工程门禁合规修复 | 拆分 `DevAnalysisTools.tsx`、`useBulkColumns.ts` 等子模块，消除 `transition-all` 与基线大文件膨胀 | `DevAnalysisTools.tsx`、`useBulkColumns.ts`、`DatabaseDocsModal.tsx` |

验证结果：仓库原生全量门禁 **`pnpm verify:full` 10/10 全部通过**（IPC 双向一致性 172/172（v0.2.0 当时口径；迭代 E 实测已为 193/193）、600 行大文件止血、代码卫生红线、Biome Lint、TypeScript 类型检查、Vitest 全量单测、`cargo fmt`、`clippy -D warnings`、Rust Workspace 单测、`pnpm build`），另 `cargo test -p oxihelm-desktop` 通过。

**原「长期 P2 后续候选」均已落地**：Excel(.xlsx) 导入导出、数据库定时备份与恢复调度、后端原生多结果集与用户可控事务会话、Oracle 原生驱动扩展均已随 `v0.2.1` 合入（发布时存在的实现偏差已由迭代 A–D 逐项修复，见 `docs/DBX_DIFF_OPTIMIZATION.md` 与 `CHANGELOG.md`）。
