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
- 图标与字体全部本地离线优先（42 款内置开源品牌图标 + 系统字体栈），零外部 CDN 依赖。

---

## 二、设计系统：Graphite & Signal v2

### 1. 配色与中性色体系（`apps/desktop/src/index.css` & `lib/theme.ts`）
- **中性色先行**：
  - `clean-light`（默认浅色）：干净的中性冷灰画布（`#f3f4f6`）+ 纯白工作面（`#ffffff`）+ 柔和冷雾侧栏，彻底去除过蓝底色。
  - `warm-paper`（暖白护眼）：温润暖石中性色阶（`#f5f3ee` / `#fcfbf8`），适合长时间阅读。
  - `charcoal-emerald`（默认暗色）：建筑感石墨黑（`#0c0d10` / `#13151a` / `#181b22`），校准 400–600 灰阶满足 WCAG AA 对比度。
  - `midnight-blue`（极夜科技蓝）：深邃冷炭蓝（`#0a0e18` / `#101624`）。
- **语义令牌**：
  - 表面层级：`canvas` → `panel` → `surface` → `elevated` → `code`，层次优先由明度差承担而非满屏 1px 嵌套边框。
  - 前景与细线：`fg` / `fg-muted` / `fg-subtle` / `line` / `line-strong`。
  - 信号强调色：`accent` / `accent-hover` / `accent-soft` / `accent-border` / `accent-fg` / `accent-ring`，支持 12 种预设与自定义色值，仅用于主操作、左侧 3px 激活指示条与键盘焦点环。
  - 语义状态：`success` / `warning` / `danger` / `info` 及对应 `-soft` 背景。

### 2. 字阶与动效规范
- **字阶收敛**：消除 10px 超小字与魔法像素字号，收敛为标准字阶 `text-2xs`（11px）/ `text-xs`（12px）/ `text-ui-sm`（13px）/ `text-sm`（14px）/ `text-ui-base`（15px）与 `text-ui-title`（18px）。所有统计计数、端口与速率统一使用 `tabular-nums`。
- **克制动效**：统一缓动 `--oxi-ease: cubic-bezier(0.22, 1, 0.36, 1)`，过渡显式声明属性（禁止 `transition-all`），完整响应 `prefers-reduced-motion: reduce`。
- **全局键盘焦点环**：仅在 `:focus-visible` 时呈现 2px 强调色焦点环，确保键盘导航清晰可见且不干扰鼠标点击。

### 3. 基础组件库与模块架构
- **UI 基础组件库（`apps/desktop/src/components/ui/`）**：
  - `Button` / `IconButton`、`Input` / `SearchInput`、`SegmentedControl`、`Switch`、`Badge` / `Kbd`、`EmptyState`、`PanelHeader`、`ResizeHandle`、`ToastStack`。
- **应用外壳（`apps/desktop/src/app/` & `hooks/`）**：
  - `AppShell`、`NavRail`（220px 展开式分组工作空间侧边栏，支持一键折叠为 66px，内置搜索条、连接计数与保险库状态卡，锁定态自动禁用导航）、`TopNav`（48px 单行顶栏）、`CommandPalette`（三分组键盘优先 `Ctrl+K` 面板，支持 `↑↓`/`Enter`/`Esc`）、`useThemePrefs`、`useAutoLock`、`useToast`（支持四语义堆叠通知）。
- **弹窗防误关**：全局弹窗统一基于 `ModalBackdrop`，防止拖选文字划出边框误关弹窗。

---

## 三、视觉与导航架构

```mermaid
flowchart LR
    Shell["精工外壳：220px 可折叠分组侧栏 / 48px 无盒下划线顶栏 + Ctrl+K 三分组命令面板"]
    Shell --> Home["首页工作台\n(极简无框连接池 + 单一焦点居中沉浸式 AI 主画布)"]
    Shell --> Dev["开发工作台\n(DB / Redis / SQL / 表行内编辑)"]
    Shell --> Ops["运维中枢\n(SSH / SFTP / Docker / 网站 / SSL / 监控 / 穿透)"]
    Shell --> Test["测试实验室\n(API / MITM 抓包 / 并发压测 / 自动化用例)"]
    Shell --> Svc["软件服务\n(39 款目录 / 并发探测 / 托管进程)"]
    Shell --> Tool["离线工具箱\n(2×3 分类目录 / 端口 / 2FA / 编码 / 网络)"]
    Shell --> Set["设置\n(左侧 224px 纵向分组导航 / 外观 / 备份 / 审计 / MCP / 更新)"]
```

- **导航布局**：支持「侧边导航」与「顶部导航」一键切换，无缝适配全部明暗主题。
- **键盘优先**：`Ctrl+K` 随时唤起命令面板，支持在「工作台模块 / 已加密连接 / 快捷操作」三组间使用 `↑↓` 与 `Enter` 快速跳转或切换主题与布局。
- **AI 助手抽屉**：全局按需呼出，支持对接 DeepSeek / OpenAI / 通义千问 / Ollama / 任意 OpenAI 兼容端点，执行建议命令前强制弹出 L0/L1/L2 风控复核。

---

## 四、版本演进路线

### 已发布 — `v0.1.0` – `v0.2.0`
- 零知识加密保险库（`Argon2id + AES-256-GCM + AAD`）、主密码原子轮换、闲置自动锁定、`.oxhvault` E2EE 备份恢复与脱敏审计日志。
- **15 种连接类型与 8 种原生数据库驱动**（MySQL / MariaDB / PostgreSQL / SQLite / Redis / MongoDB / ClickHouse / SQL Server），专业级数据库工作台（CodeMirror 6 SQL 编辑器、SSH 跳板机与 SSL/TLS、可视化表结构设计器、CSV/JSON 导入向导、EXPLAIN 执行计划与会话监控、纯 SVG ER 关系图、跨库 Schema Diff、本地文件即拖即查）。
- 运维六大子模块、测试实验室四步闭环、39 款本地软件服务与 30 款 Windows 便携包流式直装、离线工具箱。
- 统一 CLI `oxh` 与默认只读 `oxihelm-mcp` Server；Graphite & Signal v2 设计系统与基础 UI 组件库。

### 规划中（后续版本）
- **macOS 与 Linux 官方签名安装包**：在对应 CI Runner 完成原生签名与公证发布。
- **更多数据库原生协议**：补齐 Oracle 等传统企业数据库原生查询视图能力。
- **多端配置加密同步插件**：在保持零知识端到端加密前提下支持用户自建 WebDAV / S3 / Git 存储同步。
- **可扩展插件市场**：支持社区按安全沙箱规范贡献工具箱小工具与测试断言插件。

---

## 五、相关文档

- [产品总览（README.md）](../README.md)
- [系统架构与密码学规格（ARCHITECTURE.md）](ARCHITECTURE.md)
- [完整使用指南（USER_GUIDE.md）](USER_GUIDE.md)
- [CLI 与 MCP 开发手册（CLI_AND_MCP.md）](CLI_AND_MCP.md)
- [安全策略（SECURITY.md）](../SECURITY.md)
