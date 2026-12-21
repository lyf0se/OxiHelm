# OxiHelm（锈舵）

> **一舵统全局** —— 开源、轻量、本地优先、完全安全的 Rust 开发 · 运维 · 测试一体化桌面工作台。

[![License](https://img.shields.io/badge/License-Apache--2.0-orange.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Core-Rust%20Workspace-E06C3A.svg)](Cargo.toml)
[![Frontend](https://img.shields.io/badge/UI-Tauri%202%20%2B%20React%2019%20%2B%20TS-3178C6.svg)](apps/desktop/package.json)

## 为什么做 OxiHelm？

日常研发中，桌面常常同时塞满 Navicat、Xshell、RedisManager、Postman、抓包工具、压测工具与一堆零散脚本：内存占用高、窗口来回切换割裂，许多商业一体化客户端还会通过连接数、设备数和核心功能设置付费墙。

**OxiHelm** 提供一个**完全开源（Apache-2.0）、纯本地部署运行、零遥测上报、无连接数限制**的一体化工作台：

- **纯本地优先与零知识加密**：连接凭证、SSH 私钥、HTTP 请求敏感头/体、AI API Key 与 2FA Base32 密钥全部通过 `Argon2id` + `AES-256-GCM`（独立随机 96-bit Nonce + 记录级 AAD）加密存放于本机 SQLite 保险库，内存密钥由 `zeroize` 自动清零，支持事务性主密码轮换、闲置自动锁定与本地脱敏审计日志。
- **一套 Rust 无界面内核，三端共享**：解耦的 Rust Workspace 同时驱动 **Tauri 2 桌面客户端**、**统一 CLI 工具 `oxh`** 与 **内置本地 stdio MCP Server `oxihelm-mcp`**。
- **三级安全风控闭环（L0/L1/L2）**：无论是人工操作、BYOK AI 建议、CLI 命令还是外部 MCP 调用，所有 SQL / Shell / Redis / HTTP / Docker / 服务 / 备份操作都经过 Rust 服务端静态解析与强制风控（`L0 只读` / `L1 二次确认` / `L2 红线口令解锁`）。

## 9 大核心模块总览（9/9 已就绪）

| 模块 | 阶段 | 核心能力 |
| :--- | :--- | :--- |
| **零知识加密保险库** | Phase 0 / 3.3 / 3.4 | `Argon2id + AES-256-GCM + AAD`、主密码原子轮换、闲置自动锁定、脱敏审计日志（最新 500 条）、`.oxhvault` E2EE 导出/恢复 |
| **BYOK AI 助手与三级风控** | Phase 1.2 | 直连 DeepSeek / OpenAI / 通义千问 / Ollama / 自定义兼容端点，自动提取建议命令并执行 L0/L1/L2 风险定级，敏感头自动脱敏 |
| **开发工作台（DB & Redis）** | Phase 1.1 / 2.5 | MySQL / PostgreSQL（含原生二进制 `NUMERIC` 解码与多语句回退）/ SQLite / Redis 连通探测、对象树、SQL 执行、CSV/JSON 导出、Redis 键空间扫描 |
| **运维中枢（SSH / SFTP & Docker）** | Phase 1.2 / 2.2 | 纯 Rust `russh` 交互终端（`xterm.js`）、SFTP 文件管理（在线编辑/上传/下载/删除风控）、无代理主机监控、`bollard` 本地 Docker 容器/镜像/日志 |
| **测试实验室（抓包 / API / 压测 / 用例）** | Phase 1.1 / 2.3–2.5 | 纯 Rust + `ring` 本地 MITM HTTPS 抓包与私有 CA → HTTP API 与 cURL 双向转换 → 高并发压测（P50/P90/P95/P99 与直方图）→ AI/离线 8 断言测试用例与 Markdown 报告 |
| **本地离线工具箱** | Phase 2.1 | 本机端口查杀（风控守卫）、加密 2FA TOTP（RFC 6238 / `otpauth://`）、JWT 离线解码、SHA 哈希、强密码与 UUID 生成、DNS/TCP 探测 |
| **本地软件服务与环境中心** | Phase 3.1 | 并发静默扫描 12 类开发运行环境、6 套快捷服务模板、无黑窗进程守护与 500 行有界日志、一键加密建连 |
| **统一命令行工具（`oxh`）** | Phase 3.2 | 15 组子命令共享内核与风控，支持 `--json` 结构化输出、`--fail-on-l2` CI 门禁与 `vault export/import/passwd` / `audit` |
| **内置 MCP Server（`oxihelm-mcp`）** | Phase 3.3 | 标准 stdio JSON-RPC 2.0，默认只读安全模式（14 个工具 + 3 个只读资源），对接 Claude Desktop / Cursor / Antigravity |

## 分阶段路线图

- [x] **Phase 0**：Rust Workspace 工程底座、零知识加密保险库（`oxihelm-vault`）、AI 三级风控解析引擎（`oxihelm-ai`）、Tauri 2 安全桥接与桌面工作台框架。
- [x] **Phase 1.1 / 1.2**：SQLite / MySQL / Redis 工作台、HTTP API & cURL、纯 Rust `russh` SSH/SFTP 与主机监控、BYOK AI 助手对话闭环。
- [x] **Phase 2.1–2.5**：离线工具箱（端口查杀 / 2FA）、本地 Docker 运维、高并发压测引擎、纯 Rust + `ring` MITM HTTPS 抓包、PostgreSQL 原生驱动与 AI/离线自动化测试套件。
- [x] **Phase 3.1**：本地软件服务进程守护、12 类运行环境巡检与快捷模板一键建连（`oxihelm-runtime`）。
- [x] **Phase 3.2**：统一命令行工具 `oxh`（`oxihelm-cli`）。
- [x] **Phase 3.3**：内置本地 stdio MCP Server（`oxihelm-mcp`）与 E2EE `.oxhvault` 加密备份/恢复。
- [x] **Phase 3.4**：主密码原子事务轮换、本地脱敏安全审计日志、闲置自动锁定、Vite 三方依赖分包优化与跨平台 CI / Release 流水线。

详细架构设计请阅读 [docs/DESIGN.md](docs/DESIGN.md)。

## 工程结构

```text
OxiHelm/
├── .github/workflows/         # 双平台 CI 校验与三端 Release 草稿发布流水线
├── Cargo.toml                 # Rust Workspace 根配置
├── package.json               # 根目录构建、校验与 CLI/MCP 快捷脚本
├── apps/
│   ├── desktop/               # React 19 + TypeScript + Tailwind CSS v4 + Vitest UI E2E
│   └── src-tauri/             # Tauri 2 原生桌面薄壳与 IPC 转发
├── crates/
│   ├── oxihelm-types/         # 公共数据模型、风控枚举与统一错误契约
│   ├── oxihelm-vault/         # Argon2id + AES-256-GCM 零知识保险库、.oxhvault 与审计日志
│   ├── oxihelm-ai/            # SQL / Shell / Redis / HTTP 静态风控引擎与 BYOK 客户端
│   ├── oxihelm-db/            # SQLite / MySQL / PostgreSQL / Redis 异步驱动引擎
│   ├── oxihelm-ops/           # russh SSH 终端 / SFTP / 主机监控 / bollard Docker 引擎
│   ├── oxihelm-test/          # HTTP API / cURL / 压测 / MITM 抓包 / 测试用例断言引擎
│   ├── oxihelm-toolbox/       # 端口查杀 / 2FA TOTP / JWT / 哈希 / 密码 / TCP 探测
│   ├── oxihelm-runtime/       # 12 类运行环境扫描、服务模板与静默进程守护
│   ├── oxihelm-core/          # Headless 核心编排中枢（桌面端 / CLI / MCP 共用）
│   ├── oxihelm-cli/           # 统一命令行工具 `oxh`
│   └── oxihelm-mcp/           # 内置本地 stdio MCP Server `oxihelm-mcp`
└── docs/
    └── DESIGN.md              # 完整架构设计文档
```

## 快速开始与常用命令

### 前置依赖
- **Rust**：1.82+（通过 `rustup` 安装；Windows 需 Visual Studio C++ Build Tools，无需 `cmake`/`nasm`）
- **Node.js**：20+ 与 **pnpm** 10+

### 开发与校验

```bash
# 1. 安装前端依赖
pnpm install

# 2. 启动桌面客户端开发模式
pnpm tauri:dev

# 3. 执行完整本地自检（Rust 格式 + Clippy -D warnings + 测试 + 前端测试 + 构建）
pnpm check:all

# 4. 单独构建 Release 版 CLI 与 MCP 二进制
pnpm cli:build
pnpm mcp:build

# 5. 构建桌面生产安装包
pnpm tauri:build
```

## `oxh` CLI 常用示例

```bash
# 全局概览（表格或结构化 JSON）
oxh overview
oxh overview --json

# 离线风险评估与 CI 门禁（L2 高危返回退出码 2）
oxh risk sql "DROP TABLE users;" --fail-on-l2 --json

# 导出与跨机器恢复 E2EE 加密备份（推荐通过环境变量传入口令）
export OXIHELM_VAULT_PASSWORD="your-master-password"
export OXIHELM_BACKUP_PASSWORD="your-backup-password"
oxh vault export ./backup.oxhvault --json
oxh vault import ./backup.oxhvault --mode merge --yes
oxh vault import ./backup.oxhvault --mode replace --yes --confirm-phrase REPLACE_VAULT

# 轮换主密码与查看本地安全审计日志
export OXIHELM_NEW_VAULT_PASSWORD="your-new-master-password"
oxh vault passwd
oxh audit --limit 20 --json

# 接口调试、并发压测与自动化用例套件
oxh http https://example.com/health --json
oxh bench https://example.com/health -c 10 -n 100 --yes --markdown
oxh suite https://example.com/health --json
```

## 接入内置 MCP Server（Claude Desktop / Cursor / Antigravity）

在应用 **设置 → 内置本地 MCP Server** 中可直接一键复制绑定当前数据目录的配置，示例：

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

> 安全提示：`oxihelm-mcp` **默认运行于只读安全模式**，仅放行 L0 只读查询/扫描/指标/日志/环境巡检工具与 3 个只读资源，拒绝一切变更与破坏性操作。如需受控放开写操作，需由用户显式在 `args` 中追加 `"--allow-write"` 并传递风控确认参数。

## 便携模式

在可执行文件或运行工作目录旁新建 `oxihelm-data` 文件夹即可自动启用便携模式，所有加密数据库、CA 证书与托管服务配置随目录携带。

## 安全声明

安全是 OxiHelm 的第一设计原则，详见 [SECURITY.md](SECURITY.md)。

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 协议完全开源。
