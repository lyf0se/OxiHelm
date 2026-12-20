# 贡献指南（Contributing to OxiHelm）

感谢你对 **OxiHelm（锈舵）** 的兴趣！本项目基于 Apache-2.0 协议完全开源，欢迎任何形式的 Issue、文档改进、安全建议与 Pull Request。

## 代码与文档规范

- **语言**：文档、注释与提交说明优先使用清晰简洁的中文（或中英双语）。
- **架构边界**：
  - 所有核心业务逻辑应沉淀在 `crates/oxihelm-*` 中，不依赖任何 Tauri 或前端 API。
  - `apps/src-tauri` 仅负责桌面系统集成与 IPC 命令转发。
  - 严禁在代码中硬编码任何密钥、令牌或生产环境地址。
- **提交前自检**：
  ```bash
  cargo fmt --all -- --check
  cargo clippy --workspace --all-targets
  cargo test --workspace
  pnpm --filter @oxihelm/desktop build
  ```

## 提交信息建议格式

- `feat(vault): 新增导出加密快照功能`
- `fix(ai): 修复无 WHERE 子句的 UPDATE 风险漏检`
- `docs: 补充本地构建指南`
