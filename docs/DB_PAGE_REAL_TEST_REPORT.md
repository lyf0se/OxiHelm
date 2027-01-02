# OxiHelm 数据库工作台真实桌面页面与真库全功能实测报告

> **基线提交**：`main` @ `ac4b135`（`feat(desktop): 优化数据库工作台页面布局、冻结列底色与主题对比度`）  
> **实测日期**：2027-01-02  
> **说明**：本报告汇总任务一（Chromium 真页面前后对比 + `pnpm verify:full`）与任务二（真实 Tauri 2 桌面端二进制 + 真实本地数据库两轮全功能实测）结果，所有结论均基于真实工具输出与留存截图 `(实测)`。

---

## 一、测试范围与环境

| 项目 | 实测配置 |
| --- | --- |
| 任务一前端审计 | `ego-browser` 真实 Chromium，`1280×800` 与 `1440×900` 双视口（Vite dev server） |
| 任务二桌面端产物 | `cargo build -p oxihelm-desktop --features tauri/custom-protocol` 编译产物 `target/debug/oxihelm-desktop.exe`（`85,982,720 bytes`） |
| 配置隔离 | 独立便携目录 `oxihelm-data/`，不触碰用户真实配置与数据目录 |
| 真实数据库 | Docker 容器：`MySQL 8.4.13`、`PostgreSQL 18.6`、`Redis 8.10.2`；本地文件：`SQLite 3.55.0` |
| GUI 驱动方式 | `cua-driver` 后台无干扰模式（`delivery_mode: "background"` + `element_token`）；仅 Redis 8 闭环末段因窗口最小化（`window_minimized`）经用户明确授权执行 1 次窗口还原（`bring_to_front`） |
| 安全约束 | 严禁打印数据库密码明文；不停止本机 Docker 容器；不执行 Redis `FLUSHDB`；不 push 远端 |

---

## 二、逐功能实测矩阵

### 任务一：UI 布局优化与主题对比度校准（`ego-browser`）

| 功能 | 怎么测 | 结果 | 证据截图路径 | 备注 |
| --- | --- | --- | --- | --- |
| 侧栏与新建分组报错表单 | `1280×800` / `1440×900` 触发新建分组报错，测量输入框与卡片宽度 | 通过 | —（Chromium 会话 `oxihelm-db-audit` 实测数据） | 侧栏搜索框 244px；悬停名宽 `146px`；报错表单 `flex-wrap` 后输入框由 `17px → 200px` `(实测)` |
| SQL 标签栏防重叠防裁切 | `1280×800` 下测量右侧 `测试连接` 与 `工具` 按钮边界 | 通过 | —（同上） | 修复断点为 `2xl:` 与库下拉 `max-w-28` 后，`testBtnRight:1189 < toolBtnLeft:1205`，零重叠零裁切 `(实测)` |
| SQL 结果区零死区 | `1440×900` 下测量 `SqlResultPanel` 底部留白 | 通过 | —（同上） | 底部死区由 `91px → 0px` `(实测)` |
| 冻结列不透明底色 | 检查冻结主键列计算样式与 alpha 通道，并在真桌面横向滚动复核 | 通过 | [real-mysql-orders-frozen.png](live-test-shots/real-mysql-orders-frozen.png) | `alpha=0.1 → 1`，移除 `bg-amber-950/40` `(实测)` |
| 四套主题 SQL 高亮对比度 | 核对 `clean-light` 等四套主题下 SQL token 与背景对比度 | 通过 | —（同上） | `clean-light` 对比度校准：字符串 `4.72` / 数字 `4.73` / 类型 `5.58` / 函数 `6.69` `(实测)` |
| 全量静态与构建门禁 | 运行 `pnpm verify:full`（15 项）及 `pnpm build` | 通过 | —（命令行输出） | 退出码 `0`，354.54s，15/15 PASS，本地提交 `ac4b135` `(实测)` |

### 模块 A：连接管理与只读保护（真桌面）

| 功能 | 怎么测 | 结果 | 证据截图路径 | 备注 |
| --- | --- | --- | --- | --- |
| 连接新建 / 探测 / 切换 | 依次创建 MySQL、只读 MySQL、PostgreSQL 18、SQLite、Redis 8 连接并执行探测 | 通过 | [real-mysql-orders.png](live-test-shots/real-mysql-orders.png) | MySQL 返回 `8.4.13`（8ms），SQLite `3.55.0`，Redis `PONG` `(实测)` |
| 新建分组与连接移动 | 新建分组「核心库」，将 `MySQL-A` 移入分组 | 通过 | [full-schema-diff.png](live-test-shots/full-schema-diff.png) | 侧栏显示「核心库」分组及成员计数 `(实测)` |
| 置顶 / 搜索过滤 / 删除连接 | 置顶 `SQLite-Demo`、搜索 `MySQL-RO`、删除误建连接 | 通过 | —（UIA 树实测） | 过滤命中、置顶排序与删除均实时生效 `(实测)` |
| 外部客户端配置导入弹窗 | 打开「导入外部客户端配置」弹窗检查支持源 | 通过 | —（UIA 树实测） | Navicat / DBeaver / DataGrip 选项正常展示与关闭 `(实测)` |
| 只读连接写保护 | 切换 `MySQL-RO` 连接查看顶部标识与工具栏状态 | 通过 | [full-schema-diff.png](live-test-shots/full-schema-diff.png) | 顶部展示 `READ ONLY` 标识条，`新增行` / `删除` / `导入` 按钮均 `enabled=false` `(实测)` |

### 模块 B：SQL 编辑器、参数、历史与事务（真桌面 + MySQL 8.4.13）

| 功能 | 怎么测 | 结果 | 证据截图路径 | 备注 |
| --- | --- | --- | --- | --- |
| SQL 单句查询与表→SQL 联动 | 在 MySQL 8.4 执行查询及从表视图联动生成 SQL | 通过 | [real-mysql-orders.png](live-test-shots/real-mysql-orders.png) | `orders` 联动查询返回 33 行（1ms） `(实测)` |
| 多语句执行与结果集内联对比 | 点击「执行全部 (2)」后打开「对比结果集」弹窗 | 通过 | [full-result-compare.png](live-test-shots/full-result-compare.png) | 变更行 5 / 20 单元格清晰呈红删绿增 `(实测)` |
| SQL 格式化 | 输入小写 `select` 语句执行格式化 | 通过 | —（UIA 树实测） | `select → SELECT` 关键字规范化 `(实测)` |
| 命名参数绑定 | 编写含 `:min_amt` 查询，绑定 `:min_amt = 400` 执行 | 通过 | —（UIA 树实测） | 返回精准 5 行（4ms） `(实测)` |
| Vim 模式 / 收藏片段 / 查询历史 | 切换 Vim 开关，分别打开收藏片段库与历史弹窗 | 通过 | —（UIA 树实测） | `Vim` 状态 `selected=true`；收藏库与 `SQL 查询历史 · MySQL-A`（`历史 3`）均正常 `(实测)` |
| 手动事务真库提交与回滚 | `BEGIN → INSERT tx_rollback_user → L1 确认 → ROLLBACK` 与 `BEGIN → INSERT tx_commit_user → L1 确认 → COMMIT` | 通过 | —（真库复核） | 回滚后真库 **`0` 行**，提交后真库 **`1` 行** `(实测)` |
| EXPLAIN 执行计划分析 | 对 `orders` 查询执行 `EXPLAIN` | 通过 | —（UIA 树实测） | 识别并展示全表扫描计划 `(实测)` |

### 模块 C：数据网格与表设计器（真桌面 + MySQL 8.4.13）

| 功能 | 怎么测 | 结果 | 证据截图路径 | 备注 |
| --- | --- | --- | --- | --- |
| 表格加载、NULL 展示与冻结列 | 打开 `oxi_live_ui_test.orders` 检查行数、NULL 与冻结 `id` 列 | 通过 | [real-mysql-orders.png](live-test-shots/real-mysql-orders.png)、[real-mysql-orders-frozen.png](live-test-shots/real-mysql-orders-frozen.png) | 初始 32 行，NULL 清晰标识，冻结列不透明无穿透 `(实测)` |
| 统计总数 / WHERE 过滤 / 重置 | 点击「统计总数」、输入 `WHERE amount > 400` 查询再点击「重置」 | 通过 | —（UIA 树实测） | 过滤精准返回 8 行，重置恢复 32 行 `(实测)` |
| 表头当前页列值筛选 | 打开 `筛选列 status` 菜单核验值分布 | 通过 | —（UIA 树实测） | 准确统计并显示 `paid (17)` `(实测)` |
| 行内新增与 L1 确认落库 | 行内新增 `ORD-LIVE-999`，过 L1 确认弹窗提交并核查 | 通过 | —（第一轮真库实测） | 提交落库为 **33 行**，表→SQL 联动一致 `(实测)` |
| 克隆为新行草稿 | 选中数据行点击「克隆为新行」 | 通过 | —（UIA 树实测） | 生成待提交草稿并提示「已新增 1 行待提交草稿（克隆），提交变更时统一风控确认」 `(实测)` |
| 表结构 / DDL 展示 | 切换 `表结构` 与 `DDL` 视图页签 | 通过 | —（UIA 树实测） | 正常展示字段定义与完整 DDL `(实测)` |
| 表设计器全部页签 | 打开表设计器逐页切换核验 | 通过 | [full-table-designer.png](live-test-shots/full-table-designer.png) | 字段 7 / 索引 1（`fk_orders_user`）/ 外键 1（`fk_orders_user`）/ 分区 / 触发器（`trg_orders_bi`）完整 `(实测)` |

### 模块 D：PG 18 红线风控、SQLite 与进阶工具（真桌面）

| 功能 | 怎么测 | 结果 | 证据截图路径 | 备注 |
| --- | --- | --- | --- | --- |
| PostgreSQL 18 生产防护与 L2 红线 | 连接标记生产环境 `metrics`（20 行），尝试删除行触发 L2 确认弹窗 | 通过 | [real-pg18-prod-l2.png](live-test-shots/real-pg18-prod-l2.png)、[real-pg18-l2-modal.png](live-test-shots/real-pg18-l2-modal.png) | 顶部展示 `PROD GUARD ON`，L2 红线弹窗禁用确认按钮，真库保持 20 行未误删 `(实测)` |
| SQLite 3.55.0 本地文件闭环 | 建连本地 SQLite 文件，多语句 `CREATE TABLE items` + `INSERT`，刷新对象树 | 通过 | —（UIA 树实测） | 影响 2 行，刷新后对象树出现 `items` 表 `(实测)` |
| 对象树 / 对象浏览器 / ER 关系图 / 会话监控 | MySQL 8.4 展开对象树（表 2 / 视图 1 / 触发器 1），打开 ER 图、活跃会话监控（5/5）与对象浏览器 | 通过 | [real-er-diagram.png](live-test-shots/real-er-diagram.png) | ER 关系图清晰展示 3 表 1 外键拓扑关系 `(实测)` |
| 5 大进阶工具弹窗 | 逐个打开并安全关闭：`Schema Diff 结构对比`、`数据库文档`、`字段血缘与表依赖影响分析`、`跨连接数据传输向导`、`数据库定时备份与恢复` | 通过 | [full-schema-diff.png](live-test-shots/full-schema-diff.png) | 全部弹窗正常打开与关闭，无崩溃或异常报错 `(实测)` |

### 模块 E：Redis 8.10.2 全闭环与暗色模式（真桌面）

| 功能 | 怎么测 | 结果 | 证据截图路径 | 备注 |
| --- | --- | --- | --- | --- |
| 建连、分组树/列表切换、Hash 详情与 `INFO server` | 连接 `Redis-QA`（`db15`），切换 `分组树`/`列表`，查看 Hash 详情并执行 `INFO server` | 通过 | [real-redis8-live.png](live-test-shots/real-redis8-live.png) | 冒号命名空间树与键值详情正常渲染 `(实测)` |
| 慢日志与备份/迁移弹窗 | 分别打开「Redis 慢日志（SLOWLOG GET）」与「备份 / 还原 / 跨库迁移」弹窗 | 通过 | —（UIA 树实测） | 弹窗正常打开与关闭 `(实测)` |
| 暗色主题切换 | 切换至暗色模式并打开「新增 Redis 键」弹窗截屏核验 | 通过 | [full-dark-desktop.png](live-test-shots/full-dark-desktop.png) | Toast 提示「已切换为暗色模式」，弹窗层级与对比度清晰 `(实测)` |
| 图形化新增键 + TTL + L1 复核 + `docker` 校验 | 在弹窗填入 `oxi_qa:ui_created` = `hello-oxihelm`、`指定秒数 = 600` → `确认新增` → L1 弹窗确认前查真库 → 确认后查真库 | 通过 | [full-dark-desktop.png](live-test-shots/full-dark-desktop.png) | 确认前真库 `GET=""`、`TTL=-2`、`DBSIZE=8`（确未提前落库）；确认后 1500ms 复核 `GET=hello-oxihelm`、`TTL=598`、`DBSIZE=9` `(实测)`；注：首次 700ms 抢跑因异步写入尚未结束读到空，源码 `crates/oxihelm-db/src/redis_driver.rs` 的 `save_key` 为原子 `SET ... EX` |
| 命令框删键 + L1 复核 + `docker` 校验 | 输入 `DEL oxi_qa:ui_created` → `执行` → 触发 L1 确认弹窗 → 确认执行后查真库 | 通过 | —（真库 + UIA 实测） | 删除后 `docker` 实测 `EXISTS=0`、`DBSIZE=8` `(实测)` |

---

## 三、未覆盖项与原因

| 未覆盖项 | 原因 |
| --- | --- |
| 条件构建器选列切换、每页条数下拉切换 | `cua-driver` UIA `ValuePattern.set_value` 不触发 HTML `<select>` 的 React `onChange`，下拉选择未能生效 |
| 克隆草稿最终落库（36 行）与表设计器实际执行 `ALTER` 建索引 | 本轮仅验证到克隆草稿生成与表设计器全部页签展示，未执行落库提交与建索引 DDL |
| 原生 Win32 文件选择弹窗（CSV / 本地文件导入导出） | 属系统级原生模态对话框，未纳入后台 UIA 自动化驱动 |
| MongoDB / ClickHouse / SQL Server / Oracle 真实容器实测 | 本机测试环境未运行上述 4 类 Docker 容器 |

---

## 四、发现的非阻断 UI 观察

1. **`ConnectionModal` 客户端私钥 placeholder 文案过期**（`apps/desktop/src/components/ConnectionSslFields.tsx`）：原提示仅写 `PostgreSQL / ClickHouse`，未同步补充迭代 G 已支持的 MySQL / MariaDB mTLS。**处理状态：已于本次交付同步修复并补充单测断言。**
2. **`clean-light` 下 `ErDiagramModal` 配色一致性**：白底画布搭配深藏青表卡片，可读性良好，但浅色主题一致性可后续优化（未改源码）。
3. **`Schema Diff` 目标库下拉文案轻微截断**：见 [full-schema-diff.png](live-test-shots/full-schema-diff.png)，右侧目标库 `information_schema` 略截断为 `information_schem`（未改源码）。
4. **人工 UI 触发 Redis 写/删时 L1 弹窗标题文案**：弹窗标题仍显示 `AI 执行前本地安全复核`，后续可按操作来源泛化为「执行前本地安全复核」（未改源码）。

---

## 五、隔离环境清理确认

- 测试桌面进程 PID `4492` 已终止：`PID_4492_ALIVE=False` `(实测)`；
- `cua-driver` 会话 `oxi-full-qa` 已结束：`active: false` `(实测)`；
- MySQL 测试库 `oxi_qa_a` / `oxi_qa_b` 已删除：`MYSQL_LEFTOVER=[]` `(实测)`；
- Redis `db15` 测试键已删除（保留原 5 个非测试键，未 `FLUSHDB`）：`DBSIZE=5`、`LEFTOVER=[]` `(实测)`；
- 临时目录文件（`oxihelm-desktop.exe`、`oxihelm-data`、`demo.sqlite`、`seed-mysql.sql`、`qa-helper.ps1`）均已清空，仓库外仅保留截图副本。

---

## 六、入仓截图索引（共 10 张）

| 轮次 | 截图 | 说明 |
| --- | --- | --- |
| 第一轮 | [real-mysql-orders.png](live-test-shots/real-mysql-orders.png) | MySQL 8.4 `orders` 表格与查询联动 |
| 第一轮 | [real-mysql-orders-frozen.png](live-test-shots/real-mysql-orders-frozen.png) | MySQL 8.4 冻结主键列不透明底色实测 |
| 第一轮 | [real-er-diagram.png](live-test-shots/real-er-diagram.png) | MySQL 8.4 ER 关系图（3 表 1 外键） |
| 第一轮 | [real-pg18-prod-l2.png](live-test-shots/real-pg18-prod-l2.png) | PostgreSQL 18 生产防护（`PROD GUARD ON`） |
| 第一轮 | [real-pg18-l2-modal.png](live-test-shots/real-pg18-l2-modal.png) | PostgreSQL 18 删行触发 L2 红线弹窗（禁点确认） |
| 第一轮 | [real-redis8-live.png](live-test-shots/real-redis8-live.png) | Redis 8 `db15` 冒号分组树、Hash 详情与 `INFO server` |
| 第二轮 | [full-dark-desktop.png](live-test-shots/full-dark-desktop.png) | 暗色模式切换与「新增 Redis 键」弹窗 |
| 第二轮 | [full-result-compare.png](live-test-shots/full-result-compare.png) | 多语句执行后内联「对比结果集」弹窗 |
| 第二轮 | [full-schema-diff.png](live-test-shots/full-schema-diff.png) | `Schema Diff 结构对比` 弹窗（含目标库略截断观察） |
| 第二轮 | [full-table-designer.png](live-test-shots/full-table-designer.png) | 表设计器完整页签视图（字段/索引/外键/分区/触发器） |
