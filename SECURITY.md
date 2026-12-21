# 安全策略（Security Policy）

## 核心安全设计承诺

OxiHelm 是一款处理数据库连接凭证、SSH 密钥、2FA 种子与接口数据的本地开发运维工具，我们将安全性作为架构设计的最高优先级：

1. **零遥测与本地优先**：默认不向任何远端服务器上报使用统计、连接配置或查询内容。
2. **零知识加密保险库（`oxihelm-vault`）**：
   - 使用 `Argon2id`（`32 MiB` / `2 轮` / `1 并发` + 16 字节高熵随机盐）派生 256-bit 主密钥。
   - 使用 `AES-256-GCM` 搭配每次加密独立随机生成的 96-bit Nonce，并绑定记录级 AAD（`oxihelm:connection:<id>:secret:v1` / `oxihelm:http_req:<id>:v1` / `oxihelm:ai_settings:v1` / `oxihelm:totp:<id>`）防止密文跨记录移植或篡改。
   - 内存中持有的主密钥与解密临时字节流通过 `zeroize` 在释放时自动覆写擦除。
3. **主密码轮换、自动锁定与审计日志**：
   - **主密码原子事务轮换**：验证旧主密码后生成新随机盐与新主密钥，在单个 SQLite 事务内重加密校验字及全部业务密文表；任一环节失败自动回滚，绝不破坏原保险库。
   - **闲置自动锁定**：桌面端支持关闭 / 5 / 15 / 30 分钟（默认 15 分钟）无操作自动锁定保险库并擦除内存密钥。
   - **本地脱敏审计日志**：自动记录最近 500 条 L1/L2 风控放行与拦截决策；写入前强制折叠换行、脱敏 `Bearer` / `Authorization` / `password=` / `token=` / `api_key=` / `secret=` 片段并安全截断至 200 字符；仅在解锁态下可读。
4. **E2EE 加密备份与恢复（`.oxhvault`）**：
   - 导出文件使用独立备份口令（至少 8 位）经独立随机盐 `Argon2id` + `AES-256-GCM` + `oxihelm:vault:backup:v1` AAD 封装，外层信封不含任何连接名、地址、密码或密钥明文。
   - 导入时强制校验格式、版本、加密算法与 KDF 安全上限（`memory_kib: 8192..=262144`、`iterations: 1..=10`、`parallelism: 1..=4`），防范恶意构造备份引发资源耗尽。
   - 恢复过程采用 SQLite 单事务并在本机主密钥下重新生成 Nonce 重加密：`merge` 定级 L1 需确认，`replace` 定级 L2 需输入口令 `REPLACE_VAULT`，且绝不覆盖本机 `vault_meta` 主密码。
5. **AI / CLI / MCP 三端统一风控护栏（L0/L1/L2）**：
   - 任何写入、变更或删除操作（`L1`）必须显式二次确认。
   - 任何高危破坏操作（`DROP`、`TRUNCATE`、无 `WHERE` 的 `DELETE/UPDATE`、`rm -rf`、`kill -9`、`docker rm/rmi`、`runtime delete`、`vault import replace`、高并发压测、`PROD` 环境写操作等）均判定为 `L2`，强制输入目标确认口令。
   - 服务端风控校验下沉在 `oxihelm-core`，绝不信任前端或外部调用方单方面跳过。
   - 内置本地 `oxihelm-mcp` 默认运行于**只读安全模式**，直接拦截全部 L1/L2 工具调用，且严禁暴露任何返回明文密码、SSH 私钥、API Key、TOTP 密钥/口令或 `.oxhvault` 明文的工具与资源。
6. **最小暴露面与本地 MITM 安全边界**：
   - MITM HTTPS 抓包代理固定仅绑定 `127.0.0.1`，不自动修改系统代理或向操作系统信任库静默安装根证书；私有 CA 基于纯 Rust `ring` 在本机生成。
   - BYOK 大模型生成测试用例时，自动将 `Authorization` 等敏感请求头脱敏为 `***REDACTED***` 后再发起外部请求。

## 报告安全漏洞

如果你在 OxiHelm 中发现了潜在的安全隐患（如加密实现缺陷、命令注入、风控绕过等），**请不要直接提交公开 Issue**，建议通过 GitHub Security Advisories 私密提交报告，我们将优先响应并修复。
