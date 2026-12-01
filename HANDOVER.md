# HANDOVER — CodexPlusPlus

## Active Work

### 官方 v2.9.1 的 Windows 适用改动

- 2026-12-01（Asia/Shanghai）以个人 v2.9.6.4 的 `3579c8f0` 为基线，核对官方 `b237064` 发布条目。开发工作树 `D:/github/CodexPlusPlus-windows-291`，分支 `fix/windows-upstream-291`。
- 已移植或适配 #3314、#3318、#3319、#3355、#3220、#3365、#3362/#3366、#3353、#3292、#3299、#3330、#3338、#3356，以及 #3336 的当前候选退避、长 Retry-After、额度和鉴权终止、冷却检查。#3340 补自建组独立持久排序及同名重建的会话固定隔离。#3332/#3337 复用已有管理器供应商行的排序和读数，补 Claude 直连行及 Codex 内置页的订阅读数。用量查询边界和后台阻塞优化一并吸收。
- 已有 #3345、#3325/#3350、#3342、#3357、#3359/#3364 和 #3333。#3324 官方左栏布局不存在于个人版网格。#3358、#3343/#3322、#3323 的自动引用触发路径也不存在。#3363 上游按原生终态 ID 的索引机制与个人版不同，个人版保留已验证的严格延迟计数归因，不纳入同会话路由猜测；不主张覆盖上游所有长延迟场景。macOS、Linux 与本机 x64 不使用的 ARM64 打包不纳入。
- 云构建走个人仓库 Windows workflow。首轮核心库报一条旧图片测试要求自建 GLM 用裸 base64，已更正为分别验证自建端点和官方端点的压缩.jpg 编码。候选需以最终 Windows CI 和构建产物为准。

### PR #1247: guard port auto-offset for multi-user RDP

**PR:** https://github.com/BigPizzaV3/CodexPlusPlus/pull/1247
**Branch:** `fix/guard-port-offset` (on lennney fork)

### What was done

Replaced hardcoded guard port constants with dynamic resolution:

| Before | After |
|--------|-------|
| `LAUNCHER_GUARD_PORT = 57320` | `launcher_guard_port()` — function with offset |
| `MANAGER_GUARD_PORT = 57319` | `manager_guard_port()` — function with offset |

Resolution order:
1. `CODEX_PLUS_GUARD_PORT` — exact port override
2. `CODEX_PLUS_{LAUNCHER,MANAGER}_GUARD_PORT` — per-role override
3. `CODEX_PLUS_GUARD_PORT_OFFSET` — explicit offset (e.g. +50)
4. Windows: `USERNAME` hash mod 1000 (auto per-user isolation)
5. Other platforms: 0 (backward compatible)

### CI Fix (2026-06-28 23:19)

**Problem:** All 3 platform builds failed with Rust E0308 type mismatch.
**Root cause:** `.and_then(|v| v.parse::<u16>().map_err(|_| ()))` — the `.or_else()` chain maintained `Result<_, VarError>` type but `.map_err(|_| ())` produced `Result<_, ()>`.
**Fix (5f9305f):** Switched to Option chain: `.ok().and_then(|v| v.parse().ok())`
**Code review:** APPROVED ✅
**CI:** Run 28326773669 in progress

### Files changed

| File | Change |
|------|--------|
| `crates/codex-plus-core/src/ports.rs` | +2 functions, +6 tests, base constants, Option chain fix |
| `apps/codex-plus-launcher/src/main.rs` | 4 references updated + test assertion |
| `apps/codex-plus-manager/src-tauri/src/lib.rs` | 5 references updated |
| `apps/codex-plus-manager/src-tauri/tests/windows_subsystem.rs` | 1 assertion updated |

### Commits

```
5f9305f fix(ports): use Option chain for env var parsing to resolve type mismatch
3a4f0aa fix(guard): auto-offset guard port by USERNAME for multi-user RDP
```

### Next steps

1. Wait for CI (run 28326773669) to complete — verify all 3 platforms green
2. Wait for upstream maintainer review
3. If maintainer requests changes, address them
