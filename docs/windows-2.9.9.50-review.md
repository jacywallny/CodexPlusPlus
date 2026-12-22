# Windows 个人版 2.9.9.50 发布前核对

2026-12-23 00:24（Asia/Shanghai） · 个人 PR [#3](https://github.com/jacywallny/CodexPlusPlus/pull/3) · 代码核查至 `2fc09f022`

**结论：保留为候选。** 这份清单修正 12 月 22 日交接中“已完成全量合并”的结论。新增功能已进入候选，个人版仍有兼容缺口。在下表的发布阻塞项处理完之前，保留现行 .49，不合并、不打标签、不投放更新。旧提交产物只用于查错。

## 最初承诺与验收

| 用户要的结果 | 目前查到的证据 | 发布前还要验证 |
| --- | --- | --- |
| 整合至 2.9.16 的新增、优化和适用修复，保护 .49 个人功能 | 个人基线 `a1a27461a`，前一快照 `175f82060`，最新本次快照 `8608cd8da`。采用内容合并，不能仅用提交祖先关系证明覆盖 | 核查双边改动，给个人版关键差异补行为测试，缺少对应模块时记录不适用理由 |
| Codex 不走网关也能看用量 | `b29e77db4`。托盘「实时」「用量」按 Codex 本身的接入状态判断。AGY 独立开启不遮挡。管理器「本机记录」支持今天、近七天、本月、全部。后端 `load_local_usage_history` 读本机历史，受已有授权开关限制 | 隔离环境验证关闭记录、无数据、已开启、部分数据、切回网关和跨日。保留记录条数定义，不冒充请求数，不和网关相加，不按 Token 估算费用。历史范围可能包含此前走网关的会话 |
| 长列表能收起 | `AgyNative.tsx` 的整个「AGY 原生模型」用 details/summary，默认收起。源代码与模型测试已核 | 展开、收起、再展开，核对只读目录和可用档位。另测供应商配置中的模型选择和默认项 |
| 保护个人更新链路，发 2.9.9.50 | `1278b157a` 恢复个人更新源、四段版本映射、缓存和下载校验。版本检查和发布脚本 15 项通过 | 从 .49 检测到 .50。安装包、便携包、更新清单、哈希和标签必须对应同一验证提交 |
| 只在个人仓库处理，只验证 Windows | 当前 PR 仅在个人仓库。未运行目标模式验收，不安装到日用环境 | Windows 全量通过，包括数据测试、图像回归，再核验隔离产物。Linux 和 macOS 不调度 |
| 后续合并更快 | `scripts/audit-personal-merge.mjs` 只读比较两个方向，先标出交叉改动和旧入口。参见 [云端构建复用说明](windows-cloud-build.md) | 合并同批修复后推送一次。候选冻结再按 Windows 完整构建，发布复用同一提交的产物 |

## 小版本逐项核查

补丁范围为 2.9.15 到 2.9.16。37 个改动路径中，16 个与目标快照一致，21 个需同时保留个人修改，含版本、翻译和生成文件。下列证据能证明代码存在，运行结果另行记录。

| 场景 | 对应文件或测试 | 重点核对 |
| --- | --- | --- |
| Codex 和 Claude 的供应商模型组 | ClaudeProviders.tsx、CodexConnectionMode.tsx、model-dispatch-page.test.ts | 各自只用对应 Agent 的路由组校验 |
| 自动组顺序恢复 | GatewayPage.tsx → sync_gateway_auto_groups_to_provider_order → gateway/apply.rs，gateway_apply.rs 的 sync_auto_groups_to_provider_order_resets_orders_and_preserves_other_settings | 权重、禁用状态和个人池归属不变 |
| 新会话临时行删除 | 80-session-share.js、session-delete-runtime.test.ts | 正确定位所属主机和会话，不误删其他行 |
| WebSocket 额度恢复 | responses_websocket/tests/continuation_quota.rs | 仅首输出之前、存在其他可用候选时恢复，多个会话隔离，已输出不重复 |
| 远程客户端与网关说明 | remote_control/mod.rs、tunnel.rs、docs/remote-client-protocol.md、docs/remote-control.md、docs/local-gateway.md | 区分公网和局域网，复用 Codex 绑定，保留入口契约测试 |

## 已修复的回归和待验项

- Gemini 原生协议、AGY 专属池及安装流程的早期失败已修正。此前运行的成功步骤不覆盖后续代码。
- `64dec4538` 恢复切换供应商、重连网关、受管连接和上下文刷新时的保护。只在同一会话返回明确关闭错误时重试 thread/resume，最多四次，等待合计 1.85 秒。中止、配置变化或其他错误不重放消息。四组测试 141 通过。
- `8f80c1ed8` 恢复直连 Responses 的手动「合并历史 MCP 工具」，默认保留历史。旧 historyImageCompress 迁移为 imageCompress 的 history 模式，直连和网关分别覆盖关闭后不复活的测试。前端针对性测试 35 项与类型检查通过，Rust 测试待云端验收。
- `5d2cf5fef` 恢复旧项目 MCP 启动参数及 stdio 脚本。命令行可识别不代表管理界面完整。
- `6c454ee5e` 恢复显式启用的 HTTP 响应头等待、受限备用请求和健康路由，仍需覆盖超时、取消、工具调用和流中断边界。
- 新版用量读取仍解析 token_usage_record 和 token_count。原 token_meter.rs 文件消失本身不足以判定记录能力丢失。应按真实有效样本检验去重和本地日期范围。

### 第二轮复核（2fc09f022）

- 确认 AGY 旧模型菜单、档位还原和本地标题模块有代码但未接入。补回接入配置的菜单生成，在解析并预留内存后按 AGY 请求的菜单标记选档，保留其他生成选项。只为明确开启且匹配模板的流式标题请求提供本地结果。增加档位选择和入口回归。
- 供应商管理器原先可能在删除失败前启动登录清理。恢复池归属复核、借用登录与 AGY 直连占用检查，只有删除成功后才允许清理被删记录。三个管理页面与内嵌页面均传递归属。回归使用临时目录和模拟记录，未对日用账户执行删除或吊销。
- 前端 3,212 项通过、16 项跳过、0 失败。TypeScript 与 Vite 通过，保留大分块警告。最后补齐内嵌入口后重跑原生模型、供应商页和本机用量共 51 项通过，生成资源检查通过。源码检查和模拟测试尚不能证明 Windows 安装后行为。
- 51096699974 已通过，但提交 1278b157a 未包含这些修复。51104645657 对应 ee38bc29d，也缺少本轮修复。当前 PR 的 Windows 检查只用于回归，冻结前不再取旧包或投放更新。

## 发布阻塞项

| 优先复核的个人能力 | 已确认的差异 | 放行证据 |
| --- | --- | --- |
| 网关断流和重放边界 | gatewayTextContinuationEnabled、gatewayReplayBeforeHeaders、gatewayStreamFirstOutputTimeoutSecs、gatewayStreamBodyIdleTimeoutSecs 仍可存储，未找到对应行为完整消费路径。部分保存命令已不在注册表 | 验证每个开关从界面到实际请求，默认不额外发送，有输出或工具副作用时不重放，取消后不继续 |
| 项目 MCP 作用域和生效来源 | 旧 inspect_effective_mcp、change_codex_mcp_scope 入口及其旧测试缺失。新多 Agent 管理尚不能证明等价 | 验证全局与项目冲突、来源展示、切换和撤销，仅改目标项目 |
| 独立灰字预测和 Windows 纯 API 本地服务 | composer_prediction_relay_id、codex_api_only_local_app_server 字段未保留，现有原生预测布尔开关不能证明独立选路 | 验证旧配置升级后仍走指定供应商，关闭预测不发请求。验证纯 API 启动与退出不影响常用实例 |
| AGY 和原有桌面增强 | AGY 直连和桌面控制的底层模块仍在，管理器入口尚缺。模型档位、侧栏、预览授权和 Fast 缓存槽需要对照旧测试 | 用模拟配置确认两池隔离、直连恢复、模型档位、下拉稳定、扩展入口、预览脱敏和过期 |
| Windows 发布验证 | 旧运行 51096699974 对应 1278b157a。51101800431 对应 6c454ee5e。两者都没有后续修复 | 同一冻结提交完成全量测试和打包。核验 SHA-256、版本、安装包与便携包，隔离试用后再合并和发布 |

## 复查命令

```powershell
node scripts/audit-personal-merge.mjs a1a27461a v2.9.15 v2.9.16 2fc09f022
node scripts/assemble-provider-editing.mjs --check
node scripts/assemble-renderer-inject.mjs --check
node scripts/release-meta.mjs check v2.9.9.50
node --test scripts/tests/windows-release-push.test.mjs scripts/tests/release-meta.test.mjs
```

脚本比较已提交的 Git 对象。省略最后一个参数时读取 HEAD。传统入口检查仅覆盖 settings.rs 的公开字段名、lib.rs 两个命令模块的直接注册和 main.rs 的启动选项。检查代码目录为 crates、管理器前后端和 assets/inject。本次目标快照缺失路径 0 个，个人基线未保留原路径 44 个，其中旧测试路径 16 个。30 个旧命令注册名待映射，其中包括改用桥接的主题命令。启动参数名缺失 0 个。这些数量均为排查线索，不能换算成故障数或覆盖率。
