# OxiHelm 本地补丁副本（基于 oracle-rs 0.1.7，MIT OR Apache-2.0）

## 补丁 1：tokio-rustls 改为纯 Rust `ring` 后端（2027-01-01，迭代 D P2-4）

- **上游问题**：`oracle-rs 0.1.7` 以默认特性依赖 `tokio-rustls 0.26`，而 `tokio-rustls` 的 `default` 特性会启用
  `aws_lc_rs` → `rustls/aws_lc_rs` → `aws-lc-rs` / `aws-lc-sys` / `cmake` 构建依赖，
  与 OxiHelm「纯 Rust 编译链，零 OpenSSL / CMake / aws-lc-rs」铁律冲突（实测 `cargo tree -i cmake` 命中）。
- **改动范围**：仅调整 `Cargo.toml` 中 `[dependencies.tokio-rustls]`：
  `default-features = false`，`features = ["logging", "tls12", "ring"]`。源码零改动。
- **前提**：工作区 `rustls` / `tokio-rustls` 已显式启用 `ring` 后端；`rustls 0.23` 在仅启用 `ring` 时
  `ClientConfig::builder()` 自动使用 ring 提供者（编译期 `deprecated` 警告来自上游源码，幂等无害）。
- **验证**：`cargo tree --workspace --exclude oxihelm-desktop -e normal,build -i aws-lc-rs` 无输出；
  `-i aws-lc-sys`、`-i cmake` 无匹配；`cargo check -p oxihelm-db` 通过。
- **同步约束**：根 `Cargo.toml` 的 `[patch.crates-io] oracle-rs = { path = "vendor/oracle-rs" }`
  与 `exclude = [..., "vendor/oracle-rs"]` 必须保留；`scripts/verify.mjs` 的 TLS 依赖护栏会扫描 `Cargo.lock`，
  一旦重新出现 `aws-lc-rs` / `aws-lc-sys` / `cmake` 即失败。

## 补丁 2：内存 PEM 自定义 CA / mTLS 与 rustls 弃用告警修复（2027-01-01，迭代 F 3.2-4 / 3.2-6）

- **上游问题**：
  - `TlsConfig` 只接受 CA / 客户端证书 / 私钥的文件路径，OxiHelm 连接级 PEM（`sslCaPem` / `sslCertPem` / `sslKeyPem`）无法直接接入；
  - `build_client_config` 调用已弃用的 `rustls::ClientConfig::builder()`，产生 1 条编译 `deprecated` 告警。
- **改动范围**：仅 `src/transport/tls.rs`：
  - `TlsConfig` 新增 `ca_cert_pem` / `client_cert_pem` / `client_key_pem` 字段与 `with_ca_cert_pem` / `with_client_cert_pem` 构造器，在内存中解析 PEM（不落盘），优先级低于既有路径字段、高于系统证书库；
  - `build_client_config` 改用 `ClientConfig::builder_with_provider(ring::default_provider())` 显式指定纯 Rust `ring` 后端；rustls 0.23.48+ 将 `ring::default_provider` 标为 deprecated（缺少后量子算法），在调用处局部 `#[allow(deprecated)]` 并注明原因；
  - 新增 `load_certs_from_pem` / `load_private_key_from_pem` 辅助解析函数；
  - 新增 `NoCertificateVerification`（跳过服务端证书链/主机名校验但保留握手签名验证），使既有 `verify_server` 字段真正生效：
    `danger_accept_invalid_certs()`（`verify_server=false`）用于 Required 无自定义 CA 时放行自签 TCPS 证书。
- **验证**：`cargo check -p oracle-rs` 零告警；`cargo test -p oxihelm-db --lib oracle` 通过
  （含 `oracle_tls::tests::tls_mode_matrix_aligns_with_other_engines` 与 `custom_ca_and_mtls_pem_are_parsed_in_memory`，覆盖合法/非法 CA、PKCS#8 私钥、半对身份与 TLS 模式矩阵）。
