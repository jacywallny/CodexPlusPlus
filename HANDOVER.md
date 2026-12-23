# HANDOVER — CodexPlusPlus

## Active Work

### 2026-12-23 13:46 个人版 .51 Antigravity 侧栏排版已发布

- 按用户参考图将侧栏标题调整为「Agent 增强」，增加接入 Agent 快捷入口；Codex 与 Antigravity 同级，AGY 原生账号与供应商池收进 Antigravity 子导航。原页面和全局搜索入口保留，Codex 启动恢复页未改名。
- 个人 PR [#4](https://github.com/jacywallny/CodexPlusPlus/pull/4) 已合入。功能提交 `58ec344991cbf556ab3b5dab602fa2e1148bdf22`，main 合并提交 `910e2926aefc5364e65bae8112b2e8ec3ac7e2c6`。前端全量 3281 通过、16 跳过；TypeScript 检查、Vite 构建、版本一致性及 5 项版本脚本测试通过。Vite 有既有的大分块提示。
- Windows-only 全量构建运行 [51249087814](https://github.com/jacywallny/CodexPlusPlus/actions/runs/51249087814) 成功，Rust 测试未筛选。Linux 和 macOS 作业跳过。PR 检查运行 [51249055059](https://github.com/jacywallny/CodexPlusPlus/actions/runs/51249055059) 重跑成功。产物构建信息、提交 SHA、版本、空测试筛选和 EXE/安装包摘要均已核对。
- 个人 Windows x64 正式版 [v2.9.9.51](https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.9.9.51) 于 2026-12-23 13:45（Asia/Shanghai）发布并成为 Latest。发布运行 `51258779307` 复用前述已验证 EXE，产物 `build-info.json` 指向功能提交和构建运行。公开安装包 SHA-256：`b04a38ae632a969f7bc14fb138c767a1f156feb697ee267179ca9046682a1bd0`；便携 ZIP：`404e42ccc42d7bc7a0aa9ec1c5b8f7f9f1e46ea090a08d06f52b082ca04a4144`。已下载公开安装包和 ZIP 并与 `SHA256SUMS.txt` 核对一致。
- 本轮未安装或启动日用版本，未进行目标模式验收，也未在本机运行 Rust 构建或测试。GitHub Actions 提示部分 action 正迁移 Node.js 24，此提示未阻断构建和发布。

### 2026-12-22 个人优化全量接入
- 2026-12-23 10:29（Asia/Shanghai）个人 PR #3 修复管理器同步与断流回归断言后，271a64823 的 Windows 包 51222545370 在隔离环境验证本机用量、授权拦截及断流上限。检查发现 AGY 两页缺少导航，已补侧栏和全局搜索入口并验证 58 项相关测试。该包仅留作验证记录。按[发布核对清单](docs/windows-2.9.9.50-review.md)重新跑 Windows 全量、图像和隔离验证，待来源与校验全部一致后发布。
- 2026-12-23 09:35（Asia/Shanghai）个人 PR #3 代码至 defb511f5。见[核对清单第三轮](docs/windows-2.9.9.50-review.md)。按需求扩至稳定快照 41b791bd1，保持 2.9.9.50 和 Windows 范围。吸收纯 API 内存模式、会话与额度恢复、图片、同步等改动，接回个人 MCP、预测、AGY 与断流设置。补充更新空档和正常退出防误报。前端全量 3280 通过、16 跳过，另 89 项通过。旧构建 51217658839 不含最后改动，仅作排错。等待最终 SHA 全量、图像回归和打包，核验产物后再快进个人 main 并复用包发布。未修改日用安装或登录配置。


- 2026-12-23 00:24（Asia/Shanghai）第二轮复核至 2fc09f022，见[发布前核对清单](docs/windows-2.9.9.50-review.md)。恢复 AGY 档位投影、请求选档与本地标题。删除供应商时锁内复核池归属和使用状态，成功后才清理对应登录。前端全量 3212 通过、16 跳过，类型和 Vite 通过（大分块警告），补齐内嵌页面后 51 项通过，注入资源一致。旧 51096699974 虽已通过但不能发布。跟踪个人 PR #3 最新提交 Windows 检查；流控制、项目 MCP、独立预测、纯 API 启动和 AGY 直连仍是发布阻塞项。保留 .49，未发布、未安装。

- 2026-12-23 00:05（Asia/Shanghai）重新核对个人版 .49、2.9.15 和 2.9.16。以[发布前核对清单](docs/windows-2.9.9.50-review.md)修正下文“已完成全量合并”的范围。PR #3 保持候选，禁止把旧包作为 .50 发布。新增只读对比脚本 scripts/audit-personal-merge.mjs，确认两项旧设置缺口和 16 个旧测试路径变动，不能视为 16 个故障。
- 补齐托盘 Codex 非网关用量、本机记录与网关分开、旧项目 MCP 启动参数、部分 HTTP 等待和路由保护。64dec4538 恢复同一会话关闭时有限恢复，141 项针对性测试及前端 3210 项通过，16 跳过。8f80c1ed8 补回 MCP 历史手动兼容和历史截图迁移，35 项针对性测试通过，类型、两项注入资源、版本和发布脚本 15 项通过。未改日用环境。
- 阻塞及后续：先跟踪新提交 Windows 验证。逐个补证网关流控制和设置、项目 MCP、独立预测、纯 API 启动、AGY 直连和旧增强。旧运行 51096699974、51101800431 均不包含本批修复。通过同一冻结提交的 Windows 测试、打包及隔离验证后才允许个人仓库合并和发布。

- 2026-12-22 23:31（Asia/Shanghai）个人 PR #3。排查发现 9241493e9 未保留个人更新地址和四段版本转换，运行 51095345542 不用于发版。恢复正式版与预览版更新地址、主程序公开版本映射、发布快进脚本及其测试。新下载和已缓存安装包均须匹配同标签个人发布清单；补齐四段版本清理回归。发布脚本本机 15 项通过。

- 2026-12-22 23:25（Asia/Shanghai）Windows 运行 51089137161（75936331）核心单测 3600 通过、20 忽略，前轮 3 个 Gemini 问题已通过。集成测试 2511 通过、7 失败、30 忽略，日志作业 157754255739。已按专属池准备 AGY 夹具、同步插件导航测试的推广开关、校验复用的 Windows 打包流程和显式 x64 架构、补充更新清单的架构顺序保护，非 Windows 作业只核对触发条件。插件导航和适配器本地 45 项通过。待同一提交 Windows 全量验证、产物核验和个人仓库发布。

- 2026-12-22 18:13（Asia/Shanghai）在隔离工作树 `C:/Users/jacywalln/.codex/worktrees/codexpp-upstream-2914-absorb-1222/CodexPlusPlus` 接续，分支 `codex/personal-absorb-20261222`。个人版基线 `a1a27461abc0f054c45a711341beec99e58501e0`，目标发布快照 `175f82060f9b3ad9ba594b827603cbbe1f2d0ef6`。
- 已完成全量合并，包括 AGY 原生账号与模型页接入、专属供应商池归属隔离、登录新建和重登写入归属、仅重排本池，以及个人配置、界面和扩展兼容；注入清单与生成资源检查通过。
- 前端全量 3205 项，3189 通过、16 跳过、0 失败；TypeScript 检查与 Vite 生产构建通过。构建仅有既有的大 chunk 警告。
- 本机 `release-meta.mjs check 2.9.15` 原先不能识别 CRLF `Cargo.lock`，已修正并加入 LF/CRLF 双回归测试，2 项通过。`npm audit --omit=dev` 为 0 个漏洞；开发依赖完整审计显示 8 项告警，基线与候选锁文件对应版本相同，未在本轮扩大依赖升级范围，完整 CI 将通过 `npm ci` 再确认。
- 目标发布版本按用户指定为 2.9.9.50。个人分支先前提交 `6cadc71907b5115cf5954851d9929f1d7c00ecfa` 的 Windows-only Actions `51082803753` 中，前端、Native Fast、TypeScript 和 Vite 阶段通过；`codex-plus-core` 单测为 3597 通过、3 失败、20 忽略，失败用例是 `gemini_native_sse_and_json`、`gemini_native_tiers_images_and_keys`、`gemini_native_tool_signature_round_trip`。Windows 构建作业成功，但因 Rust 测试作业失败，交付作业跳过；Linux/macOS 作业跳过。
- 2026-12-22 22:57（Asia/Shanghai）修复并推送个人分支提交 `529c788b789ed2afacf86896aff71be7de26d35d`。`gemini_native::finish` 改为校验 Code Assist 解码器记录的 Gemini `finishReason`；`aggregate_catalog::build_member_catalog` 在 GeminiNative 目录生成前接入 `apply_catalog_tiers`，补齐 AGY 模型窗口和档位元数据。下一步是对该提交运行 Windows-only 全量验证与打包；未运行本机 Rust 构建或测试。
- 用户已明确取消目标模式验收。本轮不启动隔离桌面，不读取真实 AGY 账户或登录数据。仍需在推送个人候选后完成完整 Windows Actions、回读构建产物和版本元数据，再创建个人 PR 并发布。
- 后续提速采用一次最终候选 Windows 全量验证与打包，并让发布流程复用同一成功运行的产物；目标模式不再纳入验收步骤。最终合入提交若与候选 SHA 不同，发布应以最终提交对应的完整 Windows 构建为准。
### v2.9.9.8 官方 v2.9.2/v2.9.3 Windows 修复

- 2026-12-03（Asia/Shanghai）在独立工作树 `D:/github/CodexPlusPlus-upstream-2998` 的 `fix/upstream-293-windows` 开发，以灰字候选 `677af822` 为基线，保留个人版 Fast、直连列表和灰字资源分包适配。
- 已移植或按个人版适配 #3390、#3391、#3398、#3368、#3409、#3401、#3380、#3388、#3395、#3371。#3403 吸收独立采集生命周期、日志追加时间、长响应 ID 和有界日志全行读取，保留个人版现行历史归属和竞争核验。
- 用户授权仅推送个人仓库候选分支并运行 Windows 验证和打包。正式安装、正式发版和真实历史删除不在当前验证范围内。

### 本机官方对话的独立灰字预测

- 2026-12-02（Asia/Shanghai）以个人版 v2.9.9.6 的 `50aaf63b` 为基线，在 `feat/independent-composer-predictions` 增加独立灰字供应商。用户保留 Pro 主对话，预测从已保存的纯 API 或混合 API 档案中手动选择，使用该档案的默认模型和后端认证，默认仍走原有预测路径。
- 新路径仅处理本机官方对话刚完成的回合。独立请求取这一轮的用户文字和最终回复，限制输入大小，切到历史聊天只读取本次进程已有的预测结果。沿用 Codex 的灰字和 Tab 草稿交互。
- 用户已授权推送个人公开仓库的独立测试分支并运行 Windows Actions。测试包括页面设置写回、重复事件去重、远端排除、过时预测丢弃和模拟 API 请求。正式安装、真实第三方 API 和原生输入框验收状态需在候选构建后核实。
- 2026-12-02 23:40（Asia/Shanghai）候选提交 `4de6aa99`，Windows 验证与打包 [46915888390](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46915888390) 运行中。前端全量 2368 通过、16 跳过，TypeScript 和预测专项通过。已在本机安装版资产中定位并解析 4 个补丁分块。用同版 app-server 和回环 SSE 生成合成回合后，`thread/turns/list` 的一轮分页确实返回用户文字与 `final_answer`。
- 隔离 Windows 基线确认原安装 v2.9.9.6 不提供独立预测路由。验收脚本在 `D:/codex_cli/.tmp/composer-prediction-windows-smoke.mjs`，仅使用独立状态目录和调试端口。用户选择在模拟通过后用合成文字额外试发一次 NaNLab，凭据只在进程内读取。
- `4de6aa99` 的 Windows 候选安装包来自运行 `46915888390`，已验证提交 SHA 与归档内校验和。安装包 SHA-256 为 `a4f7a913fb8bda3289c5920722e984d613bca327ef609b1c22ff3ad0c14aa523`，候选 EXE 为 `79e9c4bbb57aa24c1b11907c82d6f0db90448b68441828e577e773db280813b0`。临时产物目录 `C:/Users/jacywalln/AppData/Local/Temp/codex-prediction-build-46915888390`。
- 编译产物的隔离桌面桥接实测命中原生预测补丁，模拟 Responses 上游收到且仅收到一次请求，清空供应商后请求被拒绝，官方主档案和 Codex 配置一致。随后只向 NaNLab 试发一次合成回合，`gpt-6.1-sol` 返回有效建议。真实账号凭据未拷入隔离目录。正式实例仍为官方档案，本任务未变更其设置和安装。
- Windows 运行 `46915888390` 已完成，验证、打包、交付均成功。Rust core 单测 2715 通过、16 忽略，集成测试 2113 通过、28 忽略，data 测试 397 + 145 通过。测试分支无新 release 或 tag。
- 2026-12-03（Asia/Shanghai）同一候选完成原生输入框验收。隔离官方档案使用回环主对话 WebSocket 和独立预测 Responses 模拟接口，一轮合成对话生成一条独立预测。确认原生灰字可见，按 Tab 后仍是输入框草稿，原主对话请求计数在按键前后均为 2，预测请求计数为 1。NaNLab 实测和灰字界面验收各自使用合成数据，未在用户的现行 Pro 会话中启用。
- v2.9.9.7 发布前发现本机商店版 Codex 已升级为 `26.1123.12889.0`。在该版复现 `asar-scan-failed`，主对话正常、独立预测未发请求。原因是网页资源从 `app.asar` 拆到同目录的 `webview.asar`。预测扫描已适配两种布局，主进程资源定位继续使用 `app.asar`。发布前须重新完成 Windows 全量构建和新版实机验收。

### v2.9.9.6 所有本机模型显示 Fast

- 2026-12-02（Asia/Shanghai），在个人仓库 v2.9.9.5 基线上复用「原生 Fast 强制解锁」开关。Codex++ 管理的模型目录在生成及启动时补齐 Fast，关闭后恢复原始档位。首版界面补丁赶不上启动查询，已改为目录写入。NaNLab 订阅直测 6.1 Sol 和 6.2 Sol 的 `priority` 请求完成后均报告 `default`。网关继续用原始能力数据选路。
- 个人仓库 [v2.9.9.6 Windows x64](https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.9.9.6) 已公开发布并标记为 Latest。标签指向 `2b6c1441`，[Windows 全量验证 46866858738](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46866858738) 与 [发布 46870741073](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46870741073) 均成功。公开附件均通过 SHA-256 核验，便携包 EXE 与实测 EXE 一致。安装包 SHA-256 为 `77f367e2090b6699f6d4324d27e1b0bb567ec39c792e5ab7f63023fdc6734352`。
- 使用已发布的 EXE 启动隔离桌面，确认 GPT‑6.2 Sol 显示原生闪电，三条测试模型目录均有 Fast。截图与结果在 `D:/codex_cli/tmp/codexplus-all-fast-20261202/target/fast-desktop-5Taveo`。此项实测仅验证客户端显示，正式运行实例未升级。

### Codex 直连列表精简

- 2026-12-02（Asia/Shanghai）用户确认隐藏直连页底部重复的网关专用供应商。改动在 `fix/codex-direct-provider-list`，底部「需 Codex++ 本地服务 / 管理」行移除，专用供应商仍可在供应商池管理。聚合模式和现有供应商配置的行为保留。
- TypeScript 和前端全量通过，2368 项通过、16 项跳过。当前正式安装已核对为 v2.9.9.3，这次界面调整尚未打包。

### v2.9.9.1 网关供应商启用入口

- 2026-12-01 23:18（Asia/Shanghai）。基于本机安装的个人版 v2.9.9.1（`5cab4b7f`）在 `D:/github/CodexPlusPlus-provider-switch-2991` 的 `fix/gateway-provider-switch-2991` 分支修复。Agent 页的绿色开关此前只写 Agent 排除名单，全局关闭的供应商继续无法调度。新版为全局关闭的行提供「全局启用」，复用已存在的网关启用命令，并在「本地服务」增加「供应商池」页签。
- TypeScript 检查和前端全量测试完成，2368 项通过、16 项跳过、0 项失败。已在当前安装版确认「首页 → 常用 → 供应商池」可到全局开关，未切换任何供应商。
- 2026-12-01（Asia/Shanghai）用户确认发布个人版 Windows x64。另一轮发布已占用 v2.9.9.2，供应商修复改用 v2.9.9.3，从个人 main `b444dd9b` 接续并保留自定义会话输入建议修复（`11e8f340`）。官方 main 在 v2.9.1 后新增的 `f14c28d8` 只改赞助链接，沿用个人版去推广策略。
- v2.9.9.3 的标签与个人 main 指向 `fbf02c42428fa36a2f6a324cb14b2a4615bbb43c`，Windows 全量验证与打包 `46680364278` 成功。隔离运行在 v2.9.9.1 复现开关为开而供应商全局为关，并在候选产物验证「全局启用」及「供应商池」关闭均写盘，Agent 排除名单保留。
- 2026-12-01 23:55:44（Asia/Shanghai）发布运行 `46684517673` 公开发布 v2.9.9.3 Windows x64 并设为 Latest。便携包来源 EXE SHA-256 为 `a06817a63c6870dac2ea4b56687dce4a0cebeaff9fe5807f884f76d6a356f02f`。隔离的 v2.9.9.1 管理器「检查更新」选择正确的 v2.9.9.3 Windows x64 安装包。本机正式安装仍为 v2.9.9.1。
- 2026-12-02（Asia/Shanghai）核对五件公开附件的 GitHub SHA-256、更新源、安装包版本资源，以及便携包 EXE 与隔离实测产物的一致性。正式安装包 SHA-256 为 `f3a9ad82b8b051cbeec98952e349973134dd657e9caaabf1c977c26d39c9672c`。

### Windows x64 个人版 v2.9.8 · 直连登录和额度

- 2026-12-01 18:46:55（Asia/Shanghai）[v2.9.8 Windows x64](https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.9.8) 公开发布并设为 Latest。发布运行 `46629593207` 复用已验证的云端 EXE，标签指向 `cb2282eb`。公开附件五份均匹配 GitHub SHA-256，便携包内 EXE 与原构建一致。正式安装包 SHA-256 为 `cc138fc19d2f52878fc3c42be41787ea235d529ebb38eac7ffc5206d4a482051`，`latest.json` 指向个人仓库的 2.9.8 安装包。用户将实测桌面发送。
- 2026-12-01（Asia/Shanghai）修复纯 API 直连同时保留 ChatGPT 登录时的配置与发送限制。登录选择同步到当前有效的供应商配置，第三方 bearer 保持不变。常规增强根据实际生效的第三方连接判断是否解除订阅额度对发送的限制。
- 个人提交 `cb2282eb91b6ff76b1405f06e39c1890d81e2970` 的 [Windows 全量构建 46621832852](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46621832852) 已通过测试、打包和交付。EXE SHA-256 为 `45de4b45ac26e46e4682fe3ae919916477de5bd22d0ebc445502a14ff54701dd`，安装包为 `193cd0c606fed0aba94de2f864d4bf5967930a8e6745235bdf361f3bd9bee13d`。本地校验副本在 `D:/codex_cli/tmp/codexplus-direct-auth-20261201/dist/cloud-46621832852`。
- 云端产物隔离验证 NaNLab 登录、取消登录、供应商 Key 保留，以及 `gpt-6.2-astra` 实际响应完成。模拟 ChatGPT 额度已用 100%，验证发布版额度策略保留原读数并允许第三方 API 发送。结果在 `D:/codex_cli/tmp/codexplus-direct-validation-ojNuo8/result.json`。按用户要求仅请求 NaNLab。
- 独立桌面实例接入时的增强注入达到 90 秒启动预算，发送按钮端到端实测未完成。失败证据在 `D:/codex_cli/tmp/codexplus-direct-validation-pXrNnP/result.json`。本次验收使用云端构建，正式运行实例未替换。

### Windows x64 个人版 v2.9.7

- 2026-12-01（Asia/Shanghai）用户确认将另一台电脑的重启修复与官方 v2.9.1 的 Windows 适用改动一起发版，并升级版本号。截图给出的 `24f846b4` 已由合并提交 `8bd0a626` 纳入，GitHub 比较确认是个人 `main` 的祖先。
- 另一台机器的隔离验收记录比较了旧版 90.8 秒等待，以及修复后的同端口 0.08 秒和不同端口 0.72 秒。验收覆盖旧挂载取消、断开和端口重绑。管理器整个窗口未响应的根因仍待确认。
- 2026-12-01 17:11:27（Asia/Shanghai）已公开发布 [v2.9.7 Windows x64](https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.9.7) 且 API 确认为 Latest。标签精确指向 `13bf020ce09205dc9bf67fe877e00158ee17478e`，同一提交已正常推进个人 main。
- [全量 Windows 云构建 46609926971](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46609926971) 和 [正式发布 46613615764](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46613615764) 均通过。Rust 全量为 5643 通过、0 失败、47 忽略，重启取消旧注入回归通过。前端 2377 通过、2 跳过，Native Fast 27 项通过。六处版本文件、主 EXE 和安装包的产品版本均为 2.9.7。
- 正式五个附件已下载并逐一匹配 GitHub digest。安装包 SHA-256 为 `42a8321321a8f997a3b187bc549b86862cf13b621e466e2ece74bd840f731332`，便携 ZIP 为 `0974c9f5ebf4929c84efeb4317c5863e4e448475e4bb65ee13173b4dfbcf6975`，两者均与 `SHA256SUMS.txt` 一致。ZIP 里的 EXE SHA-256 `9539291463bb6f14f930204f9a19cd4573ac2ced91c6b235b258622a71da694d` 与全量构建和 `build-info.json` 一致。
- 隔离启动验证新版的 Agent 显隐、模型组顺序和 Node 显式路径。隔离的旧 v2.9.6.4 管理器调用「检查更新」读到 v2.9.7，并选择正确的 Windows x64 安装包。本机正式安装仍登记为 v2.9.6.4。流程参考 `D:/note/work-notes/07-🛠-软件工具/编程与构建/Codex++ Windows云端构建工作流.md`。

### 官方 v2.9.1 的 Windows 适用改动

- 2026-12-01（Asia/Shanghai）以个人 v2.9.6.4 的 `3579c8f0` 为基线，核对官方 `b237064` 发布条目。开发工作树 `D:/github/CodexPlusPlus-windows-291`，分支 `fix/windows-upstream-291`。
- 已移植或适配 #3314、#3318、#3319、#3355、#3220、#3365、#3362/#3366、#3353、#3292、#3299、#3330、#3338、#3356，以及 #3336 的当前候选退避、长 Retry-After、额度和鉴权终止、冷却检查。#3340 补自建组独立持久排序及同名重建的会话固定隔离。#3332/#3337 复用已有管理器供应商行的排序和读数，补 Claude 直连行及 Codex 内置页的订阅读数。用量查询边界和后台阻塞优化一并吸收。
- 已有 #3345、#3325/#3350、#3342、#3357、#3359/#3364 和 #3333。#3324 官方左栏布局不存在于个人版网格。#3358、#3343/#3322、#3323 的自动引用触发路径也不存在。#3363 上游按原生终态 ID 的索引机制与个人版不同，个人版保留已验证的严格延迟计数归因，不纳入同会话路由猜测；不主张覆盖上游所有长延迟场景。macOS、Linux 与本机 x64 不使用的 ARM64 打包不纳入。
- 补丁版 Claude Desktop 的 Windows Node 能力原先只查 PATH。对照 #3354 及 #3291，加入绝对路径 `CODEX_PLUS_NODE` 和 nvm-windows 已选版本等常见安装位置，继续以 WebSocket 和 fetch 的运行检查判定兼容。
- 云构建走个人仓库 Windows workflow。旧 GLM 图片压缩测试现在分别验证自建端点的完整 JPEG data URL 和智谱官方端点的裸 base64。壁纸集成测试保留原有视口和媒体约束，并验证更新后的 Blob 生命周期及仅限原生底部渐变的局部遮罩。
- Windows 壁纸专测 [候选 46598857319](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46598857319) 152 项通过、1 项失败，新增的会话输入框和底部遮挡断言通过。原版 `3579c8f0` [对照 46599395369](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46599395369) 在同版 Edge 上复现同一全帧 SVG 边缘断言：14 个像素、最大通道误差 7，出现的视口宽度不同。未放宽像素断言。
- Windows 候选 [46601727846](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46601727846) 的核心库 2708 项通过，EXE 和 NSIS 安装包已编译且校验 SHA-256。隔离 WebView2 实测 Agent 显隐写盘，以及自建组重排保持成员权重和启停、拒绝过时排序。后一轮修正壁纸集成用例里剩余的旧 Blob 断言。
- 个人 main 并行新增启动取消修复至 `24f846b4`，已保留在合并提交 `8bd0a626`。最终源代码为 `ea8537244796e410c35cded662621d57e452df59`。Windows x64 [GitHub Actions 46606636405](https://github.com/jacywallny/CodexPlusPlus/actions/runs/46606636405) 验证、打包、交付三个作业均通过，无测试筛选。前端 2377 通过、2 跳过，另有 27 项 Native Fast 通过。Rust 核心单测 2709 项、核心集成 2111 项、数据测试 397 + 145 项通过。
- 最终 EXE SHA-256 为 `2aa5168f8a456cef222fd2f124da70e2a00875f4a8942495a1782bfb8c4072dd`，NSIS 安装包 `CodexPlusPlus-2.9.6.4-windows-x64-setup.exe` 的 SHA-256 为 `57fe753b09dbd95e12e817b2611a1bcba5173e1517655bd0e54c840c44498400`。Actions 安装包产物 ID `15467735289`。临时验证目录 `C:/Users/jacywalln/AppData/Local/Temp/codexpp-291-artifact-46606636405-e12eb8777e9c488cabceb763af0621f8/staging`。
- Windows 隔离启动实测 Agent 显隐写盘、自建组重排保留权重和停用状态、拒绝过期排序。PATH 无 Node 时，旧候选忽略 `CODEX_PLUS_NODE` 并返回 `nodeAvailable=false`。最终 EXE 的 `CODEX_PLUS_NODE` 和 `NVM_SYMLINK` 分别指向 Node 24 的两次实测均返回 `true`。本轮没有创建 Release 或标签，本机正式安装仍为个人 v2.9.6.4，EXE SHA-256 前缀 `e58e6b85`。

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
