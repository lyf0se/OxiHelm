# 更新日志（Changelog）

本项目遵循 [语义化版本（Semantic Versioning）](https://semver.org/lang/zh-CN/) 规范。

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
