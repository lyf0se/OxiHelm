# OxiHelm 仓库指引（Claude Code）

本仓库所有工程规范统一收敛于 [AGENTS.md](AGENTS.md)，动工前请先阅读并遵循其中的验证命令与纪律。
核心项目元 Skill 位于 `.agents/skills/`：[`design-principles`](.agents/skills/design-principles/SKILL.md)、[`project-goals`](.agents/skills/project-goals/SKILL.md)、[`empirical-research`](.agents/skills/empirical-research/SKILL.md)。
日常改动优先执行 `pnpm verify:guard` / `pnpm verify:fast`，跨端或发版前执行 `pnpm verify:full`。
