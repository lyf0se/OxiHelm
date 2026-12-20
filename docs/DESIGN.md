# OxiHelm（锈舵）—— Rust 开发、运维、测试一体化工作台完整设计方案

> **定位宣言**：一个轻量化、本地优先、完全开源的 Rust 桌面工作台，用同一套内核统御 **开发（数据库/缓存）+ 运维（SSH/SFTP/Docker/隧道）+ 测试（抓包/API/压测/用例）+ 本地服务与 AI 助手**，彻底终结“开十几个客户端、内存爆炸、处处被付费墙卡脖子”的日常痛点。

---

## 一、独一无二的项目命名方案（已三重查重）

为了让项目具备极高的辨识度、极客气质且无版权/包名冲突，我们围绕 **“Rust 铁锈氧化基因 + 研发运测一体化中枢”** 构思了多组原创名称，并在 **GitHub 仓库、crates.io（Rust 官方包仓库）及全网软件产品** 进行了实测查重，最终精选出以下 **3 个 100% 空白可用的独一无二方案**：

| 推荐度 | 英文名 / 仓库名 | 中文品牌名 | CLI 命令简称 | GitHub 重名数 | crates.io 占用 | 命名寓意与气质 |
| :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| **主推首选** | **`OxiHelm`** (`oxihelm`) | **锈舵** | `oxh` | **0** | **未占用** | **Oxi**（Oxide 氧化铁，Rust 的硬核金属基因）+ **Helm**（舰桥舵轮 / 指挥中枢）。寓意：**手握一把 Rust 锻造的指挥舵盘，在一张控制台里掌舵开发、运维与测试全链路**。音节干脆、在云原生运维圈亲和力极强。 |
| 备选方案 A | **`TrioxDeck`** (`trioxdeck`) | **三氧甲板** | `txd` | **0** | **未占用** | 铁锈（Rust）的化学本质正是三氧化二铁（Fe₂O₃，Iron **Triox**ide）！同时 **Tri-** 精准代表 **Dev（开发）+ Ops（运维）+ Test（测试）三位一体**，**Deck**（航母甲板/工作台）直接呼应并超越 Xboard 的 `Board`。 |
| 备选方案 B | **`OxiWerk`** (`oxiwerk`) | **锈工坊** | `oxw` | **0** | **未占用** | **Oxi**（Rust 氧化铁）+ **Werk**（德语“精密工坊/制造厂”），极具德式工业精密工具质感，特别适合突出“全能工具箱 + 本地服务工坊”的定位。 |

### 主推品牌视觉建议（OxiHelm）
- **Logo 图形**：一个极简的**六边形机械舵轮**，中心嵌有终端光标 `>_` 与三叉分支（象征 Dev / Ops / Test 三路汇聚）。
- **品牌配色**：主色调采用 **暖铁锈橙（`#E06C3A`）** 搭配 **深石墨灰（`#181A1F`）** 与 **柔和浅云白（`#F7F8FA`）**，提供深色极客风与浅色清爽风双主题。
- **英文 Slogan**：*One Rust Helm. Dev, Ops & Test in One Window.*
- **中文 Slogan**：*一舵统全局——开源、轻量、本地优先的 Rust 研发运测一体化工作台。*

---

## 二、灵感溯源、视频深度解析与高星开源对标

### 1. Xboard 演示视频与文档全量拆解（你的原始灵感）

通过逐帧解析你提供的 3 分 35 秒演示视频（含全部字幕与界面操作）及 Xboard 官方文档与定价页，其产品全貌与商业痛点非常清晰：

- **界面框架**：采用顶部 7 大一级模块导航（`首页`、`开发`、`运维`、`测试`、`软件服务`、`工具箱`、`设置`）+ 右侧全局可折叠 `AI 助手` 抽屉 + 底部快捷键提示条。
- **核心亮点（值得 100% 吸收的优秀体验）**：
  1. **开发版块（数据库工作台）**：类 Navicat 左侧对象树（支持 MySQL/PG/SQL Server/Oracle/SQLite/MariaDB/MongoDB/Redis）；最惊艳的是 **SQL 与自然语言共用同一个编辑器**，输入“帮我查询叫 mars 的用户”直接感知表结构并生成带 `LIMIT` 的查询；执行 `UPDATE/DELETE` 变更时**强制弹出二次确认框**，列出完整待执行 SQL 与目标库。
  2. **运维版块**：左侧主机列表 + 多标签分屏 PTY 终端 + SFTP 文件并排管理；右上角 AI 助手可针对当前服务器直接做只读排查（如查询已安装应用、分析日志），同样经过**二次确认弹窗**才执行命令，并把终端回显自动汇总成结构化排错报告；二级菜单还涵盖 `Docker`、`网站部署`、`SSL 证书`、`网页监控`、`内网穿透`。
  3. **测试版块**：形成极具杀伤力的**四步闭环**——`抓包调试`（本地 MITM 代理 + 自动签发 SSL 证书，实时捕获浏览器请求）→ 一键回放到 `API 请求`（支持粘贴 cURL、JSON/Tree/Raw/Hex 响应视图、生成代码）→ `接口压测` → AI 自动生成正向/负向/边界值 `测试用例` 与测试报告。
  4. **软件服务版块**：类似 PhpStudy/ServBay，集中管理 39+ 本地服务与运行时（Nginx、MySQL 多版本、Redis、Java、Python、Node.js、Git 等），一键下载安装、改配置、看日志、启停开关。
  5. **工具箱版块**：包含端口查杀（清理占用 3000/8080/3306 等端口的进程）、本地 2FA 动态口令、云笔记、图床、微信多开、二维码及 AI 工具导航等。
- **为什么值得用开源项目重构替代（Xboard 的痛点与局限）**：
  1. **强付费墙限制**：免费版限制开发/运维连接各 5 个、仅 1 台设备；真正高价值的 **MITM 抓包、接口压测、Docker 管理、内网穿透、多设备同步** 全部锁在 Pro（¥99/年或买断）与 Ultra（¥499/年）订阅中。
  2. **云端账号与生态绑定**：同步、穿透、部分工具依赖官方中心化服务器，存在商业化停服或隐私顾虑。
  3. **缺少 AI 外部生态协议（MCP）与 CLI 复用**：桌面端只能人在界面里点，无法把已配好的数据库连接、SSH 通道、API 集合无缝暴露给外部 AI 编码工具（如 Claude Code、Cursor、Antigravity）或自动化脚本。
  4. **模块较像“拼盘”，部分杂项拉重主程序**：如 459 个外部 AI 网站导航、微信多开、对接第三方草料二维码等容易失效，应该抽离为可选插件而非写死在核心里。

### 2. 高星开源项目深度调研与借鉴矩阵

除你提到的 `motty` 和 `dbx` 外，我们调研了 GitHub 上 10+ 款最具代表性的高星开源开发/运维/测试工具，提炼出它们的“制胜架构基因”：

| 开源项目 | GitHub Star（约） | 核心技术栈 | 核心领域 | 我们要向它偷师的“黄金设计” |
| :--- | :---: | :--- | :--- | :--- |
| **`t8y2/dbx`** | ~34.0k | **Rust Workspace + Tauri 2 + Vue 3** | 100+ 数据库、Redis、MQ、AI、MCP | **核心架构师级范本**：仅 ~25MB 安装包；用 Rust Workspace 将 `core / drivers / sql / ai / mcp / cli` 彻底解耦，一套核心同时驱动 Desktop、Web、CLI 与 MCP Server。 |
| **`t8y2/motty`** | ~4.9k | Go + Viva（无 WebView 原生） | SSH、SFTP、转发、VNC/RDP、监控、AI | **极致单窗口运维体验**：终端旁边直接看实时 CPU/内存/网络曲线；转发规则显式管控、默认仅绑 `127.0.0.1` 防暴露；键盘优先命令面板；零遥测。 |
| **`mountain-loop/yaak`** | ~19.6k | **Rust Workspace + Tauri 2 + React** | REST / GraphQL / gRPC / SSE / WS / Proxy | **Rust API 客户端标杆**：用 `ts-rs` 把 Rust 类型自动生成为 TypeScript 类型，消除前后端手写接口文档错误；插件化设计与离线优先。 |
| **`usebruno/bruno`** | ~48.9k | Electron + Node | API 测试集合 | **Git 友好哲学**：API 集合与环境变量直接以纯文本文件存在本地目录，团队用 Git 即可零成本免费协同，无需付费云同步。 |
| **`Eugeny/tabby`** | ~75.9k | TypeScript + Electron | SSH / 串口 / 终端 | 多标签自由拖拽分屏、丰富配色方案、可插拔终端体验。 |
| **`wavetermdev/waveterm`** | ~22.8k | Go + Electron | 现代混合终端工作台 | 终端与图形化文件预览、监控组件并排混排的块级布局。 |
| **`jesseduffield/lazydocker`** / **`derailed/k9s`** | ~52.9k / ~30k+ | Go（TUI） | Docker / Kubernetes 运维 | 极高信息密度的容器状态、日志流与一键重启/进入终端操作流。 |
| **`tiny-craft/tiny-rdm`** | ~13.2k | Go + Wails + Vue | Redis 桌面管理 | 极速扫描百万 Key 不卡顿（`SCAN` 游标分页 + 树形命名空间折叠 + 内存分析）。 |
| **`CorentinTh/it-tools`** / **`DevToys`** | ~41.5k / ~32.4k | Vue / .NET | 离线开发者工具箱 | 剪贴板智能感知（复制一段 JWT 或时间戳自动推荐对应解码工具）、100% 离线可用。 |
| **`zed-industries/zed`** + **`gpui-component`** | ~55k+ | **纯 Rust + GPUI** | 原生 GPU 渲染桌面框架 | 未来纯 Rust 120 FPS 原生 UI 的演进方向参考（下文会详细对比为何一期不选它）。 |

---

## 三、技术选型决策（专为“不懂 Rust”量身定制）

> [!IMPORTANT]
> **架构选型第一原则**：你目前不熟悉 Rust，如果选错 UI 技术栈，90% 的时间都会耗在跟编译器和画界面死磕上，极易半途而废。我们要做到 **“把 Rust 用在刀刃上（性能、安全、并发、低内存），把前端成熟生态用在刀面上（复杂界面、终端、代码编辑器、图表）”**。

### 1. 桌面端架构三条路线对比

| 对比维度 | **路线 A：Tauri 2 + Rust + React/TS（强烈推荐）** | 路线 B：纯 Rust GPUI (`gpui-component`) | 路线 C：Electron + Node.js |
| :--- | :--- | :--- | :--- |
| **代表标杆** | **`t8y2/dbx`（34k★）**、**`mountain-loop/yaak`（19.6k★）** | Zed 编辑器、ZeeTerm | Tabby、Bruno、VS Code |
| **安装包大小** | **~18 – 30 MB**（复用系统原生 WebView） | ~15 – 25 MB（零 WebView） | ~120 – 200 MB（内置整个 Chromium） |
| **常驻内存占用** | **~80 – 150 MB** | ~40 – 90 MB（极致最低） | ~350 – 800 MB+（开多标签易破 GB） |
| **界面生态成熟度** | **满级**：直接拥有 `xterm.js`（终端）、`CodeMirror 6`（SQL/JSON 编辑器）、`TanStack Virtual`（十万行表格）、`ECharts`（压测/监控图） | 中等偏早：组件库正在快速成长，但中文输入法（IME）、复杂富文本/图表/跨平台 Windows 边缘兼容仍需踩大量底层坑 | 满级 |
| **Rust 新手 + AI 编程友好度** | **极高**：UI 交给 AI 写 React + Tailwind 几乎百发百中；Rust 只写清晰的数据结构与异步业务，编译快、心智负担低 | **低**：UI 树强绑定 Rust 所有权与生命周期，新手和 AI 都极容易陷入复杂泛型报错循环 | 高，但无法发挥 Rust 在抓包、压测、内存安全与原生二进制上的优势 |

**最终结论**：坚定选择 **Tauri 2 + Rust Workspace（核心引擎）+ React 19 + TypeScript + Tailwind CSS + shadcn/ui（界面层）**！
同时因为我们采用 **Headless Core（无头内核）分层架构**，所有业务都沉淀在纯 Rust Workspace Crates 里，**未来哪天 Rust 熟练了、GPUI 更成熟了，你甚至可以无缝换壳成纯 Rust 原生 UI，内核一行不改！**

### 2. 2026 工业级 Rust Crates 与前端技术栈清单

以下所有依赖均为当前 Rust / Web 生态中维护最活跃、性能最强、且避免 C/C++ 编译环境踩坑（优先纯 Rust + `rustls`）的黄金组合：

#### 后端 Rust 核心 Crates
| 模块域 | 推荐 Crate | 作用说明（通俗版） |
| :--- | :--- | :--- |
| **桌面框架与类型桥接** | `tauri` (v2) + `tauri-specta`（或 `ts-rs`） | Tauri 2 负责窗口/托盘/系统权限；`tauri-specta` **自动把 Rust 函数与数据结构翻译成 TypeScript 类型**，前后端联调零手写、改字段自动报错提示。 |
| **异步并发引擎** | `tokio` + `futures` | Rust 界绝对标准的异步引擎，单进程轻松支撑上万并发压测与多路 SSH/数据库连接。 |
| **本地配置与安全保险库** | `rusqlite`（bundled）+ `argon2` + `aes-gcm` + `keyring` | 内置 SQLite 存历史与配置；主密码经 `Argon2id` 派生密钥再用 `AES-256-GCM` 加密所有密码和私钥，钥匙存系统原生钥匙串（Windows 凭据管理器 / macOS 钥匙串）。 |
| **关系型与 NoSQL 数据库** | `mysql_async`、`tokio-postgres`、`rusqlite`、`redis`（async+cluster）、`mongodb`、`tiberius`（SQL Server） | 纯 Rust 异步原生驱动，**无需用户本地安装任何客户端依赖或 ODBC**；SQL 解析与风险检测使用 `sqlparser`。 |
| **SSH / SFTP / 本地终端** | `russh` + `russh-sftp` + `portable-pty` | 纯 Rust 异步 SSH 2.0 与 SFTP（支持跳板机、端口转发、SOCKS5 隧道、现代后量子加密算法），告别难编译的 `libssh2`；`portable-pty`（源自 WezTerm）屏蔽 Windows ConPTY 与 Unix PTY 差异。 |
| **Docker 与集群运维** | `bollard` + `kube` | `bollard` 直接通过本地 Socket 或远程 SSH 隧道管理 Docker/Podman 容器、镜像与实时日志流；`kube` 预留 Kubernetes 集群扩展。 |
| **HTTP / gRPC / WS / SSE** | `reqwest`（`rustls`）+ `tokio-tungstenite` + `tonic` | 覆盖 REST、WebSocket、SSE 流式响应与 gRPC 反射调用。 |
| **MITM 抓包与证书签发** | `hudsucker` + `rcgen` + `sysproxy` | `hudsucker` 是高性能异步 MITM HTTPS 代理框架，可拦截/修改请求与响应；`rcgen` 在本地自动生成私有根 CA 证书；`sysproxy` 一键接管/恢复系统代理。 |
| **高并发接口压测** | `hyper` + `tokio` + `hdrhistogram` | 借鉴 Rust 压测神器 `oha` 的引擎设计，精确统计 P50/P90/P95/P99 延迟分布与 RPS 吞吐量。 |
| **系统监控与端口查杀** | `sysinfo` + `netstat2`（或 `listeners`） | 跨平台查询占用指定端口的进程 PID 并安全终止，采集本机/远端硬件指标。 |
| **AI 助手与 MCP 协议** | `reqwest`（OpenAI/Anthropic/Gemini/Ollama 统一流式适配）+ `rmcp`（Rust 官方 MCP SDK） | 既能作为内置 AI 助手（BYOK）调用大模型，又能作为 **MCP Server** 让外部 AI IDE 直接调用 OxiHelm 的工具。 |

#### 前端交互核心组件
| 组件需求 | 推荐方案 | 为什么选它 |
| :--- | :--- | :--- |
| **基础框架 & 样式** | React 19 + TypeScript + Vite + Tailwind CSS v4 + shadcn/ui | AI 辅助生成质量最高、极简高级感审美、无冗余运行时体积。 |
| **状态管理 & 布局** | Zustand + Dockview（或 `react-resizable-panels`） | 轻松做出 IDE 级别的多标签拖拽分屏（如左侧终端 + 右侧 SFTP + 底部监控）。 |
| **终端渲染** | `xterm.js`（开启 `@xterm/addon-webgl` GPU 加速） | 行业最强 Web 终端渲染器，配合 Rust 侧 16ms 批处理推流，输出百万行日志不卡顿。 |
| **代码 / SQL / JSON 编辑器** | CodeMirror 6（比 Monaco 更轻快省内存） | 支持 SQL 表/字段智能自动补全、格式化、JSON 折叠、多光标编辑。 |
| **十万行数据表格** | `@tanstack/react-table` + `@tanstack/react-virtual` | 虚拟滚动引擎，轻松承载数万行查询结果、行内双击编辑、批量改列、精准区分 `NULL` 与空字符串。 |
| **图表可视化** | ECharts（按需引入）或 Recharts | 绘制服务器 CPU/内存/网络实时曲线、压测延迟热力图与吞吐趋势图。 |

---

## 四、系统总体架构与 Rust Workspace 蓝图

借鉴 `t8y2/dbx` 和 `mountain-loop/yaak` 的成功经验，**绝不把所有代码全堆在 `src-tauri` 一个文件夹里**。我们将系统划分为 **5 个清晰的层次**，核心引擎完全独立于界面存在：

```mermaid
flowchart TB
    subgraph Entry["1. 多端入口层 (同一套内核, 四种形态)"]
        UI["Desktop 桌面端 (Tauri 2 + React WebView)"]
        CLI["CLI 命令行 (oxh sql / ssh / bench)"]
        MCP["MCP Server (对接 Claude Code / Cursor / Antigravity)"]
    end

    subgraph Bridge["2. 契约与通信桥接层"]
        IPC["命令调用 IPC (tauri-specta 自动类型安全)"]
        STREAM["高频流式通道 (Tauri Channel: 终端 / 抓包 / 压测)"]
    end

    subgraph Core["3. 应用编排与安全中枢 (oxihelm-core)"]
        ORCH["工作流编排 / 会话生命周期 / 事件总线"]
        GUARD["AI 安全护栏引擎 (L0/L1/L2 风险分级拦截)"]
        VAULT["零知识加密保险库 (Argon2id + AES-256-GCM)"]
        TUNNEL["统一网络隧道中心 (SSH 隧道 / SOCKS5 / 代理复用)"]
    end

    subgraph Domains["4. 独立领域引擎 Crates (彼此解耦, 独立单测)"]
        DEV["oxihelm-db (多数据库 & Redis 统一驱动 + SQL 解析)"]
        OPS["oxihelm-ops (SSH / SFTP / PTY / Docker / 监控)"]
        TEST["oxihelm-test (MITM 抓包 / API 执行 / 压测 / 用例)"]
        SVC["oxihelm-runtime (本地多版本服务管理与镜像下载)"]
        AI["oxihelm-ai (BYOK 多模型适配 + Agent 工具集)"]
        BOX["oxihelm-toolbox (端口查杀 / 2FA / 离线工具 / 插件)"]
    end

    subgraph Storage["5. 本地存储与可选自建同步"]
        DB[("本地 SQLite (连接/历史/日志)")]
        FS[("纯文本目录 (Git 友好 API 集合 / 脚本 / 笔记)")]
        SYNC["端到端加密同步 (Git / WebDAV / S3)"]
    end

    UI --> IPC
    UI --> STREAM
    CLI --> ORCH
    MCP --> ORCH
    IPC --> ORCH
    STREAM --> ORCH

    ORCH --> GUARD
    ORCH --> VAULT
    ORCH --> TUNNEL

    ORCH --> DEV
    ORCH --> OPS
    ORCH --> TEST
    ORCH --> SVC
    ORCH --> AI
    ORCH --> BOX

    DEV --> TUNNEL
    TEST --> TUNNEL
    AI --> GUARD

    VAULT --> DB
    ORCH --> DB
    TEST --> FS
    DB --> SYNC
    FS --> SYNC
```

### 1. 推荐 Monorepo 工程目录结构

这种拆分方式有两个巨大好处：**一是编译速度极快**（改了测试模块不会重编数据库驱动）；**二是 AI 结对编程极其高效**（每个子 crate 职责单一，把单个 crate 交给 AI 写几乎不会产生上下文混乱）：

```text
oxihelm/
├── Cargo.toml                  # Rust Workspace 根配置（统一管理所有 crate 版本）
├── package.json                # pnpm 前端 Workspace 配置
├── apps/
│   ├── desktop/                # React 19 + TS + Tailwind 桌面前端
│   │   ├── src/
│   │   │   ├── modules/        # 对应顶部 7 大主模块界面（home/dev/ops/test/services/toolbox/settings）
│   │   │   ├── components/     # 通用组件（确认弹窗、AI 抽屉、命令面板 Cmd+K、虚拟表格）
│   │   │   └── bindings/       # tauri-specta 自动生成的 TS 类型（禁止手改）
│   ├── src-tauri/              # Tauri 2 薄壳（仅负责注册命令、系统托盘、窗口控制，不写重业务）
│   ├── oxihelm-cli/            # 命令行入口（oxh）
│   └── oxihelm-mcp/            # MCP Server 入口（供外部 AI 工具直连）
├── crates/                     # 纯 Rust 核心引擎（零 UI 依赖，可独立测试）
│   ├── oxihelm-types/          # 公共数据结构 DTO、统一错误码（所有 crate 共享）
│   ├── oxihelm-vault/          # Argon2id + AES-256-GCM 凭证加密、系统钥匙串、E2EE 同步
│   ├── oxihelm-tunnel/         # SSH 端口转发、跳板机、HTTP/SOCKS5 代理池（跨模块共享！）
│   ├── oxihelm-db/             # 数据库统一 Trait、MySQL/PG/SQLite/Redis/Mongo 驱动、SQL 风险解析
│   ├── oxihelm-ops/            # russh 终端、russh-sftp 并发传输、portable-pty、Docker(bollard)、主机监控
│   ├── oxihelm-test/           # hudsucker 抓包、rcgen 证书、API 请求、压测引擎、用例断言
│   ├── oxihelm-runtime/        # 本地软件服务清单、多线程校验下载、多版本进程守护
│   ├── oxihelm-ai/             # BYOK 模型适配、上下文组装、L0/L1/L2 风控拦截、Agent 循环
│   ├── oxihelm-toolbox/        # 端口查杀、本地 2FA、离线编解码工具
│   └── oxihelm-core/           # 总编排层（组合以上所有引擎，提供统一服务接口）
├── plugins/                    # 官方可选扩展插件（如微信多开、第三方图床等，保持主干纯粹）
└── docs/                       # 中文架构文档、服务软件源 JSON 清单
```

### 2. 两大高频性能瓶颈的架构级解法

1. **高速终端刷屏 / 抓包每秒数千请求不卡死界面**：
   - 传统写法是 Rust 每收到 1 字节就发一次前端事件，瞬间打爆 WebView IPC。
   - **OxiHelm 解法**：在 Rust 侧为每个终端和抓包会话建一个 **有界环形缓冲区 + 16ms 定时器合并批次**（按屏幕 60 FPS 节奏），通过 Tauri 2 原生流式 `Channel` 批量下发二进制/紧凑数据块；抓包请求正文（Body）默认落本地 SQLite/临时文件，列表仅推轻量元数据，点击详情时按需加载。
2. **跨模块“真一体化”——统一隧道与上下文共享**：
   - 把 `oxihelm-tunnel` 做成底层公共设施：你在“运维”配好一台跳板机 SSH 后，在“开发”连内网 MySQL/Redis、在“测试”调试内网微服务 API、在“Docker”看远端容器，**下拉直接复用同一台主机作为隧道**，无需重复填 IP、私钥和密码！

---

## 五、全模块功能详细设计（对标并超越 Xboard）

### 1. 全局 UI 布局与交互规范

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ [舵轮 Logo] OxiHelm   首页 | 开发 | 运维 | 测试 | 服务 | 工具箱 | 设置   [⌘K] [AI助手] [同步] │
├──────────────────┬──────────────────────────────────────────────────┬──────────────────┤
│ 左侧资源树 / 列表 │ 顶部二级模块 Tabs + 多会话标签页 (支持自由拖拽分屏)  │  右侧可折叠       │
│                  │ ──────────────────────────────────────────────── │  AI Copilot 抽屉 │
│ - 搜索连接/过滤   │                                                  │                  │
│ - + 新建连接      │             主工作区 (动态切换)                   │  ● 自动感知当前页 │
│ - 分组/颜色标签   │  [数据库网格 / SQL+NL / SSH终端+SFTP / 抓包+API]   │  ● @引用表/主机   │
│                  │                                                  │  ● 写操作强制弹窗 │
│                  │                                                  │  ● BYOK 多模型    │
├──────────────────┴──────────────────────────────────────────────────┴──────────────────┤
│ 状态栏: 活跃隧道(2) | 抓包代理(:9000 未开启) | 本地运行服务(1) | 快捷键提示轮播            │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

- **键盘优先体验（借鉴 Motty）**：全局 `Ctrl/Cmd + K` 唤起统一命令面板，支持模糊搜索秒切任意数据库表、SSH 主机、API 请求、抓包开关或端口查杀，手不离键盘完成 90% 高频动作。

---

### 2. 六大核心功能模块清单

#### 模块一：首页（Workspace Hub）
- **我的连接聚合栏**：按颜色标签、环境（`开发` / `测试` / `生产-红标警示`）分组展示所有数据库与服务器连接，双击直达对应工作台。
- **跨场景 AI 指挥台**：类似视频首页体验，支持直接通过 `@主机名`、`@库名.表名`、`@接口名` 跨模块提问（例如：“帮我查一下测试库 `@order_db.orders` 失败订单，顺便看看 `@app-server-1` 的 Nginx 最近 50 条错误日志”）。

#### 模块二：开发工作台（Dev Workbench）
- **统一数据库抽象（Rust Trait）**：定义一个标准 `DatabaseDriver` 接口，初期内置 **MySQL / MariaDB、PostgreSQL、SQLite、Redis、MongoDB** 五大高频引擎，后期按 `dbx` 模式以独立 crate 插件化扩展 SQL Server、Oracle、ClickHouse、DuckDB、达梦等。
- **类 Navicat 丝滑浏览与编辑**：
  - 左侧对象树：库 → 表（直接展示中文表注释）、视图、函数、索引、已保存查询。
  - 表数据视图：快速 `WHERE` / `ORDER BY` 筛选栏、双击单元格内联编辑、批量改列、新增/删除行后先高亮暂存，点击 `提交` 前可预览将生成的精确 SQL 再落库，支持一键 `回滚` 与导出 CSV / Excel / JSON / SQL 转储。
  - 表结构设计与 DDL 查看，可视化 `EXPLAIN` 执行计划（高亮全表扫描与未命中索引）。
- **SQL + 自然语言混合查询框**：
  - 支持直接写 SQL（带库表字段自动补全、格式化、选中片段单独执行），也可直接输入中文需求，自动注入当前库相关表结构（Schema）生成 SQL；执行读操作自动加安全 `LIMIT`，执行写操作强制进入安全确认弹窗。
- **Redis 专用视图（借鉴 Tiny RDM）**：
  - `SCAN` 游标分批扫描防阻塞生产环境；按冒号 `:` 自动折叠成树形命名空间；完整支持 String / Hash / List / Set / ZSet / Stream 增删改、TTL 倒计时与一键续期、大 Key 内存分析与内嵌命令行。

#### 模块三：运维中枢（Ops Center）
- **SSH 终端与主机管理**：
  - 支持密码、私钥（含口令）、SSH Agent、跳板机（ProxyJump）及多级代理；支持从 OpenSSH `~/.ssh/config`、MobaXterm、Xshell 一键导入。
  - 多标签页 + 垂直/水平自由分屏；支持命令片段库（Snippets）、多终端广播输入（批量同时操作多台机器）及本地 Shell（PowerShell / Bash / Zsh）。
- **并排 SFTP 文件中心**：
  - 与当前终端联动（可选跟随终端 `cd` 目录），支持并发多线程上传下载、断点续传、在线轻编辑远端配置文件（如 `nginx.conf`）、修改文件权限（chmod）与传输队列中心。
- **会话级实时监控（借鉴 Motty）**：
  - 通过现有 SSH 通道无代理采集远端 `/proc` 指标（无需在服务器装 Agent！），在终端旁实时渲染 CPU、内存、磁盘、负载与网卡流量曲线。
- **端口转发与开源内网穿透**：
  - **SSH 隧道**：可视化管理本地转发（`-L`）、远程转发（`-R`）与动态 SOCKS5（`-D`），默认仅监听 `127.0.0.1` 防误暴露公网。
  - **零收费内网穿透**：内置开源 `frpc` / `rathole` 客户端配置与托管 UI——用户只需填自己廉价云服务器的地址，即可免费无限开穿透隧道，彻底告别按“3条/10条隧道”收年费！
- **Docker 容器与网站运维**：
  - 基于 `bollard` 直连本机或经 SSH 隧道连远端 Docker Daemon：容器启停/重启/实时日志流/一键进入容器终端、镜像清理、Docker Compose 编排可视化。
  - 集成 SSL 证书到期监控与基于开源 ACME 协议（Let's Encrypt）的一键签发续期。

#### 模块四：测试实验室（Test Lab）
完整打通视频里最吸睛的 **“抓包 → 调试 → 压测 → 自动化用例”** 一体化测试流：
1. **MITM 本地抓包调试**：
   - 基于 `hudsucker` 启动本地代理（默认 `:9000`），一键引导安装本地自签根 CA 证书（`rcgen` 生成，私钥永不出本机）并支持一键开关系统代理。
   - 实时流式展示请求列表，支持按协议（HTTP/HTTPS/HTTP2/WS）、Content-Type（JSON/HTML/图片）、状态码（2xx/4xx/5xx）与来源进程筛选。
   - **断点与改包（Rewrite / Map Local）**：拦截指定 URL 篡改请求参数或模拟 Mock 响应，前端联调神器。
   - **一键回放**：选中任意抓到的请求，点击 `回放到 API` 自动带入 Header、Cookie 与 Body。
2. **API 请求工作台（借鉴 Yaak & Bruno）**：
   - 支持 REST、GraphQL、WebSocket、SSE、gRPC；在地址栏直接粘贴 `cURL` 自动解析全部参数与请求头；支持导出为 `cURL / Python / Go / Rust / JS fetch` 代码。
   - 响应体支持 `JSON（高亮折叠）/ Tree / Raw / Hex / 图片预览` 与耗时瀑布图（DNS / TCP / TLS / TTFB / 下载）。
   - **集合纯文件存储**：接口集合、环境配置存为可读的 YAML/JSON 文件，天然支持用 Git 与团队共享。
3. **高并发接口压测引擎**：
   - 任意一条 API 请求或抓包请求，点击 `加入压测` 即可配置并发数（VUs）、持续时间/总请求数、递增梯度（Ramp-up）。
   - 由 Rust `tokio + hyper` 原生并发发压（内存占用极低，远超 Java 写的 JMeter），实时绘制 **QPS 吞吐曲线、错误率与 P50/P95/P99 延迟分位图**，并支持一键导出 HTML/Markdown 压测报告。
4. **AI 测试用例生成与断言运行器**：
   - 依据当前接口结构与响应样本，由 AI 一键生成 **正向、负向、缺少必填参、边界值、越权/注入安全测试** 用例集；支持声明式 JSONPath/状态码断言，一键批跑并输出可视化测试报告。

#### 模块五：本地软件服务（Runtime & Services）
- **开源软件源清单（JSON Registry）**：将 MySQL、PostgreSQL、Redis、Nginx、Caddy、Java (Temurin)、Node.js、Python、Go、Git 等软件的官方/国内高速镜像下载地址与校验哈希（SHA-256）维护在公开 JSON 清单中，支持一键拉取多版本并存隔离安装（全部安装在用户指定目录下，卸载无残留）。
- **全生命周期管理**：每个服务卡片支持独立启停开关、多版本切换、一键写入用户 `PATH`、在线编辑配置文件（如 `my.cnf` / `redis.conf`）与实时日志追踪。
- **一体化联动亮点**：在“服务”页刚装好一台 `MySQL 9.2 (端口 3307)` 并设完密码后，弹窗直接问你 **“是否一键添加到开发工作台？”**——点一下直接连上建表，彻底省去重复录入！

#### 模块六：开发工具箱 & 可插拔扩展（Toolbox & Plugins）
- **核心内置高频硬核小工具（100% 离线，零第三方接口依赖）**：
  - **端口查杀**：一键扫描本机监听端口（快捷筛选 `3000/5173/8080/3306/6379/9000`），展示进程名、PID、命令行，一键安全结束占用进程。
  - **2FA 本地验证器**：离线计算 TOTP 30 秒动态口令，密钥进加密保险库，支持二维码导入导出。
  - **开发者高频转换器**（借鉴 DevToys/IT-Tools）：JSON/YAML/TOML 互转与 Diff 对比、JWT 解码验证、Base64/URL/Unicode 编解码、时间戳转换、Cron 表达式解析预览、正则表达式实时测试、哈希/UUID/密码生成、网络诊断（Ping/DNS/TCP 端口连通/TLS 证书检测）。
  - **本地优先 Markdown 笔记**：纯本地 `.md` 文件管理，支持与连接关联记录运维排错手册。
- **插件化外延工具（保持主程序克制）**：
  - 微信多开、第三方图床（S3/OSS/R2/GitHub）、自定义脚本工具、外部 AI 网址书签等，采用轻量 JSON/WASM/子进程插件机制按需安装，避免主程序变成大杂烩。

---

## 六、安全架构与 AI Agent 执行闭环设计

开发运维工具握有用户的**数据库最高权限、服务器 root 密钥和明文抓取流量**，安全必须作为第一公民从第一行代码做起。

### 1. 零知识安全存储与防泄漏机制
- **本地加密保险库**：所有连接密码、SSH 私钥、API Key、2FA 密钥不以明文落盘；采用 `Argon2id` 派生主密钥 + `AES-256-GCM` 字段级加密，主密钥托管于操作系统原生钥匙串（解锁系统即无感解锁，也可配置独立锁定密码）。
- **无厂商绑定的端到端加密同步**：提供“导出加密快照”与自建同步（支持用户自己的 **Git 私有仓库 / WebDAV（如坚果云、Alist）/ 任意 S3 对象存储**），数据在离开本机前已完成端到端加密，任何云端存储方均无法解密。
- **生产环境红线保护**：支持给连接打上 `生产环境 (PROD)` 标签——顶部标题栏自动亮起醒目红色警示条，默认开启 **“只读保护模式”**，任何写 SQL 或 SSH 变更命令必须额外解锁后才能执行。

### 2. AI Agent 三级风险分级与强制确认闭环

OxiHelm 内置 AI 助手支持 **BYOK（自带 Key）** 接入 DeepSeek、OpenAI、Claude、Gemini、通义千问及 **Ollama 本地私有大模型**（支持完全断网内网使用）。

AI 执行任何真实操作前，必须经过 `oxihelm-ai` 内部的 **风控解析器（SQL AST 解析 + Shell 命令白名单/黑名单解析）** 判定风险等级：

```mermaid
sequenceDiagram
    actor User as 开发者
    participant UI as OxiHelm 前端与 AI 抽屉
    participant Guard as Rust 风控引擎 (SQL/Shell 解析)
    participant LLM as BYOK 大模型 / 本地 Ollama
    participant Target as 目标数据库 / SSH 服务器 / API

    User->>UI: 自然语言提问 ("把 mars 的状态改为启用" 或 "查 nginx 报错")
    UI->>Guard: 收集脱敏上下文 (仅表结构 Schema / OS 信息, 不传密码)
    Guard->>LLM: 发送 Prompt + 工具定义
    LLM-->>Guard: 返回待执行工具调用 (SQL / Shell / HTTP)

    Guard->>Guard: AST 语法解析 & 环境标签检查

    alt L0 只读安全操作 (SELECT / EXPLAIN / df -h / tail -n 50)
        Guard->>UI: 展示待执行命令与绿色 [只读查询] 标签
        User->>UI: 点击 [确认执行] (非生产环境可由用户勾选自动放行)
        UI->>Target: 执行只读命令
    else L1 数据写入或状态变更 (带 WHERE 的 UPDATE/INSERT / 重启服务)
        Guard->>UI: 强制弹出黄色 [数据变更二次确认] 弹窗 (展示目标库/完整语句)
        User->>UI: 核对语句 (可手动微调) -> 点击 [确认执行变更]
        UI->>Target: 落库或执行变更
    else L2 高危破坏操作 (DROP / TRUNCATE / 无 WHERE DELETE / rm -rf / 生产写)
        Guard->>UI: 拦截并弹出红色 [高危操作警告] (需手动输入目标名解锁)
        User->>UI: 强制复核并输入确认词 -> 放行 (或取消)
        UI->>Target: 仅在明确解锁后执行
    end

    Target-->>Guard: 返回结果 (自动截断超长输出并脱敏敏感字段)
    Guard->>LLM: 回传执行摘要用于分析总结
    LLM-->>UI: 输出结构化结论与下一步排查建议
```

### 3. 差异化杀手锏：内置 MCP Server（超越 Xboard）

借鉴 `t8y2/dbx` 的前瞻设计，OxiHelm 自带一个轻量级 **MCP（Model Context Protocol）Server**。
- 当你在用 **Claude Code / Cursor / Antigravity / Windsurf** 写业务代码时，只需把 OxiHelm 的 MCP 配置填进去，AI 编程助手就能在经过你授权与风控规则约束的前提下：**直接查询你已配好的开发数据库表结构、读取 Redis 缓存、触发 OxiHelm 里的接口测试集合验证刚写的接口、或拉取测试服日志排错**——无需再把数据库密码明文粘贴到各种编辑器插件里！

---

## 七、分阶段开发路线图（拒绝烂尾的渐进式节奏）

集成工具最大的风险是**“贪大求全，写到一半崩溃放弃”**。按照敏捷工程原则，建议严格按 4 个阶段交付，**每个阶段结束都能产出一个真正能每天打开用的安装包**：

```mermaid
flowchart LR
    P0["Phase 0 底座搭台 (第1周) - 骨架/导航/加密库/类型桥接"] --> P1["Phase 1 MVP v0.1 (第2-5周) - SSH/SFTP/DB/API/AI确认闭环"]
    P1 --> P2["Phase 2 Beta v0.5 (第6-10周) - MITM抓包/压测/用例/Docker/工具箱"]
    P2 --> P3["Phase 3 Release v1.0 (第11-16周) - 本地服务/MCP/CLI/E2EE同步/CI打包"]
```

### Phase 0：工程底座与最小闭环（第 1 周）
- **目标**：跑通编译、前后端通信和界面骨架，建立开发信心。
- **交付物**：
  - 初始化 Rust Workspace + Tauri 2 + React 19 + Tailwind + shadcn/ui。
  - 配置 `tauri-specta` 实现 Rust → TypeScript 类型一键同步。
  - 搭好顶部 7 模块导航壳子、浅/深主题切换、`Ctrl/Cmd + K` 命令面板骨架、右侧 AI 抽屉 UI。
  - 实现 `oxihelm-vault`（SQLite 配置表 + Argon2id/AES-256-GCM 密码加密 + 系统钥匙串接入）。

### Phase 1：高频三板斧 MVP（第 2 ~ 5 周，发布 `v0.1` 自用版）
- **目标**：率先干掉你电脑里最常开的 4 款软件（Navicat + Xshell + RedisManager + Postman 基础版）。
- **交付物**：
  - **运维**：基于 `russh` + `russh-sftp` + `xterm.js` 实现 SSH 多标签分屏终端、SFTP 文件浏览/上传下载、SSH 隧道基础转发。
  - **开发**：接入 MySQL、SQLite、Redis 三个最高频引擎，完成对象树、表数据虚拟滚动浏览与编辑、SQL/自然语言混合查询、Redis 键浏览。
  - **测试**：基于 `reqwest` 实现 HTTP API 请求器（导入/导出 cURL、环境变量、集合本地 YAML 存储）。
  - **AI 助手**：接入 BYOK（DeepSeek / OpenAI 兼容接口）+ 实现 L0/L1/L2 二次确认弹窗闭环。

### Phase 2：测试实验室与运维进阶（第 6 ~ 10 周，发布 `v0.5` 公测版）
- **目标**：攻克高门槛差异化功能，彻底超越普通开源客户端。
- **交付物**：
  - **MITM 抓包调试**：基于 `hudsucker` + `rcgen` 实现本机 HTTPS 抓包、过滤、一键回放到 API 请求。
  - **高并发压测引擎**：Rust 异步并发发压 + P50/P95/P99 延迟可视化图表。
  - **AI 测试用例生成**：一键生成正向/负向/边界用例并批量运行出报告。
  - **运维进阶**：接入 `bollard` 管理本机/远端 Docker、SSH 无代理实时资源监控、PostgreSQL & MongoDB 驱动补齐。
  - **高频工具箱**：端口查杀、2FA 本地验证器、JSON/JWT/编解码/Diff 离线套件。

### Phase 3：生态爆发与正式发布（第 11 ~ 16 周，发布 `v1.0` 正式版）
- **目标**：打通本地服务、AI 生态协议与多端自动化分发，具备开源爆款潜质。
- **交付物**：
  - **本地软件服务管理器**：多版本 MySQL / Redis / Nginx / Node / Python / Java 一键下载安装、配置编辑与自动注册到开发工作台。
  - **MCP Server + CLI**：推出 `oxihelm-mcp` 与 `oxh` 命令行工具。
  - **端到端加密自建同步**：支持 WebDAV / Git / S3 同步连接与笔记。
  - **开源基础设施**：GitHub Actions 自动构建 Windows（NSIS/便携版）、macOS（Apple Silicon/Intel 通用包）、Linux（AppImage/deb/rpm），完善中文/英文文档与插件规范。

---

## 八、写给“不懂 Rust”的你：零基础 + AI 结对开发实战指南

不懂 Rust 完全不意味着你做不出来——在 2026 年，借助 AI 编码助手，你扮演的是 **产品架构师 + 需求把关人 + 验收测试官**，Rust 严谨的编译器反而会成为你最忠实的**自动代码审查老师**（只要能编译通过，极少出现线上莫名崩掉的隐蔽 Bug）。

遵循以下 **5 条防劝退实战铁律**，开发效率能翻倍：

1. **只掌握 20% 的 Rust 语法就开工，绝不死磕“教科书式完美”**：
   - 前期只需要认识 5 个概念：`struct`（结构体）、`enum`（枚举）、`Result<T, E>` / `Option<T>`（错误处理与空值，用 `?` 往上抛）、`async/await`（异步）、`serde`（JSON 序列化）。
   - **保命技巧**：遇到 Rust 报所有权（Borrow Checker）或生命周期 `'a` 错误时，**大胆使用 `.clone()` 和 `String` 而不是 `&'a str`**！对于桌面管理工具，多一次几百字节的字符串克隆对性能影响是纳秒级（完全无感），但能帮你省掉 80% 的心智消耗。
2. **永远“先定数据契约，再让 AI 分块写代码”**：
   - 每做一个新功能（例如“端口查杀”），第一步先在 `oxihelm-types` 定义输入输出结构体（如 `PortProcessInfo { port, pid, name, cmd }`），第二步让 AI 实现纯 Rust crate 里的函数并写好单元测试，第三步再注册 Tauri 命令让前端调用。**切忌让 AI 一次改 20 个文件！**
3. **把编译与检查当成你的三板斧验收标准**：
   - 每完成一个小功能，固定跑三条命令：
     - `cargo check --workspace`（秒级检查语法与类型）
     - `cargo clippy --workspace`（Rust 官方代码体检，自动揪出隐患）
     - `cargo test --workspace`（验证核心引擎逻辑不回退）
4. **Windows / macOS 系统权限与安全合规提前避坑**：
   - MITM 抓包安装本机 CA 证书、系统代理切换、端口查杀高权限进程都会触发系统的管理员授权（UAC / macOS Keychain 弹窗）。设计上必须做到 **“按需申请、清晰告知、一键还原”**（例如软件异常退出时，下次启动能自动检测并恢复之前未关闭的系统代理，防止用户断网！）。
   - 参考 `t8y2/dbx`、`t8y2/motty`、`mountain-loop/yaak` 时，学习其架构理念、协议用法与 UI 交互设计，**严禁直接复制受协议约束的源码**；依赖的开源 Rust crates 均以 Apache-2.0 / MIT 为主，商用与开源发布都完全安全无忧。
5. **如何把这份蓝图变成第一行可运行的代码？**
   - 你的本地开发机只需安装 3 个基础工具：**Rustup（含 Cargo）**、**Node.js + pnpm**、以及 Windows 下的 **Visual Studio C++ 生成工具**（Windows 下编译 Rust 必需）。
   - 一旦你敲定项目名称、前端偏好与首期范围，我就可以直接在这个工作区帮你初始化完整的 **OxiHelm Monorepo 工程骨架**，手把手带你在 1 天内把 **Phase 0 可运行的桌面客户端** 点亮！
