# `oxh` CLI 与内置 MCP Server 开发手册

OxiHelm 的命令行工具 **`oxh`** 与内置本地 MCP Server **`oxihelm-mcp`** 均直接基于 `oxihelm-core` 构建，与桌面客户端共享相同的零知识加密保险库和 `L0 / L1 / L2` 三级风控规则。

---

## 一、`oxh` 命令行工具

### 1. 获取方式
- **直接下载**：从 [GitHub Releases](https://github.com/lyf0se/OxiHelm/releases/latest) 下载 `oxihelm-cli-mcp-x86_64-pc-windows-msvc.zip` 并解压出 `oxh.exe`。
- **源码构建**：`pnpm cli:build`（产物位于 `target/release/oxh(.exe)`）。

### 2. 环境变量（推荐，避免口令出现在进程历史）
| 变量名 | 说明 |
| :--- | :--- |
| `OXIHELM_VAULT_PASSWORD` | 保险库主密码 |
| `OXIHELM_BACKUP_PASSWORD` | `.oxhvault` 导出/导入独立备份口令（≥8 位） |
| `OXIHELM_NEW_VAULT_PASSWORD` | 主密码轮换时的新主密码 |
| `OXIHELM_READ_TIMEOUT_MS` | 只读查询超时（毫秒；默认 60000，0 表示不设限；超时取消服务端执行） |
| `OXIHELM_WRITE_TIMEOUT_MS` | 写操作超时（毫秒；默认 0 不设限；设限时超时仅停止等待、不取消服务端执行） |

### 3. 常用命令示例

```bash
# 查看应用与保险库概览（表格或 JSON）
oxh overview
oxh overview --json

# 离线 SQL 风控评估（搭配 --fail-on-l2 在 CI 中阻断 L2 高危语句，返回退出码 2）
oxh risk sql "DROP TABLE users;" --fail-on-l2 --json

# 导出与恢复 E2EE 加密备份（merge 为 L1，replace 为 L2）
oxh vault export ./backup.oxhvault --json
oxh vault import ./backup.oxhvault --mode merge --yes
oxh vault import ./backup.oxhvault --mode replace --yes --confirm-phrase REPLACE_VAULT

# 原子轮换主密码与查看本地脱敏审计日志
oxh vault passwd
oxh audit --limit 20 --json

# 接口调试、高并发压测与自动化用例套件
oxh http https://example.com/health --json
oxh bench https://example.com/health -c 10 -n 100 --yes --markdown
oxh suite https://example.com/health --json

# 数据库 SQL（已放开 MySQL / MariaDB / PostgreSQL / SQLite / ClickHouse / SQL Server / Oracle）
oxh sql prod_mysql "SELECT count(*) FROM orders;" --json

# 新建带安全参数的连接（只读 / TLS 模式 / 自定义 PEM / SSH 跳板机）
oxh conn add --name "只读 PG" --kind postgres --host 10.0.0.8 --user app --db shop \
  --read-only --ssl-mode verify-ca --ssl-ca ./ca.pem --ssh-tunnel bastion --json

# 只读分析与建模：EXPLAIN 执行计划 / 字段血缘（外键+视图 AST+历史推测+同名推测）/ 结构化文档
oxh explain shop_mysql "SELECT * FROM orders WHERE user_id = 1" --json
oxh lineage shop_mysql --history-file ./history.sql --json
oxh docs shop_mysql --json

# 全局语句超时：只读 30s 超时取消；写操作 10 分钟超时仅停止等待（0 表示不设限，越界启动即退出码 2）
oxh --read-timeout-ms 30000 --write-timeout-ms 600000 sql shop_mysql "SELECT 1;" --json
```

> 使用 `oxh --help` 或 `oxh <子命令> --help` 可查看全部 18 组子命令及参数说明。
>
> 全局 `--read-timeout-ms` / `--write-timeout-ms`（或同名环境变量）可在任意子命令使用：读超时（默认 60s）触发后向服务端发送取消请求；写超时（默认 0 不设限）触发后仅停止等待、不取消服务端执行；DDL 始终不限时；合法范围 0–86400000 毫秒。
>
> `conn add` 的安全参数会按驱动能力清单（`crates/oxihelm-types/src/driver-capabilities.json`）显式校验：
> 引擎不支持 `--ssl-mode` / `--ssl-ca` / `--ssl-cert` / `--ssl-key` / `--ssh-tunnel` 时直接拒绝，绝不静默忽略；
> PEM 参数支持文件路径或内联 PEM 文本（`-----BEGIN ...`）。

---

## 二、内置本地 MCP Server（`oxihelm-mcp`）

`oxihelm-mcp` 实现标准 **stdio JSON-RPC 2.0** 协议，可将 OxiHelm 的只读概览、数据库查询、主机监控、日志读取与环境巡检安全接入外部 AI 编程工具。

### 1. 安全边界承诺
- **默认只读安全模式**：未显式传入 `--allow-write` 时，自动拦截一切 `L1` / `L2` 写入与破坏性工具调用。
- **零明文泄漏**：严禁暴露任何返回连接密码、SSH 私钥、AI API Key、TOTP 密钥/验证码或 `.oxhvault` 解密内容的工具与资源。
- **强制确认**：即使显式开启 `--allow-write`，高危操作依然必须经过 `oxihelm-core` 风控解析与确认口令校验。
- **作用域限权（`--scope`）**：按连接分组 / 引擎类型 / 环境 / 连接名或 ID + 库路径 glob 限制可访问范围；
  `oxihelm_list_connections` 只返回作用域内连接，越界调用返回结构化拒绝错误；非法规则启动即失败（fail-closed）。
- **细粒度确认策略（`--confirm-policy`）**：`high-risk`（默认）/ `off`（`--allow-write` 下 L1 自动确认，L2 仍需口令）/
  `full`（所有非只读操作均须 `confirmed=true` + 非空 `confirmPhrase`）。

### 2. 客户端接入配置

在 OxiHelm 桌面端 **设置 → 内置本地 MCP Server** 中可直接一键复制已绑定本机路径的配置。通用模板如下（适用于 Claude Desktop、Cursor、Antigravity 等支持 stdio MCP 的客户端）：

```json
{
  "mcpServers": {
    "oxihelm": {
      "command": "oxihelm-mcp",
      "args": ["--data-dir", "<你的 OxiHelm 数据目录>"],
      "env": {
        "OXIHELM_VAULT_PASSWORD": "<替换为你的保险库主密码>"
      }
    }
  }
}
```

> 若从 Release 压缩包解压，可将 `"command"` 填为 `oxihelm-mcp.exe` 的绝对路径。

### 3. 内置能力范围
- 提供 **19 个工具**（12 个非数据库工具 + 7 个数据库工具）：
  - 数据库工具：`oxihelm_db_schema`（对象树；可选 `database` 仅返回指定库，受 `--scope` 过滤）、`oxihelm_db_query`（SQL，已放开 MySQL / MariaDB / PostgreSQL / SQLite / ClickHouse / SQL Server / Oracle）、
    `oxihelm_db_table_structure`（表/视图字段·索引·外键·DDL）、`oxihelm_db_objects`（例程/触发器/序列/事件元数据）、
    `oxihelm_db_explain`（只读 EXPLAIN）、`oxihelm_db_docs`（结构化数据库文档数据：表/视图结构 + 对象元数据）、
    `oxihelm_field_lineage`（四档字段血缘：确定外键 / 视图 AST / 历史推测 / 同名推测）。
  - 非数据库工具：概览巡检、风险定级、连接列表（受作用域过滤）、Redis 扫描/命令、SSH 指标/命令、HTTP 请求、测试套件、Docker 概览/日志、运行环境检测。
- 提供 **3 个只读资源**（保险库与工作台元信息、连接摘要清单、环境状态摘要；均已脱敏）。

### 3.1 作用域与确认策略示例

```bash
# 仅允许访问 relational 分组中库名以 shop_ 开头的库，以及 test 环境的全部连接
oxihelm-mcp --data-dir ./oxihelm-data \
  --scope "group:relational/shop_*" --scope "env:test"

# 连接名/ID/引擎/环境匹配与库路径 glob 组合
oxihelm-mcp --scope "name:dev-mysql/shop_*" --scope "kind:postgres,clickhouse/analytics_*"

# 为 MCP 会话设置全局语句超时（与 oxh 语义一致）
oxihelm-mcp --data-dir ./oxihelm-data --read-timeout-ms 30000 --write-timeout-ms 600000

# 显式放开写操作，并采用最严格的 full 确认策略
oxihelm-mcp --allow-write --confirm-policy full --scope "group:sql/dev_*"
```

> `--scope` 语法：`<目标匹配>[/<库名 glob>]`；目标匹配支持 `*`（全部）、`name:<glob>`、`id:<glob>`、`kind:<类型列表>`、
> `env:<环境列表>`、`group:<分组列表>`（`relational` / `embedded` / `analytics` / `cache` / `document` / `ssh` / `remote` / `sql` / `db` / `network`）
> 或精确连接名/ID。`--scope` 可重复传入多条规则；`kind:` / `env:` / `group:` 的逗号属于同一条规则内的列表分隔符（不会被拆成多条规则）。
> 省略 `--scope` 时保持全部连接可用（向后兼容）。
> 库路径受限时，MCP 同时对 SQL 做 AST 级跨库守卫（MySQL/ClickHouse `db.table`、SQL Server 三段式名、Oracle `owner.table`、SQLite 禁用 `ATTACH`/`DETACH`/`VACUUM INTO` 且仅允许 `main`/`temp`），
> `oxihelm://connections` 资源与 `oxihelm_db_schema` 库树同样按作用域过滤，越界请求返回「超出 MCP 作用域限权」。

### 4. 故障排查
- **提示保险库未解锁**：检查 `OXIHELM_VAULT_PASSWORD` 是否正确，并确认 `--data-dir` 与桌面端使用的数据目录一致（便携模式下指向 `oxihelm-data`）。
- **写操作被拒绝**：确认你确实需要放开写权限后再在 `args` 中显式追加 `"--allow-write"`，并按工具 Schema 提供风控确认参数。
