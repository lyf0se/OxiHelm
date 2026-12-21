# `oxh` CLI 与内置 MCP Server 开发手册

OxiHelm 的命令行工具 **`oxh`** 与内置本地 MCP Server **`oxihelm-mcp`** 均直接基于 `oxihelm-core` 构建，与桌面客户端共享相同的零知识加密保险库和 `L0 / L1 / L2` 三级风控规则。

---

## 一、`oxh` 命令行工具

### 1. 获取方式
- **直接下载**：从 [GitHub Releases](https://github.com/lyf0se/OxiHelm/releases/tag/v0.1.0) 下载 `oxihelm-cli-mcp-x86_64-pc-windows-msvc.zip` 并解压出 `oxh.exe`。
- **源码构建**：`pnpm cli:build`（产物位于 `target/release/oxh(.exe)`）。

### 2. 环境变量（推荐，避免口令出现在进程历史）
| 变量名 | 说明 |
| :--- | :--- |
| `OXIHELM_VAULT_PASSWORD` | 保险库主密码 |
| `OXIHELM_BACKUP_PASSWORD` | `.oxhvault` 导出/导入独立备份口令（≥8 位） |
| `OXIHELM_NEW_VAULT_PASSWORD` | 主密码轮换时的新主密码 |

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
```

> 使用 `oxh --help` 或 `oxh <子命令> --help` 可查看全部 15 组子命令及参数说明。

---

## 二、内置本地 MCP Server（`oxihelm-mcp`）

`oxihelm-mcp` 实现标准 **stdio JSON-RPC 2.0** 协议，可将 OxiHelm 的只读概览、数据库查询、主机监控、日志读取与环境巡检安全接入外部 AI 编程工具。

### 1. 安全边界承诺
- **默认只读安全模式**：未显式传入 `--allow-write` 时，自动拦截一切 `L1` / `L2` 写入与破坏性工具调用。
- **零明文泄漏**：严禁暴露任何返回连接密码、SSH 私钥、AI API Key、TOTP 密钥/验证码或 `.oxhvault` 解密内容的工具与资源。
- **强制确认**：即使显式开启 `--allow-write`，高危操作依然必须经过 `oxihelm-core` 风控解析与确认口令校验。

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
- 提供 **14 个工具**（涵盖概览巡检、风险定级、数据库只读查询、Redis 扫描、Docker 状态与日志、HTTP 调试、软件环境检测等）。
- 提供 **3 个只读资源**（保险库与工作台元信息、连接摘要清单、环境状态摘要；均已脱敏）。

### 4. 故障排查
- **提示保险库未解锁**：检查 `OXIHELM_VAULT_PASSWORD` 是否正确，并确认 `--data-dir` 与桌面端使用的数据目录一致（便携模式下指向 `oxihelm-data`）。
- **写操作被拒绝**：确认你确实需要放开写权限后再在 `args` 中显式追加 `"--allow-write"`，并按工具 Schema 提供风控确认参数。
