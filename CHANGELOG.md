# 更新日志（Changelog）

本项目遵循 [语义化版本（Semantic Versioning）](https://semver.org/lang/zh-CN/) 规范。

## [Unreleased] - 迭代 A–F（止血 → 正确性 → 体验追平 → 三端同源 → 第二轮报告缺陷修复 → 中优先级补齐） - 2027-01-01

### 迭代 F：第二轮对比评估报告 3.2 中优先级补齐（2027-01-01）

#### 引擎能力代差（3.2-4）
- **Oracle**：表结构补齐索引、外键与本地合成的 `CREATE TABLE` DDL（含非主键索引/外键 `ALTER TABLE`）；
  `list_database_objects` 通过 `ALL_SOURCE` / `ALL_TRIGGERS` / `ALL_SEQUENCES` 填充函数·过程·触发器定义、触发器所属表与序列 DDL，不再静默吞错；
  新增 `EXPLAIN PLAN` + `PLAN_TABLE` 结构化执行计划、`V$SESSION` 活跃会话与 `ALTER SYSTEM KILL SESSION`（`SID,SERIAL#` 严格校验）；
  原生多结果集与手动事务会话接入 `TxBackend::Oracle`；自定义 CA 与 mTLS 客户端证书经本地 `oracle-rs` 内存 PEM 补丁接入（不落盘）。
- **SQL Server**：原生多结果集（复用同一次 TDS token 流）、手动事务会话（`TxBackend::Mssql`）、`SET SHOWPLAN_ALL ON` 执行计划树解析、
  按表恢复启用（方括号标识符与 `SET IDENTITY_INSERT` 保留）及事务化 SQL 导入（`SAVE TRANSACTION` / `ROLLBACK TRANSACTION` 保存点）、
  自定义 CA 与 mTLS 客户端证书经本地 `tiberius` 内存 PEM 补丁接入。
- **自定义 PEM / mTLS 扩展**：新增 `tls_pem` 统一读取与成对校验（只填证书或私钥一半时明确报错）；Redis 支持 mTLS（`ClientTlsConfig`）；
  MongoDB 支持自定义 CA 与 mTLS（进程私有临时目录 + 连接失效/锁库清理）；SQL Server / Oracle 支持 CA 与 mTLS。
  MySQL / MariaDB 仍仅支持自定义 CA（`mysql_async` native-tls 客户端身份仅接受 PKCS#12，未切换 TLS 后端）。

#### 桌面长尾体验（3.2-5）
- **连接侧栏**：置顶连接、嵌套连接分组（新建根/子分组、移动连接、折叠、删除分组不删连接）与拼音首字母搜索（基于 ICU 拼音排序，零新增依赖），偏好持久化到 `localStorage`。
- **SQL 编辑器**：ClickHouse 专用方言（补齐 `PREWHERE` / `SETTINGS` / `FINAL` / 类型与聚合函数）、Vim 键位模式切换（`@replit/codemirror-vim`，离线打包）、
  命名参数 `:name` 参数化执行（跳过字符串/注释/`::`/`:=`，按方言转义并支持 NULL）、CTE 未使用列淡化（保守启发式，仅限定列引用时生效）。
- **定时备份**：调度时区支持 IANA 时区名（复用依赖树已有纯 Rust `jiff` 捆绑时区数据库，含夏令时前跳/回拨处理），兼容 UTC 固定偏移。
  因零知识边界约束，仍不提供关应用后独立 worker。

#### 维护债务（3.2-6）
- 修复 `vendor/oracle-rs` 上游 `deprecated` 编译告警（显式 `builder_with_provider` + ring provider），`cargo check` 零告警。
- 大文件拆解继续推进：`sql_io.rs` 596 行退出 600 行基线；`diagnostics.rs` 1081 → 906、`sqlserver.rs` 941 → 924、`mongodb_driver.rs` 734 → 716、
  `DevWorkbench.tsx` 3414 → 3412，上帝文件基线条目 54 → 53 条（新增 `diagnostics_sqlite.rs` / `diagnostics_sqlserver.rs` / `multi_query_mssql.rs` / `sql_import_tx.rs` / `sqlserver_tls.rs` / `mongo_tls.rs` / `pool_redis.rs` / `tls_pem.rs` / `oracle_structure.rs` / `oracle_objects.rs` / `oracle_diagnostics.rs` / `oracle_tls.rs`）。

#### 复审修复（Neno Request Changes：5 P1 + 5 P2 + P3 全量闭环）
- **P1**：
  1. SQL Server 多结果与事务控制改用 `client.simple_query`（TDS SQL Batch）替代 `sp_executesql` RPC，保留 `SET IDENTITY_INSERT ... ON` / `USE` / `#temp` 等会话级状态（按表恢复与事务化导入在真库生效）。
  2. Oracle `EXPLAIN PLAN` 的 `STATEMENT_ID` 改为定长 ≤30 字符短格式（`OXH_<pid hex>_<48 位纳秒 hex>`，最长 25 字符），避免 ORA-12899。
  3. Oracle 合成 DDL 先输出 `DEFAULT` 再输出 `NOT NULL`（避免 ORA-00907），补共存单测。
  4. Redis TLS 拆分回归修复：`effective_ssl_plan` 仅按自定义 CA 判定；恢复 `Opportunistic` 未配 CA 允许自签；mTLS 未配 CA 不再强制校验证书链；配置自定义 PEM 时禁止明文降级。
  5. MongoDB TLS 改为 RAII 临时文件守卫（`Client::with_options` 构造期同步读取 PEM 后立即删除文件与专属目录，Unix 目录 0700/文件 0600 原子创建，不依赖退出清理）；预校验改用与驱动后端一致的 `rustls-pemfile`（接受 ECDSA/RSA PKCS#8，不再被 Windows SChannel 误拒）。
- **P2**：
  6. Oracle 会话活跃判定改用 `V$SESSION.STATUS`（`ACTIVE/INACTIVE`），修正真实库 `is_slow` 恒 `false`。
  7. Oracle SSL 模式对齐：`Required` 无自定义 CA 放行自签（`verify_server=false` 在本地 `oracle-rs` 补丁中真正生效）；`Preferred` 配置自定义 CA/mTLS 时启用 TLS 而非静默明文。
  8. 本地 `tiberius` 补丁 `split_cert_blocks` 剥离 `BEGIN CERTIFICATE` 前导注释/空行（与 `tls_pem.rs` 同口径）。
  9. 参数化 SQL 按方言区分词法：数值不加引号（`LIMIT :limit` / 整型列）、反斜杠转义与 `#` 行注释仅 MySQL 家族（保留 PG `#>` / `#>>` JSON 操作符），`SqlEditorPanel` 传入当前连接类型。
  10. CTE 未使用列淡化修复 3 处：多行/Tab `AS` 别名偏移按实际匹配反推；`alias.*` 与 `alias.col` 正则大小写不敏感；外层混用非限定列引用（`SELECT c.id, name FROM c`）不再误淡化。
- **P3**：侧栏操作栏支持 `group-focus-within` 与 `text-2xs`；分组深度上限隐藏 `+`、折叠态可直接新建子分组并展示空名称/重复/超深错误；搜索过滤隐藏空分组并强制展开命中分组；修正 `backupScheduleUi` 注释为 `jiff`；Oracle 计划同时保留 `ACCESS_PREDICATES` 与 `FILTER_PREDICATES`；Oracle 外键读取 `rc.OWNER` 并在跨 Schema 引用 DDL 中保留；Oracle 首关键字识别跳过前导注释/块注释。

#### 未纳入本轮（留待后续迭代）
- NoSQL 深度能力：MongoDB 集合管理、批量文档 CRUD 与流式 BSON 恢复；Redis 跨库传输与备份还原。
- MySQL / MariaDB mTLS（需 PKCS#12 身份材料或调整 TLS 后端）；Oracle 数据导入 / 表设计器 / 传输目标端。
- 桌面：外部客户端（Navicat / DBeaver / DataGrip）配置导入、多结果集对比、表设计器触发器页签 / 索引包含列与过滤条件 / 分区表。
- 剩余 53 个基线大文件继续拆解。

### 迭代 E：第二轮对比评估报告缺陷修复（2027-01-01）

#### 语句超时策略可配置（桌面 / CLI / MCP 三端同源）
- `StatementTimeoutPolicy` 新增范围校验（0–86400000 ms，0 表示不设限）与统一 `try_set_policy` / `apply_overrides` 入口；
  桌面设置 `DesktopSettings` 新增 `readTimeoutMs`（默认 60000）与 `writeTimeoutMs`（默认 0），随 `save_desktop_settings` IPC 持久化并即时生效、启动时自动应用，损坏值回退默认策略；
  设置 → 数据库新增「语句超时」区块（只读超时取消 / 写超时仅停止等待 / DDL 始终不限时），并抽出 `EditorSettingsSection` 保持大文件只缩不增；
  `oxh` 与 `oxihelm-mcp` 新增全局 `--read-timeout-ms` / `--write-timeout-ms`（及同名环境变量 `OXIHELM_READ_TIMEOUT_MS` / `OXIHELM_WRITE_TIMEOUT_MS`），越界值在启动前以退出码 2 拒绝。

#### 跨库数据传输保真与吞吐
- 流式导出 `ExportSink` 单元格升级为 `ExportCell::{Json, Bytes}`：SQLite BLOB、PostgreSQL BYTEA、MySQL/MariaDB BLOB/BINARY/GEOMETRY、SQL Server Binary、Oracle Bytes 保留原始字节，
  目标端按方言渲染为 `X'..'` / `'\x..'::bytea` / `0x..` / `unhex('..')` / `HEXTORAW('..')` 十六进制字面量，含 BLOB 列的表可经数据传输向导直传；文本列中的驱动占位符仍 fail-closed，Excel 导出继续使用占位文本。
- PostgreSQL 目标 append/replace 改用专用连接上的 `COPY ... FROM STDIN` 文本流批写（单批原子、逐批复用连接；Upsert 自动回落 `INSERT ... ON CONFLICT` 路径）；
  MySQL/MariaDB 单条多行 INSERT 超过 1 MB 安全上限时对半自适应拆分；PostgreSQL / MySQL / MariaDB 未显式传 `batchSize` 时默认批大小 200 → 1000 行。
- `autoCreate` 自动建表补齐：可移植默认值（数值 / 标准字符串 / 布尔 / `CURRENT_TIMESTAMP` 等，方言相关表达式跳过）、非主键普通与唯一索引、外键约束（内联进 `CREATE TABLE`，自动建表风控保持 L1；非 SQLite 目标仅当引用表已存在或自引用时复制）。

#### 文档口径同步与实库回归
- 同步 `CHANGELOG.md`（补齐迭代 A–C 条目并勘误 v0.2.1 历史段）、`docs/USER_GUIDE.md`（v0.1.0 → v0.2.1 与迭代 A–E 能力 / 15 种连接类型）、`docs/DBX_GAP_ANALYSIS.md`（IPC 172/172 → 193/193、移除已完成候选）、
  `docs/DBX_DIFF_OPTIMIZATION.md`（日期勘误、勘误清单与迭代 E 记录）、`docs/CLI_AND_MCP.md`（超时参数说明）。
- 新增环境变量驱动的真机实测用例（`--ignored`）：PostgreSQL COPY / BLOB / 自动建表结构复制 / replace / upsert 与 MySQL BLOB / 字节自适应批；
  `live_env_suite` 的 MySQL 8.4、PostgreSQL 18.6、Redis 8.10 既有全链路在本地临时 Docker 容器实跑通过（ClickHouse / SQL Server / Oracle 仍受环境限制未实库验证）。

### 迭代 C（P1-1 ~ P1-7：体验追平 DBX v0.6.86）
- **连接池与超时模型**：`managed_pools` 受管连接缓存；`sql_scope` 语句范围分类与 `StatementTimeout::{Cancel, Detach, Unlimited}`（读默认 60s 主动取消 / 写默认不设限 / DDL 不限时）。
- **对象树与网格**：树内搜索、包含/排除规则、固定对象、隐藏系统库、表下字段/索引/外键/触发器懒加载与拖拽引用；按需 `COUNT(*)`、分页回退、列宽/列序/冻结、字段统计、TSV 粘贴、CSV/TSV/Markdown/XLSX 公式防护导出、行密度切换。
- **SQL 编辑器与引擎深度**：词法级格式化、补全增强、SQL Server/Oracle/ClickHouse 方言高亮、错误位置高亮、Ctrl+Click 跳转、多标签并行执行与多结果标签；PostgreSQL TIMETZ/INTERVAL/INET/数组解码、ClickHouse EXPLAIN、Redis 游标/批量删键/TTL/Slowlog/stream 详情、MongoDB 聚合结果表格与复合键/UNIQUE 索引伪 SQL。
- **导入、传输与备份**：GBK/GB18030/UTF-16 编码识别与批内 SAVEPOINT、Excel 多 Sheet、`transfer_runner` 流式传输（突破 2000 行、多表、Upsert、自动建表、取消）、定时备份调度（interval/hourly/daily/weekly + UTC 固定偏移）与按表恢复。

### 迭代 B（P0-7 ~ P0-12：正确性与可用性）
- 数据传输启动前一次性 L1/L2 风控与 replace 不可回滚警示、占位符拒绝生成 SQL；定时备份清单加密落盘、原生目录选择与保留策略隔离；表设计器补齐 ClickHouse / SQL Server 方言；
  对象浏览器按需加载结构与会话 Kill 预览对齐；SQL Server 同流结果集防混列；只读 UI 保护条与 `ModalBackdrop` 统一、`verify.mjs` 新增遮罩红线。

### 迭代 A（P0-1 ~ P0-6：安全与数据失真止血）
- Oracle 元数据注入修复与绑定参数、视图/主键识别；SQL/Redis/导入风控绕过补洞（方言切换、词法归一化、`.sql` 预扫描、Replace 升格 L2）；PostgreSQL NULL 保留、多结果与事务面板透传真实风控上下文、只读拒绝 `begin_tx`、锁库回收会话；
  Excel 独立全量流式导出与常驻按钮；SQL 转储原始字节 / HEX 字面量与方言分页、导入单事务 SAVEPOINT；SSL/TLS 语义修复与 PG CancelToken / ClickHouse PEM 接线。

### 迭代 D（P2 1–4：长期演进与三端同源）

#### 审查修复（Codex 迭代 D 复审 P1/P2/P3 闭环）

- **P1 阻断**：MCP 库路径作用域增加 SQL AST 跨库守卫（阻断 SQLite `ATTACH`/跨库限定名、MySQL/ClickHouse/SQL Server/Oracle 跨库引用，解析失败 fail-closed）；
  `oxihelm://connections` 资源与 `oxihelm_db_schema` 库树按作用域过滤；Oracle 表结构禁止限定符越权覆盖 database 作用域；
  PostgreSQL 触发器 DROP 携带 `ON <parentTable>`（缺所属表显式跳过）；视图/对象缺少目标定义时不再生成不可逆 DROP；
  Schema Diff 迁移按依赖排序（建表→列→索引→对象→外键→视图→删除）、回滚严格逆序、列重命名要求名称相似度（不再误判无关列）；
  源/目标结构读取失败对象跳过对比并告警（Schema Diff 与 ER 图）；切换源/目标连接/库/方向即清空旧报告。
- **P2 重要**：MCP 确认预评估按连接方言（SQL Server 方括号只读查询不再误判 L1）；按表恢复/编辑器 EXPLAIN·事务/标签栏 Oracle·会话监控/右键菜单设计器·导入
  全部改由驱动能力清单驱动；SQLite 标识符拼接与 `requote_like` 收敛到 `dialect.rs`，方言守卫覆盖任意 `quote*/escape*` 与内联 `.replace` 拼接；
  视图/对象定义比较保留大小写与字面量空白；血缘去重改为无向列对且支持 `WITH` CTE 穿透；PG 表重命名新名去 schema；SQL Server 实现对象元数据读取。
- **P3 次要**：清理失效注释、文档备注改分类复合键（表/视图/对象互不串用）、清理文件尾空行。

#### 三端同源（CLI / MCP）

- **`oxh` CLI**：`sql` 引擎门槛统一走驱动能力清单并放开 ClickHouse / SQL Server / Oracle；`conn add` 新增 `--read-only`、`--ssl-mode`、
  `--ssl-ca`、`--ssl-cert`、`--ssl-key`、`--ssh-tunnel`（按能力清单显式拒绝不支持项，PEM 支持文件或内联文本）；新增 `explain` / `lineage` / `docs` 只读分析子命令。
- **`oxihelm-mcp`**：工具 14 → 19，`db_query` 放开 Oracle；新增只读工具 `db_table_structure`、`db_objects`、`db_explain`、`db_docs`、`field_lineage`；
  新增 `--scope`（`name:` / `id:` / `kind:` / `env:` / `group:` / 精确名 + `/<db-glob>` 库路径，`list_connections` 过滤、非法规则启动 fail-closed）
  与 `--confirm-policy off|high-risk|full` 细粒度确认策略（默认 `high-risk` 保持原行为）。

#### 架构收敛与大文件拆解

- **驱动能力清单单一真相**：新增 `crates/oxihelm-types/src/driver-capabilities.json` + Rust 强类型访问 + 脚本生成前端 `driverCapabilities.generated.ts`，
  `verify:guard` 校验同步；ConnectionModal / DbBackupModal / SessionMonitorDrawer / SchemaDiffModal 与 core/CLI/MCP 引擎白名单统一改为清单派生。
- **方言转义收敛**：新增 `oxihelm-db/src/dialect.rs`（`quote_ident` / `quote_table` / `dialect_profile`），收敛 sql_dump / data_import / dump_meta /
  clickhouse_ext / local_file_query / mysql / postgres / sqlserver 共 8 处重复实现；`verify:guard` 新增「方言标识符转义单一实现」护栏。
- **大文件拆解**（均为领域子模块，非测试逻辑拆分）：`oxihelm-core/src/lib.rs` 2924 → 2001 行（docker/ops/runtime API 拆为 `api_*.rs`）、
  `diagnostics.rs` 1878 → 1081 行（MySQL 解析器拆出）、`data_import.rs` 1578 → 931 行（预览拆出）、`postgres.rs` 1390 → 872 行（单元格解码拆出）、
  `local_file_query.rs` 1142 → 328 行（各格式装载器拆出）；同步新增 MCP 工具模块化拆分并统一下调/移除 `verify.mjs` 上帝文件基线（59 → 54 条）。

#### 分析与建模深度

- **数据库文档**：纳入视图 / 例程 / 触发器 / 序列 / 事件对象；内核 `db_database_docs` 并发读取全部结构；HTML 支持沙箱 iframe 内嵌预览（可切源码）；
  支持对象备注编辑（本地持久化并并入 Markdown / HTML / DBML 导出）。
- **字段血缘 AST**：新增 `oxihelm-db::{lineage_ast, lineage_history}`（`sqlparser` AST 解析视图定义与查询历史等值谓词）与 `OxiHelmCore::db_field_lineage`，
  四档置信度（`foreignKey` / `viewAst` / `historyHint` / `sameName`）在桌面端、`oxh lineage` 与 `oxihelm_field_lineage` 三端同源。
- **Schema Diff 与 ER**：取消 80 表硬截断；Schema Diff 支持视图与例程对象差异、表/列重命名启发式检测、逆向回滚 SQL 与只读数据行差异（双端 `COUNT(*)`）；
  ER 图加载全部表与视图。
- **对象浏览器**：新增批量删除（逐对象 DROP、单对象失败不中断、一次性 L1/L2 风控确认、只读连接禁用）与批量导出 SQL 文件。

#### TLS 后端体检

- `cargo tree` 实测发现 `mongodb 3.11` 的 `rustls-tls` 与 `oracle-rs` 默认 `tokio-rustls` 特性会引入 `aws-lc-rs` → `aws-lc-sys` → `cmake`
  原生构建依赖；已锁定 `mongodb =3.2.5` 并通过 `vendor/oracle-rs` 本地补丁改用 `ring` 后端，实测 `aws-lc-rs` / `aws-lc-sys` / `cmake` 全部消失、
  仅保留 ring 提供者；`verify:guard` 新增 Cargo.lock TLS 禁用依赖守卫（已用旧锁文件反向验证可拦截 3 项）。

## [0.2.1] - 2026-12-31

> **勘误（2027-01-01，迭代 E 文档同步）**：本段所述部分能力在发布时存在实现偏差——自定义 SSL PEM 仅部分引擎生效、Excel 导出仍受 2000 行预览截断且入口隐蔽、对象浏览器详情未注入结构、Oracle 视图/PK 元数据不准确且存在注入风险、原生多结果与事务面板绕开统一风控；上述偏差已在迭代 A–D 逐项修复，详见 [docs/DBX_DIFF_OPTIMIZATION.md](docs/DBX_DIFF_OPTIMIZATION.md) 与 [docs/DBX_DIFF_OPTIMIZATION_ROUND2.md](docs/DBX_DIFF_OPTIMIZATION_ROUND2.md)。

对标开源 DBX 的深度优化版本：产出全量能力差距分析文档（[docs/DBX_GAP_ANALYSIS.md](docs/DBX_GAP_ANALYSIS.md)），补齐 M2.1/M2.2/M1.3 计划与实现落差，并完成 **P0（6 项）→ P1（5 项）→ P2（7 项）** 数据库工作台能力落地。

### 新增与改进

- **对象树元数据与只读源码浏览（P0）**
  - 数据库节点下从仅有「表 / 视图」两组扩展为 **表、视图、函数、存储过程、触发器、序列、事件** 分组（MySQL / PostgreSQL / SQLite 原生元数据查询，点击例程或触发器可查看只读源码定义）。
  - 表结构视图新增「关联触发器」区；表/视图右键新增「重命名表 / 重命名视图（L1）」，多方言标识符安全转义并同步打开的标签。
- **表设计器外键页签与连接安全（P0）**
  - 可视化表设计器新增外键页签（MySQL / PostgreSQL / SQLite / SQL Server 方言 DDL 生成，SQLite 不支持原地改外键安全拦截）。
  - 新增**连接级只读开关 `readOnly`**：服务端风控强制阻断一切写入与 DDL（确认口令不可绕过），侧栏显示「只读」徽标。
  - 新增**自定义 SSL CA / 客户端证书 PEM**：支持配置根 CA（MySQL / Redis / PostgreSQL）与 PKCS#8 客户端证书私钥（PostgreSQL），连接池指纹纳入证书哈希，保险库幂等列迁移兼容旧库与旧备份。
- **SQL 编辑器与数据网格升级（P1）**
  - **全库列目录懒加载补全**：新增 `dbTableColumnsBulk`（并发受限拉取，单表失败自动跳过），未打开过的表也能获得带类型/注释的字段补全。
  - **虚拟滚动 + 预览上限提升**：数据网格与查询结果面板零依赖虚拟滚动；各驱动预览行数上限由 500 提升至 **2000 行**。
  - **数据库文档 / 数据字典**：一键生成 **Markdown / 自包含 HTML / DBML**（含外键 `Ref` 推导与 HTML 安全转义），支持预览、复制与下载。
  - **字段血缘与表依赖影响分析**：基于外键精确关系与同名列类型兼容推测展示上下游递归依赖（防环），支持点击跳转到表。
  - **ClickHouse 会话 Kill**：支持 `KILL QUERY WHERE query_id = ...`（严格白名单校验，走 L1/L2 风控）。
- **批量管理、跨连接传输与文档工作台（P2）**
  - **对象浏览器**：列表/网格视图切换、类型筛选与注释搜索、多选批量复制名称或 DDL、导出对象清单。
  - **跨连接数据传输向导**：跨连接/跨库表预览（上限 2000 行），生成多方言安全 `INSERT` 语句，支持仅追加或先清空模式，分批事务执行并走服务端 L1/L2 风控确认。
  - **MongoDB 聚合管道与索引管理**：支持只读聚合管道执行（禁止 `$out`/`$merge` 写阶段）、索引列表查看、新增索引（L1）与删除索引（L2，禁止删除 `_id_`）。
- **Excel、定时备份、原生多结果与事务、Oracle 驱动（P2 补齐）**
  - **Excel 导入导出**：纯 Rust `calamine` 读取 `.xlsx` / `.xls` / `.xlsm` / `.xlsb` / `.ods` 文件，直接复用现有 CSV/JSON 向导的预览、列映射与事务导入流程；查询结果一键导出本地 `.xlsx`（纯 Rust `rust_xlsxwriter`）。
  - **数据库定时备份与恢复**：支持配置按小时/天/周的定时备份任务、备份保存目录与保留份数（自动清理旧备份），桌面端后台每分钟调度执行；支持从 `.sql` 备份文件恢复（强制风控确认）。恢复测试与执行覆盖端到端用例。
  - **后端原生多结果集与手动事务会话**：新增后端一次执行返回全部结果集（MySQL `query_iter` / PostgreSQL `simple_query` / SQLite），以及独立于连接池的手动事务会话（`BEGIN` / 执行 / `COMMIT` / `ROLLBACK`，15 分钟闲置自动回滚回收，写操作仍受风控与只读连接约束）。
  - **Oracle 纯 Rust 原生驱动（实验性）**：接入纯 Rust TNS 协议 `oracle-rs`（无需 Oracle Instant Client / OCI），支持连通性测试、SQL 查询/DML、Schema 对象树与表结构元数据读取。鉴于底层驱动为 `0.1.x` 早期版本，标记为实验性支持。

### 工程与验证

- 全部新功能按领域拆分为独立子模块，满足仓库 600 行大文件止血门禁与代码卫生红线；Tauri IPC 命令扩展至 183 个并保持 Rust↔TS 双向一致。
- 本地 `pnpm verify:full` 10/10 全绿（IPC 一致性、大文件止血、卫生红线、Lint、类型检查、Vitest、fmt、Clippy、Rust 全量单测、生产构建），并完成隔离保险库下的桌面端真实 UI 点测（对象树分组、触发器源码、原生多结果、事务回滚、对象浏览器与备份面板）。

## [0.2.0] - 2026-12-31

数据库工作台全面迈向专业 DBA 级体验的里程碑版本：完整落地 **Phase 1 ~ Phase 3 共 10 项数据库能力升级（M1.1 – M3.3）**，原生驱动扩展至 **8 种数据库**，新增 **CodeMirror 6 专业 SQL 编辑器**、**SSH 跳板机与 SSL/TLS 加密连库**、**可视化表结构设计器与 DDL 生成**、**CSV/JSON 导入向导**、**EXPLAIN 执行计划可视化与活跃会话监控**、**纯 SVG ER 关系图与跨库 Schema Diff**、**本地 CSV/JSON/Parquet/SQLite 即拖即查**，并同步升级 `rusqlite 0.44` / `libsqlite3-sys 0.41` 修复上游 SQLite 安全审计漏洞。

### 新增与改进

- **Phase 1：高频交互体验与安全连通性（M1.1 – M1.3）**
  - **可视化筛选构建器、单元格详情抽屉与多格式行复制（M1.1）**：支持 `AND/OR` 组合条件与 11 种运算符动态构造参数化筛选条件，新增双击/右键打开的右侧单元格详情抽屉（JSON 美化 / 长文本 / Hex 视图）与行级复制为 `INSERT SQL` / `JSON` / `Markdown` / `CSV`。
  - **CodeMirror 6 专业 SQL 编辑器与多结果集（M1.2）**：接入 CodeMirror 6（多方言语法高亮、基于当前库 Schema 的表名与列名自动补全、注释/格式化与快捷键），支持多语句顺次执行与多结果集分标签展示、SQL 片段收藏库以及报错一键唤起 AI 诊断。
  - **数据库 SSH 跳板机隧道转发与 SSL/TLS 加密模式（M1.3）**：支持复用保险库内任意 SSH 凭证建立 `russh` `direct-tcpip` 本地加密端口转发直连内网 MySQL / PostgreSQL / Redis / MongoDB / ClickHouse / SQL Server，并支持 `Disabled / Prefer / Require / VerifyCa / VerifyFull` SSL 模式配置与老版保险库无缝列迁移。
- **Phase 2：专业 DBA 核心能力（M2.1 – M2.4）**
  - **索引/外键元数据查询与对象树右键菜单（M2.1）**：扩展 MySQL / PostgreSQL / SQLite 元数据采集，表结构视图升级为「列定义 / 索引 / 外键」三区展示，对象树新增库/表级右键快捷菜单（查看数据、设计表、复制 `CREATE TABLE` DDL、导入/导出、清空/删除经 L2 风控确认）。
  - **可视化表结构设计器与多方言 DDL 预览（M2.2）**：新增创建表与修改表结构的可视化设计器，支持列增删改、主键/自增/非空/默认值/注释、普通与唯一索引、外键级联规则，实时生成并预览 MySQL / PostgreSQL / SQLite 多方言 `CREATE TABLE` / `ALTER TABLE` DDL 并经风控执行。
  - **CSV / JSON 向导式数据导入（M2.3）**：支持选择本地 CSV / TSV / JSON 文件、分隔符与表头自动推断、样本数据预览、源列与目标列映射及批量分批事务写入，单批失败自动回滚并精准定位出错行。
  - **EXPLAIN 执行计划可视化、AI 索引建议与活跃会话监控（M2.4）**：跨 MySQL / PostgreSQL / SQLite 解析执行计划树并高亮全表扫描与高估算行数节点，支持一键生成 AI 索引优化建议；内置实时活跃会话监控面板（长查询标识与经风控确认的 `KILL QUERY` / `pg_terminate_backend` 终止会话）。
- **Phase 3：多引擎生态、关系建模与本地文件分析（M3.1 – M3.3）**
  - **MongoDB / ClickHouse / SQL Server 原生驱动（M3.1）**：新增纯 Rust `mongodb 3.11`（含专属文档集合工作台、筛选/排序/投影与文档 CRUD）、ClickHouse HTTP `JSONCompact` 查询引擎与 `tiberius 0.12` SQL Server 原生驱动，原生数据库驱动扩充至 8 种（连接类型扩充至 15 种）。
  - **纯 SVG ER 关系图与跨库 Schema Diff（M3.2）**：基于外键关系自动布局生成可缩放/拖拽/导出 SVG 的零依赖 ER 关系图；支持同库或跨连接、跨数据库的结构对比（新增/删除/变更表与列、索引差异）并一键生成目标方言迁移 DDL 脚本。
  - **本地数据文件即拖即查（M3.3）**：采用纯 Rust `parquet 60.3` 读取器与内存 `rusqlite` 引擎，无需建库即可直接打开本地 `CSV` / `TSV` / `JSON` / `NDJSON` / `Parquet` / `SQLite` 文件，自动推断 Schema 并运行只读 SQL 查询与聚合分析。

### 修复与安全

- **依赖安全升级**：
  - 将工作区 `rusqlite` 由 `0.32` 升级至 `0.44`（捆绑 `libsqlite3-sys 0.41.0`），彻底修复 `cargo-audit` 告警 `RUSTSEC-2026-0459`（`CVE-2026-119375`），同步将工作区 Rust MSRV 提升至 `1.89+`。
  - 将 `parquet` 升级至 `60.3`，移除旧版 `thrift 0.17.0` 传递依赖，同步修复 `RUSTSEC-2026-0435`（高危）与 `RUSTSEC-2026-0595` 安全告警。
- **会话监控修复**：优化 PostgreSQL 活跃会话监控中系统后台进程的排序规则与慢查询判定逻辑，避免长驻后台进程误判为慢查询。
- **Schema Diff 体验修复**：对比弹窗默认优先选择非系统数据库，并在目标库列表加载期间禁用「开始对比」按钮防止竞态误触发。
- **更新管理界面精简**：默认开箱启用官方国内加速镜像与 GitHub Releases 自动回退，移除普通用户无需填写的「自定义更新源」输入框，界面更清爽直观。
- **Release 工作流修复**：兼容镜像同步 SSH 密钥的 CRLF 清理，并将清单生成脚本中的 Python `datetime.utcnow()` 替换为时区感知的 `datetime.now(timezone.utc)`。

## [0.1.8] - 2026-12-30

国内更新镜像、断点续传、工程化质量体系与核心代码全面模块化版本：**内置国内直连更新镜像与自定义更新源**、**更新下载 Range 断点续传与启动静默检查**、**Release 发布前门禁与镜像自动同步**、**五大巨型源码/测试文件按业务域拆分**，以及 **Biome Lint / cargo-audit / 前后端测试覆盖率** 落地。

### 新增与改进

- **国内更新镜像与更新器增强（`updater` / `SettingsWorkbench` / `App`）**
  - 内置国内直连更新镜像（`https://oxihelm.lyf0se.cn/updates/latest.json`）并支持在「设置 → 关于与更新」中配置自定义更新源，检查更新优先走自建/国内镜像并在失败时自动回退 GitHub Releases，保持完整 `SHA256SUMS.txt` 校验。
  - 更新包下载支持 HTTP `Range` 断点续传：取消或网络波动中断后保留 `.part` 分段文件，重试时自动续传并对完整文件重新计算校验 SHA-256。
  - 新增「启动时静默检查更新」开关（24 小时节流，默认关闭，保持零遥测原则），发现新版本时通过轻提示通知。
- **内网穿透体验优化（`oxihelm-ops` / `IntranetTunnelPanel`）**
  - 自动识别 `cloudflared` 429 限流日志并展示可读提示，避免长时间卡在「分配地址中」。
  - `cpolar` Authtoken 输入框旁新增「去 cpolar 控制台」直达链接。
- **核心代码结构模块化重构（零行为变更）**
  - `apps/src-tauri/src/lib.rs` 按业务域拆分为 18 个 Tauri 命令模块（2914 → 429 行）。
  - `DevWorkbench.tsx` 拆分为 17 个子组件与共享类型（5703 → 2369 行）。
  - `crates/oxihelm-types/src/lib.rs` 拆分为 18 个领域子模块并保留全量重导出（2995 → 43 行）。
  - `apps/desktop/src/lib/bridge.ts` 拆分为 18 个按业务域划分的 IPC 桥接子模块（1594 → 38 行）。
  - `app.e2e.test.tsx` 拆分为共享测试脚手架 `e2eHarness.tsx` 与 8 个业务域端到端测试文件。
- **发布工程化与质量体系**
  - 版本号改为构建期自动注入（`__APP_VERSION__` / `CARGO_PKG_VERSION`），减少发版手工改动。
  - Release 工作流新增发布前校验门禁（`preflight`）与正式发布后自动同步国内镜像（`sync-mirror`）。
  - 接入前端 Biome Lint、Dependabot、`cargo-audit` 依赖安全审计，以及前端 Vitest Coverage 与 Rust `cargo-llvm-cov` 测试覆盖率。

## [0.1.7] - 2026-12-30

内网穿透与 AI 助手交互优化小版本：**内网穿透错误提示滞留与状态不刷新修复**、**FRP 替换为国内 cpolar 直连**、**AI 助手底部直接选择/切换数据源**，并补齐运维各面板错误横幅的关闭能力。

### 新增与改进

- **内网穿透面板修复与自动刷新（`IntranetTunnelPanel` / `OpsWorkbench`）**
  - 修复错误提示横幅一旦出现便长期滞留的问题：新增手动关闭按钮与 6 秒自动消失，点击「刷新」时同步清空旧错误。
  - 新建穿透弹窗新增独立校验提示（`ssh_reverse` 必填目标主机；`cpolar` 支持线路区域、固定子域名与 Authtoken），校验失败不再污染主页面横幅。
  - 存在「分配地址中」或「运行中」的隧道时自动轮询状态（1.5 秒 / 5 秒），切到其他运维标签时自动暂停、切回立即刷新，无需手动点击刷新。
  - 运维其他面板（网站部署、SSL 证书、网页监控）错误横幅统一补齐关闭按钮，网页监控刷新时清空旧错误。
- **内网穿透后端：FRP 替换为国内 cpolar 与稳定性优化（`oxihelm-ops` / `oxihelm-types`）**
  - 穿透引擎由 `frpc` 替换为国内直连的 **cpolar**（支持 `-region` / `-config` / `-subdomain`，自动从日志提取 `.cpolar.*` 公网地址并优先 HTTPS；兼容旧配置 `frpc` 反序列化别名）。
  - 自动探测本机 `cpolar`：PATH、`Program Files`、`%LOCALAPPDATA%\cpolar\extracted\cpolar\cpolar.exe`（zip 解压版）等目录，面板徽章实时显示「已就绪 / 未安装」。
  - `save_tunnel` 落盘前校验必填字段，避免写入无法启动的残缺配置。
  - `cloudflared` 默认使用 `--protocol http2` 规避代理/TUN 环境下 QUIC 丢包；`command_exists` 改为纯内存 PATH 扫描，不再反复拉起子进程。
- **AI 助手底部直接选择数据源（`AiCopilotDrawer` / `App` / `HomeWorkbench`）**
  - 将输入框左下角静态「未选连接」升级为可点击的数据源选择器：下拉展示全部连接（名称、类型、环境徽章、地址），连接超过 5 个时支持搜索，支持一键「取消选择」，空连接池时提供「新建连接」入口。
  - 首页 AI 主画布与右侧停靠抽屉统一联动全局选中连接，选中后立即生效于对话上下文与 `@表名` Schema 注入。

### 修复
- 修复运维面板错误横幅无关闭入口、刷新不清除旧错误的问题。
- 修复新建 SSH 反向隧道未填目标主机时，后端先落盘残缺配置再启动报错的问题。

## [0.1.6] - 2026-12-25

桌面端视觉体系全面重设计与前端架构模块化重构版本：推出 **Graphite & Signal 设计令牌体系 v2**、**全新统一 UI 基础组件库（`components/ui/`）**、**220px 可折叠工作空间侧边栏与无盒下划线顶栏**、**首页极简无框连接池 + 居中沉浸式 AI 主画布**、**设置页左侧纵向分组导航**、**键盘优先三分组 `Ctrl+K` 命令面板**，并对全部巨型工作台文件完成职责解耦与纯函数/子组件拆分。

### 新增与改进

- **Graphite & Signal 设计令牌体系 v2 与字阶收敛（`index.css` / `lib/theme.ts`）**
  - 为 4 套内置主题建立完整 50–950 中性色阶与语义状态令牌：默认浅色升级为干净中性冷灰与纯白主表面，默认暗色升级为高对比度曜石石墨黑并校准 400–600 灰阶可读性；新增顶部丝绒柔光与触感信号按钮光泽，补齐全局 `:focus-visible` 焦点环并消除所有 `transition-all`。
  - 全量收敛 23 个前端业务文件中的 417 处 `text-[10–13px]` 魔法像素字号至标准字阶令牌（`text-2xs` / `text-xs` / `text-ui-sm`），彻底消除 10px 极小字。
- **全新基础 UI 组件库与现代双模式外壳（`components/ui/` / `app/` / `hooks/`）**
  - 新增统一基础组件库：`Button` / `IconButton`、`Input` / `SearchInput`、`SegmentedControl`、`Switch`、`Badge` / `Kbd`、`EmptyState`、`PanelHeader`、`ResizeHandle` 与四语义堆叠 `ToastStack`。
  - 将原 `App.tsx` 外壳与状态逻辑拆分为 `AppShell`、`NavRail`（220px 分组侧边栏，支持一键折叠为 66px，内置搜索栏、连接计数与保险库状态卡，锁定态自动禁用导航）、`TopNav`（48px 无盒下划线满幅顶栏）、`CommandPalette`（支持 `↑↓`/`Enter`/`Esc` 键盘导航的三分组命令面板）与 `useThemePrefs` / `useAutoLock` / `useToast` Hooks。
- **首页、门禁与六大工作台视觉重构**
  - **首页工作台（`HomeWorkbench` / `AiCopilotDrawer`）**：彻底去盒子化并取消冗余卡片堆叠，左侧重构为极简无框分组连接池与选中连接快捷条；右侧回归单一焦点——居中悬浮大输入框开箱即用的沉浸式 AI 指挥画布（内置上下文连接、模型配置快捷入口与 3 枚轻盈快捷指令胶囊）。
  - **设置工作台（`SettingsWorkbench`）**：将顶部 9 项横向标签升级为左侧 224px 纵向分组导航，统一 3 张亮/暗/跟随系统几何缩略预览卡风格。
  - **保险库门禁与业务模块（`VaultGate` / `DevWorkbench` / `OpsWorkbench` / `TestWorkbench` / `ServicesWorkbench` / `ToolboxWorkbench`）**：门禁页新增几何航标纹样与三步本地加密管线视觉；运维与测试顶栏统一为 2px 下划线现代 Tab 栏；开发与运维空态提供轻盈协议/能力快捷胶囊；修复工具箱窄栏分类文字与计数贴合过紧的问题。
- **巨型工作台文件模块化拆分（纯搬迁零行为变更）**
  - 从 `DevWorkbench`、`OpsWorkbench`、`TestWorkbench`、`ServicesWorkbench`、`SettingsWorkbench` 分别抽离 `modules/dev/helpers.ts`、`modules/ops/SshTerminalPane.tsx`、`modules/ops/helpers.ts`、`modules/test/KvTableEditor.tsx`、`modules/test/helpers.ts`、`modules/services/helpers.ts`、`modules/settings/AppearanceSection.tsx` 与 `modules/settings/AboutSection.tsx`，显著提升长期可维护性。

## [0.1.5] - 2026-12-25

全栈底层架构与六大工作台进阶能力大版本：上线 **MySQL / Redis / SSH 连接复用池与跨引擎原子事务**、**SQL 运行中取消与流式导入导出**、**Redis 冒号命名空间分组树与可视化读写**、**远端 SSH Docker / Compose 分组 / Inspect 与 SFTP 终端目录自动跟随**、**本地软件一键冷初始化启停与语言运行时全局 PATH 切版**、**MITM 可选系统代理接管（崩溃自动还原）+ CA 一键信任 + 实时事件推流**，以及 **API 多语言代码导出与 AI 原生 SVG 统计图表渲染**。

### 新增与改进

- **底层连接池、原子事务与进程树安全回收（`oxihelm-db` / `oxihelm-ops` / `oxihelm-core`）**
  - 新增 MySQL `Pool` / Redis `MultiplexedConnection`（1.5s `PING` 健康探活）与 `russh` SSH 句柄全局连接复用池，高频查询、远程 Docker 与 SFTP 操作零重复握手。
  - 新增跨 SQLite / MySQL / PostgreSQL 单事务原子批量执行引擎（`db_execute_batch_tx`），数据表行内批量修改与删除统一原子提交、异常即整批回滚。
  - 新增 Windows 静默进程树终止（`taskkill /F /T`）与应用退出全子系统统一回收钩子（`shutdown_all`），彻底杜绝退出后孤儿进程或端口残留。
- **开发工作台进阶：查询取消、SQL 流式导入导出、Redis 分组树与 AI `@表名`（`oxihelm-db` / `DevWorkbench` / `AiCopilotDrawer`）**
  - 新增跨引擎运行中 SQL 查询取消能力（SQLite `InterruptHandle` / PostgreSQL `CancelToken` / MySQL `KILL QUERY`），长查询随时一键中断。
  - 新增纯 Rust 流式 SQL 状态机切分器与原子 `.part` 转正导出（支持多字节 UTF-8、注释、`DELIMITER`、`$$` 美元引号、200 行合并 `INSERT` 与中途取消），接入 Win32 原生置顶文件选择/保存对话框。
  - 新增 Redis 冒号命名空间分组树（支持与扁平列表切换）与可视化键新增/编辑/删除弹窗（保留 `KEEPTTL` 与 `MULTI...EXEC` 原子更新）；新增按连接隔离的 SQL 执行历史与表头当前页列值快速筛选。
  - AI 抽屉支持按需懒加载 Schema（含 PostgreSQL 多库自动补拉）与 `@表名` 自动补全（支持中文后直接输入 `@`），精准注入表列定义；新增 180ms 中文输入法（IME）防误提交守卫。
- **运维中枢进阶：远端 SSH Docker、Compose 分组、Inspect 与 SFTP 联动（`oxihelm-ops` / `DockerPanel` / `OpsWorkbench`）**
  - Docker 管理中心支持在**本机 Docker** 与任意已配置 **SSH 服务器** 间一键切换（远端 `PROD` 主机自动执行 L2 高危口令锁），新增 **Compose 项目分组折叠视图** 与容器 **`详情`（Inspect）JSON 查看器**。
  - SFTP 全面升级为 256 KB 分块流式上传/下载，新增**重命名/移动**、**修改权限（`chmod` + 644/755/600 快捷预设）**、传输弹窗原生文件浏览，以及基于 OSC 7 / Shell 提示符解析的**终端工作目录自动联动 SFTP 跟随**。
- **软件服务管理进阶：一键冷初始化启停与语言运行时全局 PATH 切版（`oxihelm-runtime` / `ServicesWorkbench`）**
  - 支持 MySQL / MariaDB / PostgreSQL / Redis / Nginx / Caddy / MinIO / MongoDB **一键自动冷初始化并启动**（版本隔离运行目录、120ms 端口冲突检测、600ms 存活校验与启动报错尾部定位）。
  - 支持 Node.js / Java / Go / Python / PHP / Bun / Rust 等语言运行时**一键设为默认全局 PATH**（Windows 原子更新 `HKCU\Environment`、`JAVA_HOME`/`GOROOT` 并异步广播 `WM_SETTINGCHANGE`，环境巡检实时读取最新系统 PATH 无需重启软件）。
- **测试实验室与 AI 可视化进阶（`oxihelm-test` / `MitmCapturePanel` / `TestWorkbench` / `MarkdownRenderer`）**
  - MITM 抓包新增可选 **「接管系统代理（退出自动还原）」**（先落盘备份原配置，停止/退出/异常崩溃重启自动精确还原）、**「一键信任根 CA」**（导入当前用户根证书存储，经 L1 风控确认），以及后端 `mitm-entry-captured` 实时推流告别高频轮询。
  - API 调试工作台新增 **`x-www-form-urlencoded`** 键值对表单模式，以及 **`JavaScript fetch` / `Python requests` / `Go net/http`** 一键代码导出。
  - AI Markdown 渲染器内置零依赖纯 React SVG **`chart-json`** 统计图表引擎，支持柱状图 / 折线图 / 饼图交互提示与一键导出 SVG / CSV。

## [0.1.4] - 2026-12-25

数据库工作台深度增强与 Windows 无感升级版本：全面上线数据表**行内双击修改、行内新增记录、选中/右键删除与一次风控批量提交**，新增 **Redis `db0–db15` 逻辑库自动探测与 Java 序列化/JSON/Hex 多视图智能解码**，优化 PostgreSQL 顶栏标签防挤压，并升级 Windows 应用内更新为 NSIS 原位无感覆盖自动重启。

### 新增与改进

- **数据表行内增删改与一次风控批量提交（`DevWorkbench` / `devSqlMutation`）**
  - **行内双击修改**：双击任意数据单元格直接在原地编辑（自动适配布尔下拉、多行文本、可空 `NULL` 切换与二进制列保护），支持 `Enter` 暂存、`Tab`/`Shift+Tab` 连续跳列与 `Esc` 取消，未提交单元格以琥珀角标高亮并悬浮展示原值对比。
  - **行内新增记录**：点击工具栏 **`+ 新增行`** 直接在表格顶部插入 `NEW` 绿标草稿行，自动识别自增/默认值列（标为 `DEFAULT`）与必填字段，支持 `Tab` 连续录入与多条新增。
  - **纯净网格与三通道删除**：移除冗余「操作」列，支持单击行（含 `Ctrl`/`Shift` 多选）后点顶部 **`删除`** 按钮、行右键上下文菜单（复制/编辑/表单编辑整行/撤销本行修改/删除）以及键盘 `Delete` 快捷键。
  - **多方言 SQL 与统一提交条**：同一行多列改动自动合并为单条 `UPDATE`，主键含二进制列或无主键表自动回落全列安全定位（MySQL/MariaDB 附加 `LIMIT 1`）；支持 **`预览 SQL`**、**`放弃变更`** 与 **`Ctrl+S` 提交**，经一次本地风控复核后逐条落库（兼容 MySQL 单语句限制且支持部分失败保留草稿）并自动刷新表格。
- **Redis `db0–db15` 键空间智能切换与二进制/Java 序列化解码（`oxihelm-db` / `DevWorkbench`）**
  - 打开 Redis 连接自动拉取 `INFO keyspace` 与各逻辑库键数，自动定位首个非空逻辑库；侧边栏与顶部新增 `db0–db15` 快速切换及高频只读快捷命令条，并按连接持久化键列表与选中态。
  - 新增纯 Rust 零依赖 Java 序列化流解码器（`java_ser.rs`），针对 Spring / Redisson / Jedis 写入的 `AC ED 00 05` 二进制键自动解码为可读结构（兼容基本包装类、`String`、`ArrayList`/`HashMap`/`BigDecimal`/`LocalDateTime` 与引用复用），详情页提供 **`自动解码` / `JSON 格式化` / `原始文本` / `Hex`** 四视图切换与一键复制。
- **SQL 顶栏布局修复与 Windows 应用内无感升级（`oxihelm-desktop`）**
  - 自动提炼 PostgreSQL 等引擎超长版本横幅为紧凑短徽标（如 `v18.6`，悬停查看完整版本）并加固多标签 `shrink-0`，彻底解决顶栏标签文字被挤压截断问题。
  - Windows 应用内更新默认以 NSIS `/P /UPDATE /R` 参数启动安装程序，无需手动卸载旧版即可原位覆盖升级并自动重启新版本。

## [0.1.3] - 2026-12-24

终端交互、页面保活、多屏显示与桌面体验深度打磨版本：全面升级 2FA 加密持久化与实时刷新、SSH 多标签与右键快捷菜单、全应用页面状态保活、精工服务器矢量徽章、零重渲染流畅拖拽，并彻底根治 Windows 双屏异 DPI 最小化还原缩放跳变与首包欢迎页丢失问题。

### 新增与改进

- **2FA 验证器加密持久化与实时自动刷新（`oxihelm-core` / `TotpPanel`）**
  - 即时生成的 2FA 密钥支持一键「保存到保险库」并在下方「已保存的 2FA 账号」网格中加密管理（搜索、一键复制、编辑、删除二次确认、随 `.oxhvault` 备份同步）。
  - 后端 `TotpCodeSnapshot` 补齐 `algorithm` 字段并规范化 Base32；前端改用墙钟时间戳快照 + `500ms` 节拍器与 `visibilitychange` 切回同步，彻底解决倒计时卡在 `0s` 不刷新的问题。
- **运维终端体验与全应用页面状态保活（`OpsWorkbench` / 全工作台）**
  - 双击 SSH 主机（首页或运维侧栏）默认自动打开 `#1` 终端并在标签旁提供紧凑 `+` 按钮；主机无代理指标改为每 5 秒自动采集刷新（支持暂停/恢复与失败退避），运行时间格式化为简洁中文（如 `已运行 82天 21小时`）。
  - 拦截浏览器默认右键菜单，新增定制终端右键菜单与常用快捷键（`Ctrl+Shift+C` 复制、`Ctrl+Shift+V` 粘贴、`Ctrl+Shift+A` 全选、`Ctrl+L` 清屏、`Ctrl+Shift+T` 新建终端、重置终端尺寸）。
  - 后端新增 `SshOutputGate`（512 KB 上限）与 `ssh_attach_terminal` FIFO 冲刷握手，根治首次打开终端丢失 Ubuntu MOTD 欢迎页的竞态问题；切页/切终端期间严格校验容器可见尺寸并去重 `SIGWINCH`，彻底消除重复残留提示符行。
  - 全应用 7 大顶级模块与子工作台改为懒挂载保活（保险库锁定即卸载并回收全部远端 SSH PTY 会话），工具箱内 `KeycodePanel` 与 `TimestampPanel` 隐藏时自动停止后台监听与定时器。
- **桌面视觉、流畅拖拽与 Windows 多屏 DPI 深度修复**
  - 全应用 5 处分割线切换至 rAF 直接 DOM 改写（`resizeDrag.ts`），拖拽期间零 React 重渲染且跳过高频终端 `ResizeObserver`，松手单次精准贴合；悬浮与拖拽采用无位移高亮条。
  - 为 SSH 服务器（2U 双层机柜刀片 + 状态灯）及 SSH 隧道、RDP、Telnet、串口、HTTP 环境全新设计精工渐变矢量徽章，清晰锐利且联动用户颜色标签。
  - Windows 端安装最小化 `WM_MOVE` 停泊坐标护栏并由 `ICoreWebView2Controller3` 按窗口权威 `scale_factor` 同步缩放，彻底消除多屏异 DPI 下最小化还原时整页由小到大跳变；首帧等待主题与字体就绪后再显窗并优化浅色模式中文清晰度。
  - 修复设置页数据库偏好变更触发跨组件渲染期 `setState` 告警；放宽 Vitest 端到端单测超时并在 Release 工作流中将实验性 macOS 构建拆为独立任务，避免排队超时影响 Windows/Linux 发布。

## [0.1.2] - 2026-12-22

应用内更新闭环与体验优化版本：支持在桌面端内直接流式下载、自动校验 SHA-256 并拉起安装程序，全面重构更新提示卡片与通知栏定位，并加固跨平台 Release 发布流水线。

### 新增与改进

- **应用内流式下载、SHA-256 校验与一键安装（`oxihelm-desktop`）**
  - 新增 `download_app_update`、`cancel_app_update_download`、`install_app_update` 三个 Tauri 命令（复用工作区 `sha2`，零新增外部依赖）。
  - 仅允许从官方仓库下载安装包与 `SHA256SUMS.txt`，严格清洗文件名并校验 `canonicalize` 目录边界（`<data_dir>/updates`）；支持单块 60s 超时、实时取消与 `.part` 临时文件自动清理。
  - Windows 启动安装程序后自动置位 `quitting` 并延时退出释放 exe 句柄，避免被托盘拦截或覆盖失败。
- **更新提示卡片重构与 Release Notes 智能清洗**
  - 新增 `releaseNotes.ts` 自动归一化换行并过滤 HTML 容器标签、重复版本标题、网页专用下载表格与手动校验脚本，提炼单行副标题。
  - 取消双层嵌套灰框，采用单一清爽卡片排版（升级路径 `v当前 → v最新`、Markdown 正文与展开/收起切换、四态进度与错误浏览器兜底）。
- **细节与发布流水线优化**
  - 更新管理「已是最新版本」提示条改为浅绿配色（`emerald-500`），更加清晰直观。
  - 顶部导航模式下悬浮 Toast 自动下移至 `top-16`，避免遮挡「软件服务 / 工具箱」导航按钮。
  - `.github/workflows/release.yml` 为实验性 `macos-latest` 构建配置 `continue-on-error`，避免 GitHub 公共 `macOS arm64` runner 排队容量不足阻塞 Windows/Linux 正式发布，并增加产物非空校验。

## [0.1.1] - 2026-12-22

体验打磨与 AI 助手流式升级版本：全面上线 SSE 流式输出、零依赖安全 Markdown 渲染、AI 建议卡片智能匹配执行、多行 Redis 命令引擎与 L0 只读操作免弹窗风控优化。

### 新增与改进

- **AI 助手 SSE 流式输出与安全 Markdown 渲染（`oxihelm-ai` / `oxihelm-core` / Desktop）**
  - 新增端到端 SSE 流式对话（`ai_chat_stream`）与即时停止生成（`ai_chat_cancel_stream`），取消后保留已生成正文并正常提取建议卡片。
  - 采用字节级行缓冲解析 SSE，彻底避免多字节中文在分片边界出现乱码，并兼容推理模型 `reasoning_content` 可折叠「思考过程」卡片与非流式 JSON 网关自动降级。
  - 全新零依赖纯 React AST `MarkdownRenderer`（禁用 `dangerouslySetInnerHTML`，拦截 `javascript:` 等危险链接），支持标题、加粗/斜体/删除线、嵌套列表、GFM 表格、引用、行内代码、流式未闭合代码块实时预览与一键复制。
  - AI 助手对话标题与历史记录移除 18 字硬截断，改为自适应可用宽度并支持悬停查看全文；拦截中文输入法组合态 Enter 误发送。
- **AI 建议卡片智能匹配与就地内联输出**
  - 未手动选中左侧连接时，自动匹配兼容目标连接（多连接支持在卡片顶栏下拉切换）。
  - 执行中显示加载态；成功结果与失败原因均直接在对应卡片正下方内联展示，并必弹顶部 Toast 提示，杜绝静默无响应。
- **多行 Redis 命令执行与精准三级风控**
  - `oxihelm-db` Redis 执行器支持引号感知的多行命令拆分与注释行过滤，复用单连接顺序执行并聚合输出数组（单条命令返回结构保持兼容）。
  - `oxihelm-ai` Redis 风控升级为逐行定级，杜绝多行夹带 `FLUSHALL` / `CONFIG SET` / `ACL DELUSER` 等高危指令绕过；同时精准将 `TIME`、`MEMORY DOCTOR/STATS/USAGE`、`CONFIG GET`、`ACL WHOAMI/LIST/CAT/GETUSER`、`COMMAND COUNT/INFO/LIST`、`CLUSTER INFO/NODES/SLOTS`、`PUBSUB CHANNELS/NUMSUB` 等只读巡检子命令归为 `L0 只读安全操作`。
  - **L0 只读安全操作默认免弹窗直跑**（`redisAutoReadOnly` 默认升级为 `true` 并支持旧偏好自动迁移）；`RiskConfirmModal` 三档按钮清晰区分（L2 红色 / L1 琥珀橙 / L0 主题色）。
- **产品化与发布流水线加固**
  - 移除 `ModuleCapability` 中残留的内部 `Phase` 阶段字样，统一替换为中文功能分组 `category`（`oxh overview` 与 MCP `oxihelm_overview` 同步生效）。
  - 收紧 `.github/workflows/release.yml` 产物上传与汇总过滤规则，排除 Linux 打包过程混入的 `control.tar.gz`、`data.tar.gz` 与 `linuxdeploy*` 工具文件。

## [0.1.0] - 2026-12-22

OxiHelm（锈舵）首个正式开源版本，交付完整的本地优先、零知识加密 Rust 开发 · 运维 · 测试一体化桌面工作台及配套 `oxh` CLI、`oxihelm-mcp` MCP Server。

### 核心新增

- **零知识加密保险库（`oxihelm-vault`）**
  - 基于 `Argon2id`（`32 MiB` / `2 轮` / `1 并发`）+ `AES-256-GCM`（独立随机 96-bit Nonce + 记录级 AAD）加密存储全部凭证。
  - 支持主密码单事务原子轮换、闲置自动锁定（关闭 / 5 / 15 / 30 分钟）、`zeroize` 内存擦除与最近 500 条脱敏本地审计日志。
  - 支持独立口令 E2EE `.oxhvault` 加密备份导出与 `merge`（L1）/ `replace`（L2）事务恢复。
- **OxiHelm Studio 原创桌面界面**
  - 全新自适应精工导航坞与多套浅/深色主题、强调色无刷新切换，统一语义色令牌避免浅色模式反色或白底白字。
  - 内置 **42 款离线官方开源品牌图标**（零外部 CDN 请求）。
  - 全部弹窗与抽屉统一接入 `ModalBackdrop`，杜绝拖拽选字划出弹窗导致误关闭。
  - 全局 Toast 提示居中置顶显示；支持 `Ctrl+K` 全局命令面板与系统原生托盘最小化。
- **14 种连接类型与开发环境（`oxihelm-db`）**
  - 扩展支持 MySQL、MariaDB、PostgreSQL、SQLite、Redis、MongoDB、SQL Server、Oracle、SSH、SSH 隧道、RDP、Telnet、串口与 HTTP 环境。
  - 支持对象树浏览、SQL 多语句执行、CSV/JSON 导出、PostgreSQL 二进制 `NUMERIC` 解码、Redis `SCAN` 分页管理及连接草稿即时「测试连接」。
  - 连接色标在列表、预览与管理页全链路一致生效。
- **运维中枢（`oxihelm-ops`）**
  - 纯 Rust `russh` 多标签 SSH 终端（`xterm.js`），切标签或并行浏览时保持会话不清空，隐藏多余指纹噪声。
  - SSH / SSH 隧道支持本地私钥文件选择与 `~/.ssh` 安全扫描载入（canonicalize 边界校验 + 64 KB 上限）。
  - 并排 SFTP 文件管理（在线编辑/上传/下载/删除风控）、无代理主机监控、`bollard` 本地 Docker 容器/镜像/日志。
  - 内置 **网站部署**、**SSL 证书检测/申请**、**网页监控** 与 **内网穿透** 四大运维面板。
- **测试实验室（`oxihelm-test`）**
  - 纯 Rust + `ring` 本地 MITM HTTPS 抓包代理（仅绑 `127.0.0.1`）与私有根 CA。
  - 一键回放至 HTTP API 调试台（cURL 双向转换、敏感头自动脱敏）。
  - 高并发 HTTP 压测引擎（P50 / P90 / P95 / P99 与直方图）。
  - AI / 离线 8 断言自动化测试套件与 Markdown 报告导出。
- **本地软件服务管理中心（`oxihelm-runtime`）**
  - 收录 39 款本地开发服务与运行时，配备统一 4 标签居中管理弹窗（`服务` / `版本管理` / `配置文件` / `日志`）与自定义托管进程守护。
  - Windows 端内置 **30 款官方便携包（51 条 HTTP 200/206 实测直链）**，支持后台非阻塞流式下载、实时 MB/s 速率、一键取消与临时文件自动清理；明确区分 `portable` / `package_manager` / `manual` 三种安装模式，彻底移除静默 `winget` 回退以免污染系统目录。
  - 原生 Win32 `IFileOpenDialog`（绑定主窗口 `HWND` 置顶）用于目录选择与微信多开程序选择，大目录卸载改为异步 `spawn_blocking` 执行。
  - 自动探测 `bin/`、`sbin/`、`cmd/`、WinGet 包目录与自定义安装路径映射，修复版本号提取误匹配路径问题。
- **离线工具箱（`oxihelm-toolbox`）**
  - 集成端口查杀（风控守卫）、加密 2FA TOTP（RFC 6238 / `otpauth://`）、JWT 解码、哈希计算、强密码/UUID 生成、离线二维码、网络出口与延迟诊断、微信多开等工具。
- **统一命令行（`oxh`）与内置 MCP Server（`oxihelm-mcp`）**
  - `oxh` 共享核心与风控，支持 `--json` 输出与 `--fail-on-l2` CI 门禁。
  - `oxihelm-mcp` 提供 14 个工具与 3 个只读资源，默认只读安全模式运行。

### 质量与安全验证

- 全仓库 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings` 与 `cargo test --workspace` 全绿通过。
- 前端 `tsc --noEmit` 与 Vitest 24 项端到端交互测试全部通过。
- Windows Release 安装包完成内嵌资源校验与 SHA-256 校验和生成。
