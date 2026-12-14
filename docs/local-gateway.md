# 本地网关模式

两种模式完全独立、可以随时切换：

- **直连模式**（原来的方式）：每个 Agent 有自己的供应商列表（Codex、Claude、Grok 各管各的），切换时直接改写 Agent 的配置文件。
- **网关模式**：网关集中管理供应商和模型组，Codex 与 Antigravity 分池使用。Agent 的配置指向 Codex++ 本地 helper，
  请求在网关里按模型名选供应商。

网关供应商和路由数据存在 `<状态目录>/gateway.json`。从直连模式「导入」时复制一份供应商配置，之后分别维护。

## 能做什么

- **供应商池**：内置厂商预设（复用 `presets.ts`，另加 Anthropic、xAI、Ollama、LM Studio）、自定义地址，
  或从直连模式的 Codex / Claude / Grok 供应商复制。官方登录账号不能复制：refresh token 每用一次就换新，
  刷新结果只写回原来那一条，复制会让两边互相把对方刷失效，订阅账号需要在网关里单独登录（待做）。
- **按模型名路由**：裸模型名发给池里提供它的供应商，多家时按池顺序依次尝试；`<供应商 id>/<模型>` 只发给那一家；
  `group/<组 id>` 按组展开；多家都有的裸模型名按它的自动组展开。
- **Claude Code 用任意协议的上游**：Anthropic Messages 请求在网关里转成 Responses，
  再复用现有代理链路发往 Chat / Responses / Anthropic 上游；上游本身是 Anthropic 协议时原样转发。
- **多 Key 轮换**：供应商填多个 Key（每行一个）时逐个展开成候选。429 冷却该 Key（按 Retry-After），
  额度耗尽冷却更久，401 停用到 Key 被改掉，连续 5xx 熔断供应商 60 秒；400/413/422 不切换。
  默认「会话粘性」，同一会话固定一个 Key，保护上游 prompt cache。
- **组**：网关自己的组，在「路由」页新建（Agent 里以 `group/<id>` 选）。成员是池里的模型（`<供应商 id>/<模型>` 或裸模型名）、别的组（可嵌套，
  出现环会跳过），或带 `*` 的通配符（按 `<供应商 id>/<模型>` 或模型名匹配池里现有的模型，上游新增的自动算进来）。
  Agent 把组当一个模型来选。
  - 模式：依次、轮换、按权重、额度优先（订阅账号剩余额度多的先试，没有数据的其次，用完的最后）、
    速度优先（按最近成功请求的平均首包耗时，没测过的先试一次）、手动（只发给选中的那个成员，失败也不换）。
  - 隐藏成员：组里的模型不再单独出现在 Agent 的模型列表里，只能通过组来选（直接写名字仍能用）。
- **自动组**：池里多家都有的模型自动成一个组（`route::auto_groups`，默认开，「自动建组」总开关）。成员是每家固定的那份
  `<供应商 id>/<模型>`，按池顺序；Agent 选不带供应商的模型名时走它。改过的设置（模式、会话固定、隐藏成员、手动选中、
  隐藏整个自动组）存在 gateway.json 的 `autoGroups`（键是小写模型名），没改过的不落盘、跟着池子变。
  - 会话固定：记住每个会话上次是哪个上游回答的，下次先试它，保住上游提示词缓存。缓存期内固定（默认，10 分钟）、
    整个会话固定、不固定。记录只在内存（`route::remember_answer`）。
- **从直连模式迁移**：供应商池「添加供应商 → 导入…」（池空时总览和供应商池顶部直接给入口）多选、一次导入：
  直连 Codex / Claude Code / Grok 的供应商、OpenCode 保存的 Key 复制进池（已导入的跳过）；
  聚合供应商搬成「成员进池 + 同名模型组」（故障转移 → 依次，按会话轮换 → 轮换 + 整个会话固定，
  按请求轮换 → 轮换 + 不固定，加权 → 按权重；按模型聚合不建组），模型路由规则没有对应功能、会在结果里列出；
  官方登录账号不能复制，列表里直接「去登录」。命令 `import_gateway_providers`，聚合转换见 `apply::import_codex_aggregate`。
- **订阅额度**：ChatGPT 订阅账号读每次响应的 `x-codex-*` 头，并每 10 分钟查 `wham/usage`；Copilot 查
  `copilot_internal/user` 的本月高级请求。只在内存（`gateway::quota`），供应商池的账号行显示剩余比例和各窗口重置时间。

## 通用 Agent

Codex / Claude Code / Grok 之外的 Agent 由规格表接入（`gateway/agents/`，`catalog_*.rs` 各一批）：每条规格写明怎么
探测本机装了、主配置文件在哪、接入时往配置里写什么（供应商统一叫 `codexplus`，地址是 `/gw/<id>`，Key 是这个 Agent
的网关 token）。写入只在内存文档上改（JSON 容忍注释、TOML、YAML 按顶层键、`.env`、整份文件），由框架统一落盘：
接入前把每个文件的原文和改到的键存到 `backups/agent-<id>-before-gateway.json`，断开时只把这些键改回去；
配置里找不到 `/gw/<id>` 时算被别的工具改掉。网关对通用 Agent 同时接受 Chat Completions、Responses、
Anthropic Messages 与 Gemini（`/v1beta/models/<模型>:streamGenerateContent`，Key 可放 `x-goog-api-key` 或 `?key=`）。

只能用环境变量、数据库或运行中的本地 API 配置的应用（Claude Science、Cursor Private Inference、NewMax、
OpenHanako、Alma、Cindy、AionUi、Lody），以及不支持自定义地址的（Cursor CLI、Devin CLI）没有接入。

## 结构

```
Claude Code ──POST /gw/claude/v1/messages──┐
Grok ─────────POST /gw/grok/v1/responses───┤  helper（常驻，默认 127.0.0.1:57321）
                                           │
                     gateway::server ──────┤ 鉴权（每个 Agent 一个本地 token）
                     gateway::route  ──────┤ 绑定 → 模型 → 候选（供应商 × Key）
                     gateway::pipeline ────┤ 逐个尝试；分类失败、冷却、切换
                                           │
             Anthropic 上游：原样转发 ◄────┤
             其它上游：protocol_proxy（ForcedRelay）◄─ Responses 中间格式
                                           │
             Responses SSE ──anthropic_outbound──► Anthropic SSE（Claude）
                           └─────────────────────► 原样（Grok）
```

- 状态文件：`<状态目录>/gateway.json`（接入设置、token、选项、供应商池、模型组），新建时权限 0600。
- Codex：开启时在直连模式的供应商列表里放一个托管供应商 `codex-plus-gateway`（地址 `/gw/codex/v1`，Responses），
  用直连模式自己的切换流程写进 `~/.codex`（回填、冲突检测、模型目录照旧）；关闭时切回开启前的供应商并删掉托管供应商。
  被网关接管时，Codex 供应商页里别的供应商不能直接选（前端按钮置灰，后端 `switch_relay_profile` 也会拦下），
  要先「断开并还原」；断开后「Codex++ 网关」那一项还在时，选回它等于重新接入。
  Codex 用 ChatGPT 账号登录着时，托管供应商带 openai 会话身份（`model_provider = "openai"`，传输在
  `[model_providers.custom]`）：Codex 保留官方登录（会话、额度、远程控制照旧），`openai_base_url` 指向本地代理，
  本地代理这一跳转给网关、不另记请求日志。Codex 自己没登录、池里有网关登录的 ChatGPT 账号时，接入时把它
  「借给」Codex：token 写进 Codex 的 auth.json，网关里标记 `codex_plus_lent_to_codex`；借出期间同一账号以 Codex
  那份为准，网关刷新后也写回 auth.json（始终一条 token 链，不会互相刷失效）。断开时把最新一代收回 gateway.json、
  从 auth.json 拿掉登录；删除借出的账号前也会先收回。都没有时才是普通自定义供应商。启动时若登录状态与
  托管供应商的身份不一致会重写一次。
  实时配置被别的工具改过、与直连模式的记录对不上时，接入前把 `config.toml` / `auth.json` 原样存到
  `backups/codex-before-gateway.json`（0600），不往上一个供应商回填；断开时切回原供应商后原样写回。改完设置会通知主窗口重新读取，避免旧设置整份写回。
- Claude Code：开启时写入托管供应商 `codex-plus-gateway`（`ANTHROPIC_BASE_URL` 指向网关），
  复用「关键字段」切换逻辑，hooks / permissions 等用户键不动；关闭时切回开启前的供应商。
- Grok：写入一个指向网关的 Responses 供应商；关闭时重新应用 Grok 页当前选中的供应商。
- Codex++ 不再提供 Claude Code / Grok 的供应商配置页：不接入网关时，它们照自己的配置文件直连；「断开并还原」恢复接入前的配置。

## Codex HTTP 流式响应头等待

同一次请求的网关排队和候选切换共用响应头总预算。每个候选能等到自己的期限或请求总期限，以先到者为准。
成功收到 HTTP 响应头后，SSE 进入独立的响应体阶段。

`<状态目录>/settings.json` 支持两个可选项，单位均为秒。

- `gatewayProviderStreamHeaderTimeoutSecs` 按网关供应商 ID 覆盖响应头等待。未指定的供应商沿用 `upstreamStreamHeaderTimeoutSecs`，默认 120 秒。
- `gatewayStreamHeaderBudgetSecs` 限制一次请求用于取得响应头的总时间。默认取 240 秒和全局响应头等待设置中的较大值。
- `gatewayStreamFirstOutputTimeoutSecs` 从收到响应头起计时，等待可解析的正文、推理、拒答或工具输出。可按需启用，默认关闭。
- `gatewayStreamBodyIdleTimeoutSecs` 限制等待下一段 SSE 响应体的时间。心跳会保持传输活跃。可按需启用，默认关闭。
- 「路由」页「自动建组」旁的「自动组熔断」默认关闭，对应 `gatewayStreamHealthRoutingEnabled`。开启后，Codex 原生 HTTP Responses 自动组按供应商和模型做健康调度。连续两次健康类失败后冷却 30 秒，随后允许一条符合路由条件的新请求探测，收到 `response.completed` 才恢复。客户端取消、普通业务错误和路由总预算耗尽为中性结果。显式供应商、自建组和依赖原上游响应 ID 或条目引用的请求沿用原有路由。

Codex HTTP 流式对话的连接尚未建立时，网关尝试可用候选。最后一个候选仍无法连接时返回 HTTP 503，让 Codex 原生重连。断线时如果上游可能已经收到请求，默认返回终止错误，避免重复提交。可在「网关设置 → 流式响应」开启「允许响应头前断连后重发」（`gatewayReplayBeforeHeaders`），由 Codex 在原有重试预算内重连并再次提交。重发可能产生额外用量。

响应头超时仍沿用响应头总预算和备用模型规则。上游重定向也会终止请求，供应商地址需配置为 API 的最终地址。明确的限流或服务不可用响应仍按原有规则处理。

原生 Responses HTTP 流在完成前意外断开时，网关保留已交付的完整事件，并返回带明确信息的失败事件，阻止 Codex 自动重发。恢复工作前可先检查已经收到的输出和工具执行状态。供应商须提供可读取的原响应和事件游标，才能支持原流的断点续读。
在 `codex-plus.log` 中可用 `requestId` 关联每次 `gateway.http_upstream_attempt`、候选失败记录和 `request-log.jsonl`，区分网关排队（`queueWaitMs`）、等待上游响应头、等待首个输出和流中断。排队耗尽总预算时记录 `gateway.http_header_budget_exhausted`，会注明等待阶段。
每个原生 HTTP Responses 候选的 `gateway.http_stream_outcome` 记录状态、HTTP 协议版本、响应头、首字节、首个模型输出、有无探测名额和终态。启用健康调度时，「速度优先」用完整结束请求的首输出样本。
启用健康调度或响应体计时的请求直接转发原生 SSE，流内过载会明确终止当前请求。原有 HTTP 状态分类和上游建连重试仍生效。
沿用兼容预读的请求，以预读数据交给转发层的时点记录首字节和首输出。

## 接入方式

Agent 打开「接入」后，该 Agent 可用的供应商模型和模型组会出现在自己的模型列表里
（Grok 写进 `config.toml` 的模型列表，Claude Code 通过 opus / sonnet / haiku 档位映射）。每个 Agent 可在「挑选」里
排除某些供应商。池或模型组变化后自动重写开着的 Agent 配置。

## 界面

「本地网关」页分四个标签：

- **智能体**：已接入的 Agent 在上，「未设置」的在下。每行：图标、名字和本机 CLI 版本、状态、档位 / 模型入口、模型下拉、接入开关。
  模型下拉顶部是「默认（不经 Codex++）」和「断开 Codex++（还原配置）」，左侧可切到全部 / 收藏 / 某个供应商；
  未接入时选一个模型即接入。池里的模型之后是一组 Agent 自带的模型，标「直连，不经 Codex++」（`gateway/own_models.rs`）：
  Codex 列断开后会回到的直连供应商的模型（官方登录读 `models_cache.json`，记为 OpenAI；聚合供应商列它发布给 Codex 的模型目录；别的供应商读它的模型列表），
  Claude Code 列 opus / sonnet / haiku 等别名（直连 Anthropic，或用户自己配的 `ANTHROPIC_BASE_URL`）。
  选中 = 断开并还原，再把模型写进 Agent 自己的配置（Codex `config.toml` 根上的 `model`，Claude Code `settings.json`
  的 `model`，供应商写了 `ANTHROPIC_MODEL` 时一起改）；接入着时先确认。托盘面板的下拉同样列出。
  展开后的「自带模型」开关可以不列这一组（存在 gateway.json 的 `hideOwnModels`），Agent 现在用着的那个照样显示。展开后逐行显示：在 Agent 里怎么切模型、模型列表（可挑选供应商）、Claude 档位、其它选项、
  改动的配置文件（可在访达中查看）和「断开并还原」。
- **供应商**：网关池里的供应商一行一个，可拖动排序、开关、展开看模型和 Key 状态、编辑、删除；下面是「添加供应商」目录：
  订阅、供应商（厂商 API）、中转、本机四组内置预设，「导入…」从直连模式复制。
- **供应商池「按模型」**：供应商 × 模型矩阵，每个模型一行、每家供应商一列，带各家当前状态和平均耗时；点列头回到列表展开那一家。
- **路由**：「我的组」和「自动组」两段卡片。自动组支持拖动成员排序，也可聚焦拖柄后用空格键和方向键调整。修改成员权重后按回车或点保存，权重在「按权重」模式生效。每行右侧开关只影响该成员参与当前组，保存后对下一次请求生效。整个自动组的开关仍控制裸模型名是否使用这组配置。
- **总览「最近请求」**：每个 Agent 最近一次请求，点开逐条说明这次怎么走的（计划、每次尝试、谁回答）。
  数据来自 `gateway::activity`（只在内存，重启清零）。
- **会话**：Codex（现有会话库）、Claude Code（`~/.claude/projects/*/*.jsonl`）、Grok（`~/.grok/sessions/session_search.sqlite`）
  的本地会话放在一起，按 Agent 筛选、搜索，一键在终端执行 Agent 自己的恢复命令。只读。
- **用量**：请求结束时按「日期 × Agent × 供应商 × 模型」累加到 `<状态目录>/gateway-usage.json`（不受请求日志裁剪影响）；
  显示 token / 缓存读取 / 推理 / 调用、按天柱状图、按供应商 / 模型 / Agent 明细。供应商填了每百万 token 价格才估算费用；
  余额只查有公开接口的 DeepSeek、Kimi / Moonshot、OpenRouter、SiliconFlow。
- **网关**：监听地址、各 Agent 的接入地址与 token、多 Key 轮换方式、退出时恢复直连、托盘快捷面板开关。

托盘快捷面板（默认开）：左键点托盘图标弹出，能给各 Agent 换模型、看最近的请求；右键仍是原菜单、双击打开主窗口。
关掉开关时托盘恢复原来的点击行为。

## 代理设置（新旧两套）

- **新旧共用**（「网关 → 网关设置」末尾「本地服务与请求避震」）：本地服务状态、请求体上限、请求避震。网关与旧版
  本地协议代理跑在同一个本地服务里，这些设置对两套同时生效；Claude Code 经网关的请求也走请求避震。
- **旧版专用**（Codex「旧版代理设置」）：目录外模型映射（接入网关的 Agent 用网关自己的规则：没有的模型改写成主模型）、
  旧版供应商的独立代理。Codex 被网关接管时这页的旧版专用内容隐藏。
- **网关供应商的独立代理**：编辑供应商时的「代理」一栏，存在 gateway.json 的 `proxy` 字段；载入时放进
  `RelayProfile.gateway_proxy`，发请求时只用它（`relay_proxy::proxy_for_relay`），不按 id 查旧版代理表——
  两套的供应商 id 各自独立，按 id 查会误用同名旧版供应商的代理。

## 被别的工具接管

开着网关的 Agent，每次读网关状态时都会检查它的配置还指不指向网关（`gateway/drift.rs`）：
- Codex：`model_provider` 为 openai 时看 `openai_base_url` 是否指向本地代理，否则看该供应商的 `base_url` 是否是 `/gw/codex`；
- Claude Code：`settings.json` 的 `env.ANTHROPIC_BASE_URL` 是否是 `/gw/claude`；
- Grok：`config.toml` 里是否还有 `/gw/grok`。

被改掉时 Agent 卡片不再显示「已接入」，改成「配置被 X 改了，Agent 现在不经过 Codex++」并给「重新接入」；
能按地址或文件名认出 CC Switch（`:15721`、`cc-switch-*`）。窗口回到前台时会静默重读。

## 订阅登录

- **ChatGPT**：在网关里走与 Codex CLI 相同的浏览器 PKCE 登录（本机 1455 端口接回调）。token 只存在 gateway.json，
  凭据带 `codex_plus_gateway` 标记，刷新结果写回网关、不采纳 Codex 的 live 登录——与 Codex 自己的登录是两次独立的登录。
- **ChatGPT API**：OpenAI 给本机开源应用开放的「用 ChatGPT 登录」。首次登录以 `dynamic_agent_client` 注册，回调带回
  OpenAI 签发的 client_id（每个账号各存一份），本机标识 `urn:uuid:` 存在状态目录的 `chatgpt-api-host`。授权范围必须包含
  `chatgpt.tokens.use.direct`，否则账号不符合条件。请求直接发 `api.openai.com/v1/responses`，保留 Agent 自己的指令；
  去掉接口不收的字段（采样参数、`previous_response_id` 等）和 OpenAI 托管工具，`system` 改 `developer`，`store:false`、
  只流式（非流式客户端由网关拼回完整响应）。用量与 ChatGPT 本身共享 5 小时额度，超出时按额度用尽冷却。
  删除供应商时会让 OpenAI 吊销它的 refresh token。与上面的 ChatGPT（Codex 订阅）是两种独立的登录。
- **GitHub Copilot**：GitHub 设备码登录（VS Code Copilot 的 OAuth App），用 GitHub token 换 Copilot 的短期 token
  （约 30 分钟），请求前快过期时自动换新并写回 gateway.json；Chat Completions 协议，带 VS Code Copilot Chat 的请求头。
- **SuperGrok**：auth.x.ai 浏览器 PKCE 登录（Grok CLI 的公开客户端），推理走订阅额度的 `cli-chat-proxy.grok.com/v1`
  （Responses 协议，带 Grok CLI 的客户端标识头，版本号被 xAI 提高时会回 426，需要跟着改）；access token 快过期时用
  refresh token 换新。部分 SuperGrok 账号会被 xAI 的白名单拒绝（403），这时只能用 API Key。
- 账号类凭据都带 `codex_plus_account` / `codex_plus_gateway` 标记，与各 Agent 自己的登录互不影响。
- 不接入：Claude 订阅（Anthropic 条款只允许官方客户端使用订阅凭据，且不做绕过其第三方流量识别的处理）。
- **OpenCode Go / Zen**（预设，用 OpenCode 控制台的 Key；也可在「导入…」里用 `opencode auth login` 保存在
  `~/.local/share/opencode/auth.json` 的 Key）：同一个网关里每个模型只在一种协议上提供，网关按 models.dev 目录（与价格表
  共用的缓存）逐个模型切换协议和地址——GPT / Grok / Muse 走 Responses，Claude、MiniMax、部分 Qwen 走 Anthropic，
  其余走 Chat；目录里没有的按模型名推断。每个请求带 `x-opencode-session`（按对话保持不变，缺了上游回 400）。
  Gemini 模型只走 Google 接口、免费模型只对 OpenCode 自己开放，都不列出。
- **私有接口订阅**（`gateway/subscriptions/`）：Cursor、Kiro、Zed、Command Code、Devin、Factory、
  Gemini Code Assist、Antigravity。每家实现 `Subscription`（登录、刷新、列模型、发对话），在池里是一个普通的
  Chat Completions 供应商：请求前地址指到 helper 的 `/sub/<供应商 id>/v1`，适配入口读 gateway.json 里的凭据、
  快过期时刷新并写回，再按各家协议（protobuf、AWS 事件流、Code Assist、各家 JSON）发出去，答复统一转成
  Chat SSE；失败按状态码回给管道（401 停用到重新登录、429 冷却）。登录方式按家而定：浏览器、验证码、导入本机
  官方客户端的登录、粘贴凭据。Gemini Code Assist 只支持 Standard / Enterprise（需要 Google Cloud 项目 id，
  可在粘贴框里填）；Antigravity 账号有被 Google 停用的风险。
- 国内厂商的编码套餐（Qoder、WorkBuddy、ZCode、Xiaomi MiMo 等）不内置。
- 除 ChatGPT API 外，以上登录都是冒用官方客户端身份调用未公开的接口，可能随时失效，也有账号被限制的风险。

## 限制

- 网关只在 Codex++ 运行时可用。可在「本地网关 → 网关」标签打开「退出时恢复直连」。
- 上游是 OpenAI 协议时，Anthropic 独有能力会有损失：`cache_control` 被忽略、
  服务端工具（web_search 等）只有原生 Responses 上游支持、PDF 附件取决于上游、
  思考块签名由网关隧道保存（`cpxgw1.` 前缀），换回 Anthropic 上游时会被剔除。
- ChatGPT 订阅作为 Claude Code 的上游依赖官方后端对请求的限制，需自行评估。

## 代码位置

| 模块 | 说明 |
|---|---|
| `crates/codex-plus-core/src/gateway/` | 网关全部逻辑 |
| `protocol_proxy.rs` 的 `ForcedRelay` | 让代理只发往网关指定的上游 |
| `launcher.rs` 的 `SseSink` / `ProxyOpener` | 复用 Responses 归一化链路 |
| `apps/codex-plus-manager/src-tauri/src/gateway_commands.rs` | 管理器命令 |
| `apps/codex-plus-manager/src/GatewayPage.tsx` | 「本地网关」页 |

测试：`tests/gateway_e2e.rs`（真实 helper + 模拟上游）、`tests/gateway_apply.rs`、
`tests/gateway_forced_relay.rs`，以及各模块内单元测试。
## Codex 与 Antigravity 分池

网关总览保留全部供应商。两个连接页、托盘和请求转发使用各自的供应商池。官方账号优先按登录类型识别，Codex 导入项归 Codex，NaNLab AGY 预设归 Antigravity。没有明确来源的 Gemini 原生中转归 Antigravity，Responses 和 Chat Completions 中转归 Codex。供应商名称和模型重名都不会决定归属。

旧记录和原始排序保留。系统在运行时限制路由，原来的手动排除仍然有效。显式指定另一池的供应商会报错。旧混合组只在当前池内展开，当前池没有可用成员时停用该组。若旧的默认供应商属于另一池，请在当前连接页重新选定可用模型。

## Antigravity 连接与供应商

在「Antigravity → 连接与供应商」选择「网关」或「直连」。切回直连先预览并还原接入前的配置。直连页可恢复 AGY 原生登录，Google 换号仍在 AGY 内退出后重新登录。Windows 顶栏可启动或重启 AGY。重启仅请求当前用户的桌面主窗口正常退出，若驻留托盘请手动完全退出。CLI 需另开进程。

选择 Gemini 原生 API 直连时，AGY 的 gateway 字段直接指向供应商。确认后把选中的单个 API Key 写入本机 AGY 配置。更换 Key、模型或地址后需要重新应用。支持 HTTPS 根地址和 /v1beta，本机回环可用 HTTP。AGY 分档模型使用真实上游 ID。独立代理、自定义请求头、协议转换、轮换、聚合和本地标题需要网关。

网关页可添加多个 Antigravity 订阅账号并为新会话选择默认账号与模型。需要分别授权，使用前阅读订阅登录页的风险提示。该操作不替换桌面 Google 登录态。旧会话可能继续使用原模型。

直连要求供应商接受 AGY 本身的认证与模型格式。Windows 2.40.0 在回环实测中以 Bearer 认证，将配置中的 `gemini-4-neon-medium` 发送为 `gemini-4-neon` 和 `thinkingLevel=MEDIUM`。若供应商需要 `x-goog-api-key` 或完整的档位后缀，请使用网关。

在「网关 → 模型组」的「两个官方账号 + 一个中转」中，依次为两个不同的 AGY 订阅账号和一个 Gemini 原生中转选模型。三个成员按供应商 ID 固定，即使模型同名也能分开。新组默认依次故障转移，可选择轮换或额度优先。保存后再点「设为默认模型」应用到 AGY。此组仅使用 AGY 池的成员，不会自动替换其他 Agent 的默认模型。

## Antigravity 本地生成会话标题

在管理器的「Antigravity → 连接与供应商」打开「本地生成会话标题」。默认关闭，修改后下一次请求生效。该选项只作用于已接入网关的 AGY，不影响直连或其他 Agent。

开启后，网关按首条消息的第一行提取最多 24 个字符，去掉常见的口语开头，保留任务动作和主题。标题请求匹配时直接返回本地结果，正文仍然会发送给所选供应商。标题可能出现在侧栏，请避免在消息中填写密钥。

当前匹配 Antigravity Desktop 2.40.0 已验证的流式标题模板。校验系统指令的 SHA-256、客户端标记、生成参数及单条纯文本结构。思考参数只接受 Neon Medium 的 `includeThoughts=true, thinkingBudget=4096` 和混合模型组的 `includeThoughts=false, thinkingBudget=0` 两种完整组合。包含工具、附件、历史或未知顶层字段的请求按原流程处理。客户端升级改变模板后会继续请求上游。诊断日志的 `gateway.agy_local_title` 表示本地命中，不记录标题内容。
