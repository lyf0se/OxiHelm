<div align="center">

<img src="apps/src-tauri/icons/128x128@2x.png" width="92" alt="OxiHelm Logo" />

# OxiHelm（锈舵）

**一舵统全局 —— 开源、轻量、本地优先的 Rust 开发 · 运维 · 测试一体化桌面工作台**

[![Release](https://img.shields.io/badge/Release-v0.2.2-0D9488.svg?style=flat-square)](https://github.com/lyf0se/OxiHelm/releases/tag/v0.2.2)
[![License](https://img.shields.io/badge/License-Apache--2.0-334155.svg?style=flat-square)](LICENSE)
[![Rust](https://img.shields.io/badge/Core-Rust%201.89%2B-E06C3A.svg?style=flat-square)](Cargo.toml)
[![Tauri](https://img.shields.io/badge/Desktop-Tauri%202%20%2B%20React%2019-24C8DB.svg?style=flat-square)](apps/src-tauri/tauri.conf.json)
[![Security](https://img.shields.io/badge/Security-Argon2id%20%2B%20AES--256--GCM-10B981.svg?style=flat-square)](SECURITY.md)
[![Telemetry](https://img.shields.io/badge/Telemetry-Zero-64748B.svg?style=flat-square)](SECURITY.md)

[快速下载](#-下载与安装) · [核心能力](#-核心工作台) · [安全架构](#-安全与风控体系) · [CLI 与 MCP](#-cli-与-mcp-生态) · [使用指南](docs/USER_GUIDE.md) · [系统架构](docs/ARCHITECTURE.md)

</div>

---

## 为什么选择 OxiHelm？

现代研发工程师的桌面往往同时驻留着数据库客户端、SSH 终端、SFTP 工具、Docker 面板、接口调试器、HTTPS 抓包代理、压测脚本和本地环境管理器：窗口割裂、内存动辄突破数 GB，且大量工具对连接数、高级功能和团队协同设置付费墙。

**OxiHelm（锈舵）** 基于解耦的 **Rust Workspace 无头内核** 构建，在一个约 **5–8 MB** 安装包的轻量化桌面应用中，完整整合 **开发 · 运维 · 测试 · 本地软件服务 · 离线工具箱 · AI 安全闭环**，并同时提供 **命令行工具 `oxh`** 与 **内置 stdio MCP Server `oxihelm-mcp`**。

- **完全开源 · 无付费墙**：遵循 Apache-2.0 协议，无连接数限制、无设备数限制、无订阅墙。
- **本地优先 · 零遥测**：不依赖中心化账号或云端服务器，仅在用户主动点击「检查更新」时请求 GitHub Releases。
- **零知识加密保险库**：全部敏感凭证经 `Argon2id` + `AES-256-GCM`（独立随机 96-bit Nonce + 记录级 AAD）加密存储于本地 SQLite，内存密钥由 `zeroize` 自动清零。
- **三端统一风控闭环**：桌面端、BYOK AI 助手、`oxh` CLI 与 `oxihelm-mcp` 共享同一套 Rust 服务端解析引擎，强制执行 `L0 / L1 / L2` 三级安全定级与人工确认。

---

## 方案对比

| 维度 | 传统多工具拼盘 | 商业闭源客户端 | **OxiHelm（锈舵）** |
| :--- | :---: | :---: | :---: |
| 覆盖范围 | 需安装 6–10 款软件 | 部分集成 | **6 大工作台 + CLI + MCP 一体化** |
| 安装包体积 | 数百 MB 至数 GB | 100 MB+ | **~5.1 MB（NSIS）/ ~8.0 MB（MSI）** |
| 数据归属与隐私 | 分散在多个目录/云端 | 常绑定云账号 | **100% 本地 SQLite 零知识加密** |
| 连接数与核心能力 | 各异 | 常设连接数/功能付费墙 | **无限制 · 完全免费开源** |
| AI 写操作安全 | 无统一拦截 | 规则不透明 | **Rust 静态解析 + L0/L1/L2 强制确认** |
| 外部自动化协议 | 割裂 | 封闭 | **内置 `oxh` CLI 与只读默认 MCP Server** |
| 授权协议 | 混合 | 专有闭源 | **Apache-2.0** |

---

## 核心工作台

| 工作台 | 核心能力与技术亮点 |
| :--- | :--- |
| **首页总览** | 保险库状态、快捷建连、高频连接色标卡片、最近访问与全局命令面板（`Ctrl+K`）。 |
| **开发工作台（DB & Redis）** | 覆盖 **15 种连接类型**（含 **8 种原生数据库驱动**：MySQL、MariaDB、PostgreSQL、SQLite、Redis、MongoDB、ClickHouse、SQL Server，以及 Oracle、SSH、SSH 隧道、RDP、Telnet、串口、HTTP 环境）；提供 **CodeMirror 6 SQL 编辑器与多结果集**、**SSH 跳板机与 SSL/TLS 加密**、**可视化筛选构建器与表结构设计器（DDL 预览）**、**CSV/JSON 导入向导**、**EXPLAIN 执行计划/AI 索引建议/活跃会话监控**、**纯 SVG ER 关系图与跨库 Schema Diff**、**本地 CSV/JSON/Parquet/SQLite 即拖即查**，以及 Redis `db0–db15` 与 Java 序列化解码。 |
| **运维中枢（SSH / SFTP & 云边运维）** | 纯 Rust `russh` 多标签交互终端（`xterm.js`，会话保活不清空）、SFTP 并排文件管理（在线编辑/上传/下载/删除风控）、无代理主机监控、`bollard` 本地 Docker 容器/镜像/日志，并内置 **网站部署**、**SSL 证书检测/申请**、**网页监控** 与 **内网穿透**。 |
| **测试实验室（抓包 → API → 压测 → 用例）** | 纯 Rust + `ring` 本地 **MITM HTTPS 抓包** 与私有根 CA → 一键回放至 **HTTP API 工作台**（支持 cURL 双向转换与敏感头脱敏）→ **高并发压测引擎**（P50/P90/P95/P99 与延迟直方图）→ **AI / 离线 8 断言测试用例** 与 Markdown 报告。 |
| **软件服务管理中心** | 内置 **39 款本地开发服务与运行时**、**42 款离线官方品牌图标**、统一 4 标签居中管理弹窗（`服务` / `版本管理` / `配置文件` / `日志`）与自定义托管进程守护；Windows 端支持 **30 款官方便携包（51 条实测直链）** 后台非阻塞流式下载、实时 MB/s 速率、一键取消与原生置顶目录选择器，绝不污染系统目录。 |
| **离线工具箱** | 端口查杀（风控守卫）、加密 2FA TOTP（RFC 6238 / `otpauth://`）、JWT 离线解码、SHA/MD5 哈希、强密码/UUID 生成、离线二维码、网络出口与延迟诊断、微信多开（原生置顶文件选择）等日常高频工具。 |

> 全界面采用原创 **OxiHelm Studio** 设计语言，支持浅色/暖白/深海/极夜多套主题与强调色无刷新切换，所有弹窗均内置防拖拽误关闭保护。

---

## 安全与风控体系

OxiHelm 的所有敏感操作都在 Rust 内核层（`oxihelm-core` + `oxihelm-vault` + `oxihelm-ai`）强制校验，绝不依赖前端单方面放行：

| 风险等级 | 典型操作 | 强制策略 |
| :---: | :--- | :--- |
| **L0 只读安全** | `SELECT`、对象树查询、SFTP 列目录、主机指标、日志读取、环境探测 | 直接放行，零干扰。 |
| **L1 写变更确认** | `UPDATE`、带 `WHERE` 的 `DELETE`、重启容器/托管服务、修改远端文件、`.oxhvault` 合并恢复 | 强制弹出完整待执行语句二次确认框。 |
| **L2 红线口令** | `DROP`、`TRUNCATE`、无 `WHERE` 删除、`rm -rf`、`kill -9`、`docker rm/rmi`、替换保险库、`PROD` 写操作 | 强制输入目标名称/确认口令解锁，并写入脱敏本地审计日志。 |

密码学与隐私细节详见 [SECURITY.md](SECURITY.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：
- 主密钥派生：`Argon2id`（`32 MiB` / `2 轮` / `1 并发` + 16 字节随机盐）。
- 凭证加密：`AES-256-GCM` + 独立 96-bit 随机 Nonce + 记录级 AAD，防止密文篡改与跨记录移植。
- 备份恢复：独立口令 E2EE `.oxhvault` 封装，支持 `merge`（L1）与 `replace`（L2）事务恢复。
- 主密码轮换：单个 SQLite 事务内原子重加密全部密文表；失败自动回滚。
- 审计与锁定：最近 500 条脱敏审计日志；默认 15 分钟闲置自动锁定并清零内存密钥。

---

## 下载与安装

前往 [GitHub Releases](https://github.com/lyf0se/OxiHelm/releases/tag/v0.2.2) 下载对应平台产物（**Windows x64** 为完整实机验证版；**macOS Apple Silicon** 与 **Linux x64** 为云端构建实验预览版）：

| 安装包 | 说明 |
| :--- | :--- |
| `OxiHelm_0.2.2_x64-setup.exe` | **推荐** —— Windows x64 NSIS 安装程序（支持简体中文 / English，当前用户无提权安装，后续支持应用内原位无感覆盖更新）。 |
| `OxiHelm_0.2.2_x64_zh-CN.msi` | Windows x64 MSI 企业分发安装包（简体中文）。 |
| `OxiHelm_0.2.2_aarch64.dmg` | macOS Apple Silicon 实验预览包（未签名，首次打开请执行 `xattr -cr /Applications/OxiHelm.app`）。 |
| `OxiHelm_0.2.2_amd64.deb` / `AppImage` | Linux x64 实验预览包（Debian/Ubuntu 与通用便携格式）。 |
| `oxihelm-cli-mcp-*` | 独立 Release 版 `oxh`（CLI）与 `oxihelm-mcp`（MCP Server）。 |
| `SHA256SUMS.txt` | 官方全平台 SHA-256 校验清单。 |

**校验下载文件完整性（PowerShell）：**

```powershell
Get-FileHash .\OxiHelm_0.2.2_x64-setup.exe -Algorithm SHA256
```

**便携模式：** 在可执行文件或工作目录旁创建 `oxihelm-data` 文件夹即可自动启用便携模式，全部加密数据库、CA 证书与托管服务配置随目录迁移。

---

## CLI 与 MCP 生态

一套内核同时驱动终端自动化与外部 AI 编程代理，完整参考请查阅 [docs/CLI_AND_MCP.md](docs/CLI_AND_MCP.md)。

### `oxh` 命令行速览

```bash
# 查看保险库与模块状态（支持 JSON 结构化输出）
oxh overview --json

# 离线风控评估与 CI 门禁（命中 L2 高危返回退出码 2）
oxh risk sql "DROP TABLE users;" --fail-on-l2 --json

# E2EE 加密备份、合并恢复与审计日志
export OXIHELM_VAULT_PASSWORD="your-master-password"
export OXIHELM_BACKUP_PASSWORD="your-backup-password"
oxh vault export ./backup.oxhvault --json
oxh vault import ./backup.oxhvault --mode merge --yes
oxh audit --limit 20 --json

# 接口调试、高并发压测与自动化断言套件
oxh sql shop_mysql "SELECT count(*) FROM orders;" --json
oxh explain shop_mysql "SELECT * FROM orders WHERE user_id = 1" --json
oxh lineage shop_mysql --json
oxh docs shop_mysql --json
oxh http https://example.com/health --json
oxh bench https://example.com/health -c 10 -n 100 --yes --markdown
```

### 接入 `oxihelm-mcp`（Claude Desktop / Cursor / Antigravity）

在应用 **设置 → 内置本地 MCP Server** 中可一键复制绑定当前数据目录的配置：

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

> **默认只读安全模式**：`oxihelm-mcp` 默认仅开放 L0 只读工具与 3 个只读资源，拒绝一切变更与破坏性调用，且严禁暴露任何明文密码、SSH 私钥、API Key 或 TOTP 种子。
> 内置 19 个工具（含表结构、对象元数据、EXPLAIN、数据库文档与四档字段血缘只读工具），并支持 `--scope` 按连接分组/库路径限权与 `--confirm-policy off|high-risk|full` 细粒度确认策略，详见 [docs/CLI_AND_MCP.md](docs/CLI_AND_MCP.md)。

---

## 从源码构建

### 前置依赖
- **Rust**：`1.89+`（Windows 需 Visual Studio C++ Build Tools，无需 OpenSSL / CMake / NASM）
- **Node.js**：`20+` 与 **pnpm** `10+`
- **Linux 额外依赖**：`libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf pkg-config libssl-dev`

### 常用命令

```bash
# 安装依赖
pnpm install

# 启动桌面客户端开发模式
pnpm tauri:dev

# 运行全量本地质量门禁（fmt + clippy -D warnings + Rust 测试 + 前端测试 + 构建）
pnpm check:all

# 构建桌面生产安装包 / 独立 CLI & MCP
pnpm tauri:build
pnpm cli:build
pnpm mcp:build
```

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | 完整使用指南：安装、便携模式、6 大工作台操作流、常见问题 FAQ |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 技术架构设计：Workspace 分层、11 个 Crate 职责、密码学、风控与流式下载引擎 |
| [docs/CLI_AND_MCP.md](docs/CLI_AND_MCP.md) | `oxh` CLI 命令手册与 `oxihelm-mcp` 工具/资源清单及 IDE 接入教程 |
| [docs/DESIGN.md](docs/DESIGN.md) | 产品设计原则、交互规范与版本演进路线 |
| [SECURITY.md](SECURITY.md) | 安全设计承诺与漏洞私密上报指引 |
| [CHANGELOG.md](CHANGELOG.md) | 版本发布变更记录 |

---

## 许可证

本项目基于 [Apache License 2.0](LICENSE) 完全开源。

Copyright © 2026 OxiHelm Contributors.
