# OxiHelm（锈舵）

> **一舵统全局** —— 开源、轻量、本地优先、完全安全的 Rust 开发 · 运维 · 测试一体化桌面工作台。

[![License](https://img.shields.io/badge/License-Apache--2.0-orange.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/Core-Rust%20Workspace-E06C3A.svg)](Cargo.toml)
[![Frontend](https://img.shields.io/badge/UI-Tauri%202%20%2B%20React%2019%20%2B%20TS-3178C6.svg)](apps/desktop/package.json)

## 为什么做 OxiHelm？

日常研发中，我们的桌面常常同时塞满 Navicat、Xshell、RedisManager、Postman、抓包工具、压测工具和一堆零散脚本：不仅内存占用动辄数 GB、窗口来回切换极度割裂，很多商业一体化客户端还会通过连接数、设备数和核心功能筑起高昂的订阅付费墙。

**OxiHelm** 希望提供一个**完全开源（Apache-2.0）、纯本地部署运行、零遥测上报、无连接数限制**的一体化工作台：

- **纯本地优先与零知识安全**：所有连接配置、SSH 私钥、数据库密码与 API Key 均在本地通过 `Argon2id` + `AES-256-GCM` 加密保存于 SQLite 保险库中，内存敏感数据自动清零（`zeroize`），绝不主动向任何第三方服务器上传数据。
- **Rust 原生内核，多端复用**：基于解耦的 Rust Workspace 分层架构，所有核心引擎与 UI 彻底分离，未来可由同一套内核同时驱动 **桌面客户端（Tauri 2）**、**CLI（`oxh`）** 与 **MCP Server**。
- **AI 三级风控安全闭环**：支持 BYOK（自带 DeepSeek / OpenAI / Claude / Ollama 本地模型 Key），所有由 AI 生成的 SQL 与 Shell 命令均经过 Rust 本地风控引擎分级解析（`L0 只读` / `L1 写入二次确认` / `L2 高危红线强拦截`），严防误删库或误操作生产环境。

## 分阶段路线图

- [x] **Phase 0（已落地）**：Rust Workspace 工程底座、零知识加密保险库（`oxihelm-vault`）、AI 三级风控解析引擎（`oxihelm-ai`）、Tauri 2 安全桥接与 React + TypeScript 7 大模块工作台壳子。
- [x] **Phase 1.1（已落地）**：真实 SQLite / MySQL / Redis 开发工作台（连通测试、对象树浏览、SQL 执行、CSV/JSON 导出、Redis SCAN 扫描与命令执行）、真实 HTTP API 与 cURL 双向引擎、AES-256-GCM 加密请求集合，以及 Rust 服务端强制风控校验闭环。
- [x] **Phase 1.2（已落地）**：基于纯 Rust `russh` / `russh-sftp` 的多标签 `xterm.js` 实时终端、并排 SFTP 文件管理（浏览/在线编辑/上传/下载/删除风控）、无代理主机监控指标采集，以及 BYOK AI 助手对话（DeepSeek / OpenAI / 通义千问 / Ollama 本地离线）与风控执行闭环。
- [ ] **Phase 2（Beta v0.5）**：MITM 本地 HTTPS 抓包调试与一键回放、Rust 高并发接口压测引擎、AI 自动生成测试用例、Docker 容器管理与高频离线工具箱（端口查杀、2FA 等）。
- [ ] **Phase 3（v1.0）**：本地多版本软件服务管理、内置 MCP Server、CLI 模式、端到端加密自建同步（WebDAV / Git / S3）与三端自动打包发布。

详细架构与技术选型说明请阅读 [docs/DESIGN.md](docs/DESIGN.md)。

## 工程结构

```text
oxihelm/
├── Cargo.toml                 # Rust Workspace 根配置
├── package.json               # 前端与桌面端统一脚本入口
├── apps/
│   ├── desktop/               # React 19 + TypeScript + Tailwind CSS 桌面前端
│   └── src-tauri/             # Tauri 2 原生桌面薄壳
├── crates/
│   ├── oxihelm-types/         # 全局公共数据结构、风控分级与统一错误定义
│   ├── oxihelm-vault/         # Argon2id + AES-256-GCM 零知识加密保险库（SQLite）
│   ├── oxihelm-ai/            # SQL / Shell 静态风控引擎与 AI Agent 协议底座
│   ├── oxihelm-db/            # SQLite / MySQL / Redis 真实驱动引擎
│   ├── oxihelm-ops/           # russh 实时 SSH 终端 / SFTP / 无代理主机监控引擎
│   ├── oxihelm-test/          # HTTP API / cURL 双向引擎（后续叠加抓包与压测）
│   └── oxihelm-core/          # 应用编排中枢（聚合所有领域引擎）
└── docs/
    └── DESIGN.md              # 完整架构设计文档
```

## 本地开发环境快速启动

### 前置依赖
- **Rust**：1.85+（通过 `rustup` 安装，Windows 需 MSVC C++ Build Tools）
- **Node.js**：20+（推荐 `pnpm` 10+）

### 常用命令

```bash
# 1. 安装前端依赖
pnpm install

# 2. 运行 Rust 核心单元测试（验证加密保险库与 AI 风控引擎）
cargo test --workspace

# 3. 启动前端开发预览
pnpm dev

# 4. 启动完整的 Tauri 2 桌面客户端开发模式
pnpm tauri:dev

# 5. 构建本地生产安装包
pnpm tauri:build
```

## 安全声明

安全是 OxiHelm 的第一设计原则，详见 [SECURITY.md](SECURITY.md)。

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 协议完全开源。
