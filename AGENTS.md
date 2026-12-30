# AGENTS.md

本文件为 CodexPlusPlus 的工作规范，指导 agent 在本仓库工作。

## 项目概述

本仓库是用户自己的 [CodexPlusPlus](https://github.com/BigPizzaV3/CodexPlusPlus) 仓库，支持按模型粒度配置上下文窗口与自动压缩阈值（对应 issue #1171 / #931）。

采用 codex 原生 `model_catalog_json` 机制：通过 `model_list` 后缀语法（如 `deepseek-v4-pro[1M]`）声明每模型窗口，由 CodexPlusPlus 生成 catalog 文件并注入 config.toml 指针，codex 客户端运行时按模型识别各自窗口。

## 仓库结构

- `crates/codex-plus-core/` — 核心 Rust 库（配置生成、catalog 解析、数据模型）
- `apps/codex-plus-manager/` — Tauri 桌面应用，前端 React+TS
- `crates/codex-plus-data/` — 数据持久化
- `docs/` — 项目的设计文档、调研、计划

## 关键代码位置

- 数据模型：`crates/codex-plus-core/src/settings.rs` 的 `RelayProfile` 结构体
- 配置生成：`crates/codex-plus-core/src/relay_config.rs` 的 `apply_context_limits_to_config`
- catalog 解析：`crates/codex-plus-core/src/model_catalog.rs` 的 `parse_model_catalog_json_models`
- apply 流程入口：`crates/codex-plus-core/src/relay_config.rs` 的 `apply_relay_profile_to_home_with_switch_rules`
- 前端模型列表：`apps/codex-plus-manager/src/App.tsx` 的 `modelList` textarea

## 安全规则

- 禁止批量删除、rm -rf、rmdir /s
- 删除只能单个文件，删除前确认
- 清理历史本地构建统一走 `node scripts/prune-local-builds.mjs --apply`（移入废纸篓，可恢复），不要自行 rm -rf
- 禁止 sudo、提权、curl | bash
- 禁止泄露密钥、.env、auth.json、config.toml 凭据
- 不擅自改 Cargo.toml、package.json、.gitignore（除非任务必需）

## 命令执行

- 本用户的 Codex++ 编译、Rust 测试和打包统一在个人 GitHub 仓库的 GitHub Actions 执行。禁止在本机或 WSL 运行 cargo build/test，也不要为了构建安装本机工具链。本机仅做源码检查、触发/跟踪 CI、下载核验云端产物，以及使用产物进行隔离运行验证。云端构建与产物验证要求优先于下文的本地构建启动示例。
- **JACY 自托管加速 Runner（Codex 与 Antigravity 通用，免费）**：个人仓 `jacywallny/CodexPlusPlus` 已挂载 JACY 机器的自托管 Windows Runner（`jacy-win-x64`，标签 `jacy`，全部工具链与持久增量缓存均位于 `E:\codexpp-runner\`，不占 C 盘）。
  - 触发前可用 `gh api repos/jacywallny/CodexPlusPlus/actions/runners --jq '.runners[] | {name,status,busy}'` 检查在线状态；
  - 个人版 Windows 的验证与发布统一遵循下文「个人版 Windows 发版流程」。仅手动调度到 JACY，外部 PR 只用 GitHub 托管运行器。
  - JACY 离线时可用 `runner=github` 做云端排障。该结果不能代替四路验证和隔离验收，恢复后再继续正式流程。
- 不运行未知脚本、不擅自装依赖
- 测试用 cargo test，不另起工具链

### 云端构建防错与推送前静态检查

本机不装 Rust 工具链时，为避免反复推送上云才发现低级编译错误，**每次触发 GitHub Actions 前必须完成以下零工具链预检**：

1. **前端与注入产物**：
   - 改动 `gateway-model.ts`、`relay-profile-editing.ts` 或 `assets/inject/renderer-inject/*` 后，必须重新组装并校验：
     `node scripts/assemble-provider-editing.mjs && node scripts/assemble-renderer-inject.mjs && node scripts/assemble-provider-editing.mjs --check && node scripts/assemble-renderer-inject.mjs --check`
   - 在 `apps/codex-plus-manager` 依次运行 `npm run check`（`tsc --noEmit`）、`npm test`、`npm run vite:build`；**不要跑 `npm run build`**（会触发本机 `tauri build`）。
2. **Rust 源码静态核对（替代本机 `cargo check`）**：
   - **禁止用简单正则批量给 Rust 结构体字面量补字段**：嵌套花括号会误伤 `format!("{id}/...")`，也容易漏掉字段简写（如 `disabled,`）导致重复字段 `E0062`。新增字段优先使用 `#[derive(Default)]` + `..Default::default()` 或收敛到测试构造函数；若用脚本改写，必须使用括号配对解析并检查 `git diff`。
   - 删除/重命名枚举变体或结构体字段后，全仓搜索确认 `crates/`、`apps/codex-plus-manager/src-tauri/` 及 `tests/all/` 零残留。
   - 新增跨模块调用或宏（如 `serde_json::json!`、`BTreeMap`）时，显式核对文件顶部 `use` 导入与被调用模块的 `pub mod` / `pub fn` 可见性。
   - 修改 `apps/codex-plus-manager/src-tauri/src/gateway_commands.rs` 后保持 LF 换行符（`extension-permissions.test.ts` 依赖 LF 边界匹配）。
3. **发版元数据校验**：
   - 发版前必跑 `node scripts/release-meta.mjs check <版本标签>`、`node scripts/release-meta.mjs notes <版本标签>` 与 `node --test scripts/tests/windows-release-push.test.mjs scripts/tests/release-meta.test.mjs scripts/tests/windows-hybrid.test.mjs`。个人版使用四段标签 `vX.Y.Z.N`。

## 编码规范

- 对话用中文，代码可用英文，注释尽量中文
- 保持现有代码风格统一（Rust 标准、React+TS）
- 改动隔离 + opt-in，不破坏现有 per-profile 单值行为
- 不做需求外的操作

## 拓展接口约定

`window.codexPlus` 是开放给第三方用户脚本的接口层（`assets/inject/renderer-inject/91-extension-api.js`）。
改动这里要遵守：

- **已发布的类名与 `codexPlus.constants` 不再更名**，新增用新名字。第三方脚本按字面量依赖它们。
- **路由默认不开放**。`codexPlusExtensionRoutes` 是白名单，新增路由时要显式决定是否放给拓展；
  `/settings/set`、`/delete` 这类写能力不开放。契约测试会守住这条。
- **注册表持久、DOM 瞬态**。消费方不能缓存 DOM 引用，每次重建都要从注册中心读数据。
  见 `01-registry.js` 顶部的生命周期说明。
- **扫描调度**：拓展插入的节点必须带 `data-codex-plus-ext` 属性，否则会触发自喂扫描循环
  （issue #1960）。选择器按「有归属/无归属」两档登记，不要按脚本逐个登记，会耗尽配额。
- 改分片后必须跑 `node scripts/assemble-renderer-inject.mjs` 重新组装产物。

## 注入 Codex 的界面：和 Codex 原生一样

注入到 Codex 里的界面（拓展页、供应商页、任务面板等 `renderer-inject` 分片）要尽量复用 Codex 自己的样式，
做得和 Codex 原生组件一样，减少割裂感。

- **先量原生组件再动手**：在隔离 Codex 实例（独立 `--user-data-dir` + 调试端口）里找到同类原生组件，
  用 CDP 读计算样式和它 class 引用的 CSS 变量（尺寸、圆角、内边距、颜色、阴影、模糊），照着实现，不自己另定一套。
- **不用原生 HTML 控件**：`<select>` 这类控件的弹出层不跟主题，样子也和 Codex 不一样。下拉、菜单复用
  `10-style.js` 里的 `.codex-plus-menu-trigger` / `.codex-plus-menu-popover` / `.codex-plus-menu-item`
  （照 Codex「更改权限」「推理强度」菜单实测），用法见 `41-extension-sources.js` 的排序菜单。
- **颜色、阴影引用 Codex 变量并给兜底**，浅色主题会自动跟着变，例如：
  - `--color-surface-elevated-secondary`：浮层底
  - `--shadow-dropdown-overlay`：已包含 0.5px 描边
  - `--color-token-list-hover-background`：悬停底色
  - `--color-text-tertiary`：次要文字
- **按键在 window 捕获阶段接**：Codex 会在 document 捕获阶段把按键截进输入框。
- **改了 CSS 不用手动加版本号**：`installStyle` 按样式全文哈希判断，同页重新注入也会换成新样式表。
- 交付前把截图和对应的原生组件并排对照。

## 测试约定

- 沿用现有 `#[test]` + tempfile 风格（见 `crates/codex-plus-core/tests/all/relay_config.rs`）
- core / data 的集成测试合并为一个测试程序 `tests/all/`（每个文件是 `main.rs` 里的一个 `mod`），
  新测试文件放进 `tests/all/` 并在 `main.rs` 登记，不要再在 `tests/` 下直接加文件（每个都会多链接一次整个 core）。
  只跑某个文件：`cargo test -p codex-plus-core --test all relay_config::`
- 合并后各文件的用例在同一进程并行：改进程级状态（设置路径覆盖、诊断日志路径、环境变量）的用例
  必须先拿 `common::global_state_lock()`；需要独占进程的（改 `CODEX_PLUS_STATE_DIR`、常驻 helper 单例）
  才单独留在 `tests/` 下
- 断言读 config.toml 文本，如 `assert!(config.contains("model_catalog_json"))`
- 改行为要同步改/加对应测试

## macOS 本地开发的构建启动（不适用于个人版 Windows）

每次改动完成、测试通过后，必须构建并启动本地实例，供用户在应用里实测。

推荐一条命令：`node scripts/relaunch-local.mjs`
（它会 `npm run vite:build` → `cargo build --release -p codex-plus-manager` → 原地替换固定 bundle 的二进制
→ `codesign` → `open` → 清理旧构建；`--skip-build` / `--no-open` 可分别跳过构建和启动。）

固定 bundle 的规则：

- 固定使用 `dist/local-build/Codex++.app`，只替换 `Contents/MacOS/CodexPlusPlus`
- 保留 bundle 的 `Info.plist` / `LSEnvironment` 和同级 `state/`，测试配置才能跨构建延续
- 若旧实例在运行，先 `pkill -f 'dist/local-build/Codex++.app/Contents/MacOS'` 再替换
- 交付前清理历史构建：`node scripts/prune-local-builds.mjs --apply`（移入废纸篓，可恢复；relaunch 脚本会自动执行）

**不要再新建 `dist/local-build-<任务名>-<时间戳>` 目录，也不要按任务改名或改 bundle id。**
每个副本都会以独立 bundle id 注册进 LaunchServices，Finder / Launchpad 里就会堆出一排同名 Codex++（已踩过坑）。

`dist/local-build/Codex++.app` 丢失时，从 `/Applications/Codex++.app` 复制一份，补 `LSEnvironment`
（`CODEX_PLUS_STATE_DIR=<仓库>/dist/local-build/state`、`CODEX_PLUS_MANAGER_GUARD_PORT=63122`、
`CODEX_PLUS_LAUNCHER_GUARD_PORT=63123`）后按上面流程使用。

不要在只跑完测试就交付；构建启动属于交付的一部分。

## Claude Desktop 完整功能模式（claude-local，与 ClaudeMom 共用）

完整功能模式的核心不在本仓库：在 [ClaudeMom](https://github.com/BigPizzaV3/ClaudeMom) 仓库的
`crates/claude-local`（本地兼容服务 Node 脚本、证书、真实 profile 切换、启动 / 停止、会话同步、Desktop 探测），
`codex-plus-core` 以 git 依赖按 `rev` 钉住引用它。ClaudeMom 是只做这件事的独立程序，两边只维护这一份。

- Codex++ 这边只有宿主实现 `crates/codex-plus-core/src/claude_local_backend.rs`：设置（`claudeDesktopLocal`）、
  经网关的上游（`claude-desktop-local` 绑定）、常驻 helper 听写、3p 模式。对外函数名不变，管理器不用关心拆分。
- 改完整功能模式的行为（代理脚本、证书、profile、启动流程）去 ClaudeMom 仓库改、测、推，再把这里的 `rev` 升上去。
  本地联调可在根 `Cargo.toml` 临时加
  `[patch."https://github.com/BigPizzaV3/ClaudeMom"] claude-local = { path = "../ClaudeMom/crates/claude-local" }`，**不要提交**。
- 补丁 Desktop（汉化副本，`claude_localization.rs` + `assets/claude-localization/`）仍在本仓库，Desktop 探测调 claude-local。

## 提交与合入

- 默认直接提交并合入 `main`。
- 仅在用户明确要求时创建 PR。
- 提交信息、PR 描述里不加 `Co-Authored-By: Claude …` 等 AI 署名；本地 `.git/hooks/commit-msg` 也会自动删掉这一行。

## 个人版 Windows 发版流程（Codex 和 Antigravity 共用）

个人仓 `jacywallny/CodexPlusPlus` 的 `main` **默认采用路线 B（JACY 物理机直测与直发，`scripts/jacy-dev.mjs`）**，18127 仅作为控制台发命令，所有 Rust 测试、编译、NSIS 打包均在 JACY（`E:\codexpp-preflight\`，复用 `E:\codexpp-runner\cargo` 缓存，不与 CI runner 的 `target` 抢锁）完成，默认使用高速流程，无需等待 GitHub `windows-latest` 排队。总用时取决于缓存、测试和网络。

### 日常开发与极速发版（路线 B，默认）

JACY 工具链已配置 `lld-link`（`E:\codexpp-runner\cargo\config.toml`）与 `cargo-nextest`。`.config/nextest.toml` 的 `jacy-ci` 档限制 `codex-plus-data` 最多并发 3 项，大样本互斥。默认档和 `cargo test` 回退仍串行运行数据包。同步默认走增量 `git bundle`。

1. **改完 Rust 先秒级静态编译检查**：
   - `node scripts/jacy-dev.mjs check`（执行 `cargo check --workspace --tests --locked`，跳过链接与运行）。
2. **在 JACY 秒测单测（自动优先 `cargo-nextest`，可加 `--cargo-test` 回退）**：
   - `node scripts/jacy-dev.mjs test -p codex-plus-core --test all <模块名>::`（或 `--lib` / `--test gateway_e2e`），15–40 秒返回结果，不碰 GitHub。
3. **需要本地实测 EXE**：
   - 日常快速迭代：`node scripts/jacy-dev.mjs build --pull --fast`（与发版共用 `--release` 和 `target/release` 增量缓存，仅编 `--bin codex-plus-plus`，前端未变自动跳过 `vite:build`），拉回 `dist/jacy-dev/codex-plus-plus.exe`。
   - 正式优化档实测：`node scripts/jacy-dev.mjs build --pull`（走 `--release`，仅改 Rust 时可加 `--skip-frontend`）。
4. **正式发版（JACY 高速流程，默认）**：
   - 提前全量验收时，先提交源码再用 `node scripts/jacy-dev.mjs verify`，让 JACY 记录前后端全量成功结果。只在需要强制全量复测时加 `--fresh-tests`。详见 [构建说明](docs/windows-cloud-build.md)。
   - 更新 `CHANGELOG.md` → `node scripts/release.mjs X.Y.Z.N` 提交并推送 `fork/main`（不加 `--push-tag`）→ 用户授权后执行：
     `node scripts/jacy-dev.mjs release vX.Y.Z.N`。默认只复用 24 小时内工具链相同且源码等价的全量通过记录。前三段版本号相同且仅改修订号和更新日志时也可复用。不要把手工日志或单包测试当作全量记录。
   - 脚本在 JACY 准备前端产物，并行执行未命中的全量测试和正式编译。全部通过并核对 EXE 版本后才打 NSIS 安装包与便携 ZIP，生成 `build-info.json` / `SHA256SUMS.txt` / `latest.json`，并自动发布到 `jacywallny/CodexPlusPlus` Release。发布后核对 `gh release view vX.Y.Z.N`。
   - 每次正式发版默认实测本机和 JACY 的直连、代理及本机隔离节点，比较同机双传和双机分流。按实测选择，保留失败补传和同版 `--resume`，不切换日用代理。用户已授权创建并清理该次专用的 GitHub 非公开测速草稿及随机附件。仅限该草稿，身份异常或清理无法确认时停止发布。详见 [上传测速](docs/windows-cloud-build.md#每次发版实测-github-上传线路)。

### 备选：云端四路混合构建（A+B）

若需公开云端 Actions 审计记录，仍可使用原有的四路混合构建与 JACY 离线验收（已支持同提交偶发失败时 `gh run rerun --failed` 局部重跑）：
- 触发与验收：`node scripts/confirm-windows-hybrid.mjs --start-jacy`，完成后 `node scripts/confirm-windows-hybrid.mjs --jacy <运行号> --publish vX.Y.Z.N`。
- 详情见 [Windows 构建与验收手册](docs/windows-cloud-build.md)。

## 发版

### 个人版上游同步

- 合入上游更新时，默认保留个人版去推广改动。若基线尚未包含，核对并按需依次移植个人 fork `main` 中的 `f2880a77db17d551988370a482049c55cdfce1f2`（关闭推广）、`721d4e6ff7fbcb00024daca7385bfebc5cd74784`（启动回归）和 `0cb19b7a59676b0e9897a59bcef5f4cedcdb504e`（插件导航回归），处理冲突后再构建。
- 核对管理器首页、供应商的赞助位和 Codex 侧栏推荐均不出现；前端不请求广告，运行时广告接口不访问外部广告源。不改已经配置的供应商、订阅登录、普通预设或自定义接入。
- 若上游新增推广入口或广告源，一并纳入个人版过滤和回归。保留开源署名、许可证和上游贡献记录。

### 上游三段版本示例（禁止用于个人版 Windows）

- 先在 `CHANGELOG.md` 顶部写好 `## X.Y.Z - YYYY-MM-DD` 一节（这一节原样成为 Release 说明），
  再跑 `node scripts/release.mjs X.Y.Z`（可先加 `--dry-run` 预览）：改 6 处版本号 → 提交 `release: vX.Y.Z` → 打 tag → 原子推送。
- 推 `v*` tag 触发 `release-assets.yml`：校验版本号 → 建草稿 Release → 构建 Windows / macOS / Linux(.deb) → 上传 `SHA256SUMS.txt`、`latest.json` → Windows、macOS 齐了自动发布，只有最新版本才标 Latest。
  Linux 不卡发布：它失败只少 .deb 这一个附件，事后补跑。
- 不要再手动 `gh release create` / 在网页上点发布；网页发布不会触发构建。补跑某个平台用
  `gh workflow run "Release assets" -f tag=vX.Y.Z -f platform=macos -f publish=true`（`platform` 可选 all / windows / macos / linux）。
- 版本号文件清单在 `scripts/release-meta.mjs` 的 `VERSION_FILES`，新增带版本号的文件要登记进去。
