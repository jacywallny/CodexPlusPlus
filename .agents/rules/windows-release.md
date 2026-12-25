---
trigger: always_on
---

# Codex++ 个人版 Windows

涉及验证、构建、打包或发布时，先读仓库根目录 [AGENTS.md](../../AGENTS.md) 的「命令执行」和「个人版 Windows 发版流程」，与 Codex 共用这份规则。操作细节见 [Windows 构建与验收手册](../../docs/windows-cloud-build.md)。

执行 A+B 四路并行和 Rust 双缓存。JACY 隔离实测直传，GitHub 三路全量测试。接手先核对已有运行，避免重复调度。四路、汇总和同一产物的验收回执全部通过，并且用户明确授权该版本后，才可发布。禁止预推标签或改动日用配置。
