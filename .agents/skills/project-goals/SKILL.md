---
name: project-goals
description: OxiHelm 产品北极星、核心子系统客观成功标准与完成定义（DoD）。在需求拆解、范围取舍、子系统迭代与交付验收时读取，确保工程产出直接服务于可验证目标。
---

# OxiHelm 项目目标与子系统成功标准

> 衡量一次改动是否「真完成」的唯一依据是可验证的客观标准，而不是“代码写完了”。

## 1. 产品北极星与全局硬指标
- **产品定位**：开源、轻量、本地优先的 Rust 开发 · 运维 · 测试一体化工作台（桌面端 + `oxh` CLI + `oxihelm-mcp` 三端同核）。
- **轻量与离线红线**：Tauri 2 复用系统原生 WebView，Windows 安装包保持约 5–8 MB 级轻量体量；默认零遥测、零外部 CDN；所有耗时 I/O 异步流式执行，不阻塞 UI 主线程。
- **安全与契约零妥协**：Rust↔TS 全部 IPC 100% 双向对齐；零知识加密与 `L0/L1/L2` 三级风控在三端零分叉、零绕过。

## 2. 八大核心子系统成功标准

### 2.1 `vault`（`oxihelm-vault`）
- 凭据与敏感配置全量 `Argon2id + AES-256-GCM + 记录级 AAD` 密文落库，内存密钥经 `zeroize` 擦除。
- 主密码原子轮换走单 SQLite 事务（失败零损伤回滚）；`.oxhvault` E2EE 备份恢复强制校验 KDF 防 DoS 上限且绝不覆盖本机 `vault_meta`。
- 闲置自动锁定及时清除内存密钥；本地保留最近 500 条已脱敏 L1/L2 审计日志且仅解锁态可读。

### 2.2 `db`（`oxihelm-db`）
- 覆盖 8 种原生驱动（SQLite / MySQL / MariaDB / PostgreSQL / Redis / MongoDB / ClickHouse / SQL Server）及本地文件即拖即查。
- 长查询可取消、批量编辑走事务可回滚、EXPLAIN 与会话管理稳定；`PROD` 环境与危险 SQL 经 `sqlparser` AST 强制拦截。

### 2.3 `ops`（`oxihelm-ops`）
- 纯 Rust `russh` 终端不丢首包 MOTD 且缓冲有界；SFTP 文件操作与本地私钥读取严格执行 `canonicalize` 路径越界防护。
- `bollard` Docker 管理、网站部署、SSL 巡检、监控与内网穿透均异步执行、可取消且错误反馈清晰。

### 2.4 `test`（`oxihelm-test`）
- HTTP/cURL 双向无损转换、`127.0.0.1` 纯 Rust MITM 抓包、可停止高并发压测（L2 确认）与 8 断言测试套件形成端到端回归闭环。

### 2.5 `runtime`（`oxihelm-runtime`）
- 39 款软件目录并发探测、30 款 Windows 便携包流式直装，做到首批字节即时上报 + 200ms 节流推流与 500ms 兜底单调合并。
- 任意阶段取消立即终止子进程并清理 `.part`/压缩包；托管进程日志有界 500 行；卸载严格限定在受管路径内且禁盘符根目录。

### 2.6 `cli`（`oxh`）与 `mcp`（`oxihelm-mcp`）
- `oxh`：稳定 `--json` 机器输出与 `--fail-on-l2`（退出码 2）CI 门禁，凭据走环境变量避免暴露在进程命令行历史。
- `oxihelm-mcp`：标准 stdio JSON-RPC 2.0，默认只读零明文泄漏；显式 `--allow-write` 时仍强制经过核心风控与确认口令。

### 2.7 `desktop`（`apps/src-tauri` + `apps/desktop`）
- 键盘优先（`Ctrl+K` 三分组命令面板）、侧栏/顶栏一键切换、4 套明暗主题视觉一致。
- Windows 多屏异 DPI 最小化/还原防缩放跳变与闪烁，托盘关闭行为可控，启动兜底杜绝隐身窗口。

## 3. 完成定义（Definition of Done）
1. **秒级左移护栏全绿**：`pnpm verify:guard` 退出码为 `0`（IPC 零缺失、上帝文件零膨胀、代码卫生零违例）。
2. **分层实证通过**：纯前端改动通过 `pnpm verify:fast`；涉及 Rust、IPC、安全或跨端契约的改动通过 `pnpm verify:full`（或至少对应 crate 测试 + `verify:fast`）。
3. **关键逻辑有自动化测试锚定**：涉及风控定级、加解密、路径边界、协议解析、事务回滚或核心 UI 状态机的变更，必须附带可复现自动化测试。
4. **文档与契约同步**：新增或变更命令、MCP 工具、安全参数或配置项时同步更新对应说明，不遗留过期承诺。
