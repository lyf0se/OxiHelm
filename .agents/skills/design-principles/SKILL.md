---
name: design-principles
description: OxiHelm 不可妥协的架构铁律、安全红线与视觉品味。在功能设计、依赖引入、跨端改造、UI 交互实现与代码评审前读取，避免违背 Headless Core、纯 Rust 工具链与零知识边界。
---

# OxiHelm 设计原则与不可妥协铁律

> 只记录编译器、Biome 与 Clippy 无法替你裁决的架构品味与工程红线。

## 1. Headless Core 与零信任前端
- **单一事实内核**：业务编排、数据库/SSH/Docker/抓包驱动、路径校验与风控引擎必须沉淀在 Rust Workspace 并经 `oxihelm-core` 统一暴露；桌面端（`apps/src-tauri`）、`oxh` CLI 与 `oxihelm-mcp` 仅作薄接入层，三端语义 100% 同源。
- **永不信任界面层**：`L0 / L1 / L2` 风控（`OxiHelmCore::enforce_risk_guard`）、`sqlparser` AST 危险 SQL 拦截、`PROD` 写操作升格 `L2` 及 `canonicalize` 路径越界防护严禁下放或仅在前端校验。
- **重 I/O 异步且可取消**：流式下载、解压卸载、原生文件弹窗（Win32 STA `IFileOpenDialog`）、SSH 会话与数据库查询必须异步执行且支持中途取消与临时文件清理，严禁阻塞 UI 主线程。
- **IPC 契约单一真相**：任何新增/重命名/删除 Tauri 命令必须同步维护 `apps/src-tauri/src/lib.rs` 与 `apps/desktop/src/lib/bridge/`，通过 `pnpm verify:guard` 机械锁定零漂移。

## 2. 纯 Rust 跨平台编译链（禁 OpenSSL / CMake）
- **TLS 与密码学后端锁定**：HTTP 与数据库驱动优先系统 `native-tls`（Windows 走 SChannel），SSH（`russh`）与 MITM（`rustls` / `rcgen`）显式锁定纯 Rust `ring` 后端。
- **零外部重编译依赖**：引入或升级 Cargo 依赖前，必须核查传递特性树；禁止引入默认触发 `openssl-sys`、`aws-lc-rs`、CMake 或 NASM 的 crate/feature，守护 Windows 开发者开箱直编体验。

## 3. 零知识加密与最小暴露面
- **保险库密码学基元不动摇**：坚持 `Argon2id + AES-256-GCM + 独立 96-bit Nonce + 记录级 AAD + zeroize` 内存擦除；主密码轮换与 `.oxhvault` 恢复走 SQLite 单事务且强校验 KDF 安全上限防 DoS。
- **最小网络与协议暴露**：MITM 代理固定仅绑定 `127.0.0.1`，绝不静默修改系统代理或向系统信任库安装根证书；仅在用户主动触发更新检查时访问外部 Releases。
- **MCP 与外发零泄漏**：`oxihelm-mcp` 默认只读，严禁暴露任何返回明文密码、SSH 私钥、AI API Key、TOTP 密钥/验证码或 `.oxhvault` 明文的工具与资源；审计日志与 BYOK AI 请求前置脱敏。
- **软件安装诚实透明**：严格区分 `portable` / `package_manager` / `manual`，绝不伪造安装进度或静默调用包管理器写入系统目录。

## 4. Graphite & Signal v2 视觉与交互品味
- **中性色与明度层次**：以 `canvas → panel → surface → elevated → code` 表面明度差建立层次，拒绝满屏 1px 嵌套边框；四套主题（`clean-light` / `warm-paper` / `charcoal-emerald` / `midnight-blue`）同步校准 WCAG AA 对比度。
- **信号强调色克制**：强调色仅用于主操作、左侧 3px 激活指示条与 `:focus-visible` 2px 键盘焦点环，不做大面积装饰性滥用。
- **动效与排版纪律**：显式声明过渡属性并复用 `--oxi-ease`，**绝对禁止 `transition-all` / `transition: all`**，完整响应 `prefers-reduced-motion`；收敛字阶消除魔法像素字号，所有数字计数/端口/速率统一 `tabular-nums`。
- **离线与交互防误触**：图标与字体 100% 本地离线零 CDN；全局弹窗统一基于 `ModalBackdrop` 防止拖选文本划出边框误关。

## 5. 反膨胀与架构洁癖
- **消灭补丁式债务**：禁止在业务源码遗留 `TODO` / `FIXME` / `HACK` / `WORKAROUND`，禁止使用 `as any`、`@ts-ignore`、`@ts-expect-error`、`biome-ignore` 逃避根因修复。
- **上帝文件只缩不增**：非测试源码单文件门禁为 600 行；基线内历史大文件严禁继续膨胀，新增逻辑一律按 Feature 拆分为独立模块、Hook 或领域子文件。
- **机制优先于说教**：凡是可机械判定的不变量，优先固化为 Rust/TS 类型约束、自动化测试或 `scripts/verify.mjs` 守卫，而非靠注释或人工口头约定兜底。

## 6. 变更前 10 秒反模式自检
- 这段逻辑放前端会不会让 CLI / MCP 失去同等能力或风控？若会 → 下沉 `oxihelm-core`。
- 这个新 crate 会不会在 Windows 上把 OpenSSL / CMake 带进来？未用 `cargo tree` 实测前不得合入。
- 这段改动是把现有大文件又撑大了，还是顺手把边界拆干净了？前者直接驳回。
