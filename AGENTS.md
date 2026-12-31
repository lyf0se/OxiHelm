# OxiHelm 工程导航

> **定位**：OxiHelm（锈舵）是开源、轻量、本地优先的 Rust Headless Core + Tauri 2 / `oxh` CLI / `oxihelm-mcp` 开发运维测试一体化工作台。

## 验证命令（优先左移）

- `pnpm verify:guard`：秒级硬护栏（Rust↔TS IPC 双向一致性、600 行上帝文件止血门禁、代码卫生红线）
- `pnpm verify:fast`：`verify:guard` + 桌面端 Lint、Typecheck、Vitest（日常提交前必跑）
- `pnpm verify:full`：`verify:fast` + Rust `fmt` / `clippy` / `test` + 前端 `build`（跨端或合入前必跑）
- `node scripts/verify.mjs --doctor`：检查本机 `node` / `pnpm` / `cargo` / `rustc` 工具链与关键约定文件

## 项目元 Skill（按需先读）

- [设计原则](.agents/skills/design-principles/SKILL.md)：Headless Core、纯 Rust 编译链、零知识加密与风控、Graphite & Signal v2 品味
- [项目目标](.agents/skills/project-goals/SKILL.md)：产品北极星、八大子系统成功指标与完成定义（DoD）
- [实证调研](.agents/skills/empirical-research/SKILL.md)：先源码后实测、最小可抛弃实验、强制 `(实测/推断)` 标注

## 核心协作纪律

1. **先对齐再动工**：开始非琐碎改动前，先用 2–3 句复述目标、边界与验证方式，确认不违背上述 3 个元 Skill。
2. **纠偏左移固化**：同一类缺陷或人工纠偏出现 `>= 2` 次，必须左移沉淀为 `scripts/verify.mjs` 规则、自动化测试或类型约束，而非继续向文档堆砌叮嘱。
