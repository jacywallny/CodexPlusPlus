---
trigger: always_on
---

# Codex++ 个人版 Windows

涉及验证、构建、打包或发布时，先读仓库根目录 [AGENTS.md](../../AGENTS.md) 的「命令执行」和「个人版 Windows 发版流程」，与 Codex 共用这份规则。

默认采用 **路线 B（`scripts/jacy-dev.mjs`）**：18127 仅发命令，JACY 已启用 `lld-link` + `cargo-nextest` + 增量 bundle；改完 Rust 先用 `node scripts/jacy-dev.mjs check` / `test ...` 秒级验证，需要实测用 `build --pull --fast`（与正式版共用 `target/release`），提前全量验收用 `verify`，正式发版在用户明确授权后用 `release vX.Y.Z.N` 由 JACY 默认复用符合条件的全量测试记录，未命中的测试与正式编译并行，全部通过后打包和发布。发版时同步实测本机与 JACY 的直连、代理及本机隔离节点，比较同机双传和双机分流。ZIP 可在 NSIS 压缩期间上传至经核验的草稿，失败仅补传缺件，支持同版 `--resume`。已授权创建并清理该次专用的非公开测速草稿及随机附件。详见 [高速发版流程](../../docs/windows-cloud-build.md)。如需走云端四路混合构建，仍可用 `confirm-windows-hybrid.mjs`（支持 `rerun --failed`）。禁止预推标签或改动日用配置。
