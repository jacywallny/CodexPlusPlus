---
trigger: always_on
---

# Codex++ 个人版 Windows

涉及验证、构建、打包或发布时，先读仓库根目录 [AGENTS.md](../../AGENTS.md) 的「命令执行」和「个人版 Windows 发版流程」，与 Codex 共用这份规则。

默认采用 **路线 B（`scripts/jacy-dev.mjs`）**：18127 仅发命令，改完 Rust 先用 `node scripts/jacy-dev.mjs test ...` 在 JACY 秒级验证，需要实测用 `build --pull`，正式发版在用户明确授权后用 `release vX.Y.Z.N` 由 JACY 直接全量测试、打包并发布 Release（全程 3–5 分钟）。如需走云端四路混合构建，仍可用 `confirm-windows-hybrid.mjs`（支持 `rerun --failed`）。禁止预推标签或改动日用配置。
