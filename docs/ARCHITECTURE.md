# OxiHelm 系统架构与技术规格

本文档说明 OxiHelm 的分层设计、Rust Workspace 模块职责、零知识加密密码学参数、三级风控引擎及后台流式安装架构。

---

## 一、总体分层架构

OxiHelm 采用 **Headless Core（无头内核）** 模式：所有业务逻辑、凭证加密、数据库/SSH 驱动、抓包压测、软件服务探测与风控校验全部沉淀在纯 Rust Workspace Crates 中，桌面端、CLI 与 MCP Server 仅作为薄接入层调用 `OxiHelmCore`。

```mermaid
flowchart TB
    subgraph Entry["接入层（多形态共享同一套内核）"]
        Desktop["Tauri 2 桌面客户端\napps/src-tauri + apps/desktop"]
        CLI["统一命令行工具 oxh\ncrates/oxihelm-cli"]
        MCP["内置本地 stdio MCP Server\ncrates/oxihelm-mcp"]
    end

    Core["核心编排中枢\ncrates/oxihelm-core"]

    subgraph Engines["领域引擎层"]
        Vault["oxihelm-vault\n零知识保险库 / 备份 / 审计"]
        AI["oxihelm-ai\n静态风控引擎 / BYOK 客户端"]
        DB["oxihelm-db\nSQLite / MySQL / PG / Redis"]
        Ops["oxihelm-ops\nSSH / SFTP / Docker / 监控 / 穿透"]
        Test["oxihelm-test\nHTTP / cURL / 压测 / MITM / 用例"]
        Toolbox["oxihelm-toolbox\n端口 / TOTP / 加密 / 网络 / 微信"]
        Runtime["oxihelm-runtime\n39 款软件目录 / 流式下载 / 进程守护"]
    end

    Types["公共契约层\ncrates/oxihelm-types"]

    Desktop --> Core
    CLI --> Core
    MCP --> Core
    Core --> Vault
    Core --> AI
    Core --> DB
    Core --> Ops
    Core --> Test
    Core --> Toolbox
    Core --> Runtime
    Vault --> Types
    AI --> Types
    DB --> Types
    Ops --> Types
    Test --> Types
    Toolbox --> Types
    Runtime --> Types
```

---

## 二、Workspace Crate 职责矩阵

| Crate / 目录 | 职责说明 | 关键依赖与技术选择 |
| :--- | :--- | :--- |
| `crates/oxihelm-types` | 公共数据模型、风控等级枚举、IPC 与 CLI 共享结构、统一 `OxiError` 契约 | `serde`、`chrono`、`uuid`、`thiserror` |
| `crates/oxihelm-vault` | 本地 SQLite 零知识加密保险库、主密码原子轮换、`.oxhvault` E2EE 备份/恢复、脱敏审计日志 | `rusqlite`（bundled）、`argon2`、`aes-gcm`、`zeroize` |
| `crates/oxihelm-ai` | SQL / Shell / Redis / HTTP / Docker / 服务 / 备份静态解析与 L0/L1/L2 风控引擎、BYOK OpenAI 兼容对话客户端 | `sqlparser`、`reqwest`（`native-tls`） |
| `crates/oxihelm-db` | SQLite / MySQL / MariaDB / PostgreSQL / Redis 异步驱动、对象树浏览、CSV/JSON 导出及 MongoDB/SQL Server/Oracle/RDP/Telnet 连通探测 | `mysql_async`、`tokio-postgres`、`postgres-native-tls`、`redis`、`rusqlite` |
| `crates/oxihelm-ops` | 纯 Rust SSH 交互终端、SFTP 文件读写传输、主机监控、`bollard` Docker 管理、网站部署、SSL 证书、网页监控与内网穿透 | `russh`、`russh-sftp`、`bollard` |
| `crates/oxihelm-test` | HTTP 请求与 cURL 双向转换、高并发压测引擎、纯 Rust + `ring` 本地 MITM HTTPS 抓包与私有根 CA、8 断言测试套件 | `hyper`、`rcgen`、`rustls`（`ring`）、`tokio-rustls` |
| `crates/oxihelm-toolbox` | 本机端口查杀、RFC 6238 2FA TOTP、JWT 离线解码、哈希、密码与 UUID、网络出口与延迟诊断、微信多开管理 | `hmac`、`sha1`、`sha2`、`url` |
| `crates/oxihelm-runtime` | 39 款软件目录与多版本探测、30 款 Windows 便携包流式下载/解压/取消、配置文件读写、托管进程与 500 行有界日志 | `reqwest`、`tokio`、`serde_json` |
| `crates/oxihelm-core` | 线程安全无头应用核心 `OxiHelmCore`，统一暴露给桌面端、CLI 与 MCP，集中执行风控拦截与状态编排 | 汇总上述引擎 |
| `crates/oxihelm-cli` | `oxh` 命令行入口，支持 `--json` 输出与 `--fail-on-l2` CI 门禁 | `clap` |
| `crates/oxihelm-mcp` | 标准 stdio JSON-RPC 2.0 MCP Server，默认只读安全模式（14 工具 + 3 资源） | `tokio`、`serde_json` |
| `apps/src-tauri` | Tauri 2 桌面薄壳：系统托盘、事件推流、原生 Win32 `IFileOpenDialog` 置顶文件/目录选择器、手动更新检查 | `tauri`、`windows`（仅 Windows） |
| `apps/desktop` | React 19 + TypeScript + Tailwind CSS v4 前端工作台、42 款离线品牌图标与 Vitest E2E 测试 | `react`、`@xterm/xterm`、`lucide-react`、`qrcode` |

> **跨平台编译友好**：TLS 统一采用系统 `native-tls`（Windows 走 SChannel），SSH 与 MITM 均显式指定纯 Rust `ring` 后端，彻底规避 Windows 下繁琐的 OpenSSL / CMake / NASM 编译链。

---

## 三、零知识加密保险库（`oxihelm-vault`）

| 安全要素 | 实现规格 |
| :--- | :--- |
| **主密钥派生** | `Argon2id`（内存 `32 MiB` / 迭代 `2` 轮 / 并发 `1`）+ 每库独立 16 字节随机盐 |
| **对称加密算法** | `AES-256-GCM`，每次加密生成独立随机 96-bit Nonce |
| **关联认证数据（AAD）** | 绑定记录级作用域（如 `oxihelm:connection:<id>:secret:v1`、`oxihelm:http_req:<id>:v1`、`oxihelm:ai_settings:v1`、`oxihelm:totp:<id>`），阻止密文跨记录替换 |
| **内存密钥保护** | `zeroize` 在锁定、轮换或 Drop 时自动擦除主密钥与明文缓冲区 |
| **主密码原子轮换** | 校验旧口令 → 生成新盐/新密钥 → 单 SQLite 事务重加密校验字及所有业务密文表；任意失败自动回滚 |
| **E2EE `.oxhvault` 备份** | 独立备份口令（≥8 位）+ 独立盐 `Argon2id` + `AES-256-GCM` + `oxihelm:vault:backup:v1` AAD；导入强制限制 KDF 参数范围（`8 MiB–256 MiB` / `1–10` 轮 / `1–4` 并发）防止 DoS |
| **审计日志** | 本地保留最近 500 条 L1/L2 决策记录，入库前自动折叠换行并脱敏 `Bearer`/`Authorization`/`password=`/`token=`/`api_key=`/`secret=` |

---

## 四、三级安全风控闭环（L0 / L1 / L2）

所有变更入口均调用 `OxiHelmCore::enforce_risk_guard`：

```mermaid
flowchart LR
    Req["操作请求\n(UI / AI 建议 / CLI / MCP)"] --> Parse["Rust 静态解析引擎\noxihelm-ai"]
    Parse --> L0{"L0 只读安全"}
    Parse --> L1{"L1 写变更"}
    Parse --> L2{"L2 高危红线"}
    L0 --> Exec["直接执行"]
    L1 --> Confirm["二次确认\n(需 confirmed=true)"] --> Exec
    L2 --> Phrase["输入目标确认口令\n(confirmPhrase 精确匹配)"] --> Exec
    Confirm --> Audit["写入脱敏审计日志"]
    Phrase --> Audit
```

- SQL 使用 `sqlparser` AST 解析，准确拦截 `DROP`、`TRUNCATE`、无 `WHERE` 的 `DELETE` / `UPDATE` 等危险语句。
- `PROD` 环境标签下的写操作自动升格为 `L2`。
- `oxihelm-mcp` 默认启动于只读模式，直接拒绝任何 `L1` / `L2` 调用。

---

## 五、非阻塞软件流式安装架构（`oxihelm-runtime`）

1. **严格模式分类 (`installMode`)**：
   - `portable`：通过 `reqwest` 异步流式下载官方便携包（`.zip` / `.7z` / 单 `.exe`）写入临时 `.part` 文件（无整文件总超时，单分片 45 秒空闲超时），按 **首批字节即时上报 + 200ms 节流** 经 Tauri `software-install-progress` 事件推送实时字节数与速率，前端辅以 500ms 轻量轮询兜底与 `updatedAtMs` 单调合并。
   - `package_manager`：仅限无便携包的 AI CLI（`npm` / `uv`），执行前明确展示真实命令且不弹出虚假目录选择框。
   - `manual`：无原生 Windows 便携包的条目仅展示官网/Docker 部署指引，绝不静默调用 `winget` 写入 `C:\Program Files`。
2. **随时可取消与自动清理**：下载流、解压子进程（`tar` / `Expand-Archive`）与包管理器子进程统一监听 `watch::Receiver<bool>` 并启用 `kill_on_drop(true)`；取消或失败时立即中止进程并清理 `.part`/`.zip`/`.7z` 临时文件。
3. **异步上下文防护**：`SoftwareInstallManager::start_install` 在写入任务表前调用 `tokio::runtime::Handle::try_current()`，杜绝非异步线程调用引发 panic。
4. **安全目录边界**：卸载时执行 `canonicalize` 路径校验，仅允许删除 `<install_dir>/<id>/<ver>` 或 `soft_services_settings.json` 中显式记录且非系统根目录的受管路径，并禁止将盘符根目录设为全局默认安装根目录。
5. **原生置顶对话框**：Windows 端通过独立 STA 线程调用 `IFileOpenDialog`（`windows 0.62`）并传入主窗口 `HWND` 作为 owner，保证目录与文件选择弹窗始终位于应用之上。
