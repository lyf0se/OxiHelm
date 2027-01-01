# OxiHelm 本地补丁说明（tiberius 0.12.3）

本目录是 `tiberius 0.12.3`（Apache-2.0 / MIT）的本地副本（根 `Cargo.toml` 以 `[patch.crates-io]` 引用，
并在 `[workspace].exclude` 中排除，可独立构建/测试）。目的：让 SQL Server 驱动在同一次 TDS token 流中
同时归集结果集与 DONE 行数（受影响行数），避免依赖分号拆段重放而破坏 T-SQL 批次作用域。

## 代码补丁

- `src/tds/stream/query.rs`：
  - `QueryItem` 新增 `RowsAffected(u64)` 变体，`poll_next` 将 `Done` / `DoneInProc` / 非最终 `DoneProc`
    按原始顺序抛出（最终 `DoneProc` 仍跳过）；
  - `QueryStream` 新增 `pending` 队列：`forward_to_metadata` / `columns` 预读阶段跳过的 Done token 先暂存，
    `poll_next` 优先按序吐出，保证纯写批次（无结果集元数据）也能拿到受影响行数；
  - 末尾新增 `oxihelm_patch_tests` 模块，直接对合成 token 流验证 pending 缓存、`forward_to_metadata`、
    `DoneProc` 过滤与 `poll_next` 顺序。
- `src/tds/codec/token/token_done.rs`：新增 `#[cfg(test)] TokenDone::test_token(rows, final)` 供上述单测构造 Done token。
- `src/lib.rs`：`#![allow(dead_code, deprecated)]` 抑制裁剪默认特性后的依赖告警。
- `src/client/config/{ado_net,jdbc}.rs`：仅依赖 Windows 集成认证的单元测试模块改为
  `#[cfg(all(test, any(feature = "winauth", feature = "integrated-auth-gssapi")))]`，避免精简特性下编译失败。

## 清单与测试

- `Cargo.toml` 精简为 OxiHelm 实际使用且本地可离线解析的特性/依赖（`tds73`、`native-tls`、`chrono`、
  `rust_decimal`、`sql-browser-tokio`）；上游集成测试（依赖真实 SQL Server 与 `names`/`runtimes-macro` 等
  额外依赖）及其 `[[test]]` 声明与 `tests/` 目录未随精简副本保留，只保留可离线运行的补丁单测
  （`autotests = false`，无额外测试目标）。
- 不支持的可选特性（`docs` / `bigdecimal` / `rustls` / `vendored-openssl` / `winauth` /
  `integrated-auth-gssapi` / `time` / `sql-browser-async-std` / `sql-browser-smol`）已从清单删除，
  源码中对应 `cfg` 谓词统一中和为恒假 `any()`，不再有空壳特性导致 `--features <name>` 或 `--all-features` 失败。
- 补丁回归测试与编译检查（离线可跑，**77 passed**，无告警）：

  ```bash
  cargo test --manifest-path vendor/tiberius/Cargo.toml --offline --no-run
  cargo test --manifest-path vendor/tiberius/Cargo.toml --all-features --offline --no-run
  cargo test --manifest-path vendor/tiberius/Cargo.toml --lib --all-features --offline --locked
  cargo test --manifest-path vendor/tiberius/Cargo.toml --doc --all-features --offline --locked
  ```

  （文档示例恢复为 `no_run` 编译检查并补齐 `QueryItem::RowsAffected` 分支：`cargo test --doc --all-features --offline --locked` 为 18 passed / 2 ignored / 0 failed；2 个使用上游 `async-std` 的连接示例因该依赖已裁剪而保留 `ignore`，非 Rust 位图示例改用 ```text。`anyhow`/`tokio-util` 已加入 dev-dependencies；`--lib --all-features` 为 77 passed。）

升级 tiberius 时请先确认上游是否已提供等价的「结果集 + DONE 行数同流」API，再决定是否移除本目录与根
`Cargo.toml` 中的 `[patch.crates-io]`。

## 补丁 2：内存 CA PEM 与 mTLS 客户端身份（2027-01-01，迭代 F 3.2-4）

- **上游问题**：`Config` 仅支持 `trust_cert()`（跳过全部校验）或 `trust_cert_ca(path)`（CA 文件路径），不支持
  OxiHelm 连接级内存 PEM（自定义 CA / mTLS 客户端证书与 PKCS#8 私钥），也不支持客户端证书。
- **改动范围**：
  - `src/client/config.rs`：`Config` 新增 `ca_cert_pem: Option<Vec<u8>>` 与 `client_identity_pem: Option<ClientIdentityPem>`
    （`Debug` 脱敏不输出私钥）；新增 `Config::trust_cert_ca_pem` 与 `Config::client_identity_pem`；
  - `src/client/tls_stream/native_tls_stream.rs`：在原 trust 分支后加载内存 CA bundle 与 `Identity::from_pkcs8` 客户端身份；
    `split_cert_blocks` 严格从 `-----BEGIN CERTIFICATE-----` 切到 `-----END CERTIFICATE-----`，剥离块前注释/空行与无关文本（与
    `crates/oxihelm-db/src/tls_pem.rs` 同口径），并附带 `oxihelm_pem_patch_tests` 合成单测。
- **限制**：Windows SChannel 的 `Identity::from_pkcs8` 仅支持 RSA 私钥（native-tls 上游行为），非法/EC 私钥会返回明确错误。
- **验证**：`cargo test --manifest-path vendor/tiberius/Cargo.toml --lib --offline` 为 78 passed；
  `cargo test -p oxihelm-db --lib sqlserver_tls` 覆盖合法/非法 CA、PKCS#8 私钥与半对身份。
