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
