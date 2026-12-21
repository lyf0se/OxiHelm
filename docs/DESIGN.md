# OxiHelm 产品设计原则与规范

> **定位**：开源、轻量、本地优先的 Rust 开发 · 运维 · 测试一体化桌面工作台。

---

## 一、核心设计原则

### 1. 安全内建（Secure by Default）
- **零信任前端**：所有风控判断、命令解析、路径边界校验与加密操作均下沉至 Rust 内核层（`oxihelm-core`），界面层无法绕过。
- **最小权限与最小暴露面**：本地 MITM 抓包代理仅绑定 `127.0.0.1`；`oxihelm-mcp` 默认仅暴露 L0 只读能力；本地目录删除与 SSH 私钥读取均执行 `canonicalize` 越界防护。
- **诚实透明**：仅在用户明确点击「检查更新」时访问 GitHub Releases；软件服务安装按真实机制明确区分 `portable`（便携包直装）/ `package_manager`（全局包管理器）/ `manual`（官网或 Docker 指引），绝不伪造进度或静默写入系统目录。

### 2. 一套内核，多端一致（Headless Core）
- 桌面端（Tauri 2）、命令行（`oxh`）与 MCP Server（`oxihelm-mcp`）共享同一套业务与风控引擎，确保任意入口的数据格式、加密语义与安全规则 100% 一致。

### 3. 轻量与响应速度优先
- 基于 Tauri 2 复用系统原生 WebView，Windows 安装包仅约 5–8 MB。
- 所有耗时 I/O（网络流式下载、大目录卸载、原生文件/目录对话框、SSH/数据库异步查询）均运行于异步任务或独立线程，绝不阻塞 UI 主线程。
- 图标资源全部离线内置（42 款官方开源品牌图标），零外部 CDN 依赖。

### 4. 清晰克制的交互细节
- 采用 **OxiHelm Studio** 语义色令牌设计（`canvas` / `panel` / `surface` / `elevated` / `code` / `accent` / `accent-fg`），在浅色、暖白、深海与极夜多套主题下均保持充足对比度。
- 全局弹窗统一使用 `ModalBackdrop`，避免鼠标拖拽选字划出边框导致弹窗误关。
- 后台任务（如下载与解压）非阻塞运行，在卡片与表格行内提供实时字节进度、瞬时速率（`tabular-nums`）与一键取消。
- 全局操作反馈 Toast 固定在窗口正上方居中位置，避免遮挡主要操作区。

---

## 二、视觉与导航架构

```mermaid
flowchart LR
    Top["顶栏：6 大一级工作台 + 全局命令面板 (Ctrl+K) + 保险库锁"]
    Top --> Home["首页总览"]
    Top --> Dev["开发工作台\n(DB / Redis / SQL)"]
    Top --> Ops["运维中枢\n(SSH / SFTP / Docker / 网站 / SSL / 监控 / 穿透)"]
    Top --> Test["测试实验室\n(抓包 / API / 压测 / 用例)"]
    Top --> Svc["软件服务\n(39 款目录 / 4 标签管理 / 托管进程)"]
    Top --> Tool["离线工具箱\n(端口 / 2FA / 编码 / 网络 / 微信多开)"]
    Top --> Set["设置\n(主题 / 备份 / 轮换 / 审计 / MCP / 更新)"]
```

- **导航坞**：支持顶部/侧边布局切换，与明暗主题无缝融合。
- **快捷键**：`Ctrl+K` 快速打开全局搜索与连接跳转面板。
- **AI 助手抽屉**：全局按需呼出，支持对接 DeepSeek / OpenAI / 通义千问 / Ollama / 任意 OpenAI 兼容端点，执行建议命令前强制弹出 L0/L1/L2 风控复核。

---

## 三、版本演进路线

### 已发布 — `v0.1.0`
- 零知识加密保险库（`Argon2id + AES-256-GCM + AAD`）、主密码原子轮换、闲置自动锁定、`.oxhvault` E2EE 备份恢复与脱敏审计日志。
- 14 种连接类型、开发工作台、运维六大子模块、测试实验室四步闭环、39 款本地软件服务与 30 款 Windows 便携包流式直装、离线工具箱。
- 统一 CLI `oxh` 与默认只读 `oxihelm-mcp` Server。
- Windows / macOS / Linux 三端 GitHub Actions CI 与 Release 流水线。

### 规划中（后续版本）
- **macOS 与 Linux 官方签名安装包**：在对应 CI Runner 完成原生签名与公证发布。
- **更多数据库原生协议**：深化 MongoDB、SQL Server、Oracle 与 SSH 隧道会话的查询视图能力。
- **多端配置加密同步插件**：在保持零知识端到端加密前提下支持用户自建 WebDAV / S3 / Git 存储同步。
- **可扩展插件市场**：支持社区按安全沙箱规范贡献工具箱小工具与测试断言插件。

---

## 四、相关文档

- [产品总览（README.md）](../README.md)
- [系统架构与密码学规格（ARCHITECTURE.md）](ARCHITECTURE.md)
- [完整使用指南（USER_GUIDE.md）](USER_GUIDE.md)
- [CLI 与 MCP 开发手册（CLI_AND_MCP.md）](CLI_AND_MCP.md)
- [安全策略（SECURITY.md）](../SECURITY.md)
