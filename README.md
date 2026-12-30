# Codex++ · Windows 个人版

[**下载 Windows x64 版**](https://github.com/jacywallny/CodexPlusPlus/releases/latest) · [更新日志](CHANGELOG.md) · [English](README_EN.md)

这是我基于 [Codex++](https://github.com/BigPizzaV3/CodexPlusPlus) 维护的 Windows 个人版。我主要做了两项定制，**让 Codex 和 Antigravity 分别管理供应商**，并**移除管理器首页、供应商页和 Codex 侧栏的推广**。此外，我也在这里修复日常切换账号、处理长对话和使用多显示器时遇到的问题。

## Codex 和 Antigravity 各用各的配置

比如，Codex 可以用 ChatGPT 订阅直连，Antigravity 单独走 Gemini API。给 Antigravity 换供应商时，Codex 仍用原来的账号。

如果你有两个 Antigravity 订阅账号，还可以在聚合模式下选「两个官方账号 + 一个中转」，把它们和一个 Gemini 中转组成模型组，按需选择「依次」「轮换」或「额度优先」。

| 想做什么 | 在个人版里怎么做 |
| --- | --- |
| 给两个应用选不同的模型 | 在「本地服务 → 供应商池」切换 Codex 和 Antigravity，为每个应用选择供应商并设置各自的默认模型。 |
| 试用网关，保留原来的直连 | 把直连配置复制到供应商池。编辑、停用或删除池里的副本，都不会改动原来的直连配置。 |
| 切换 ChatGPT 账号 | 在 Codex 的「官方登录 → 编辑」里管理多个账号。修复了切回官方直连后，旧 API 凭据覆盖登录状态的问题。 |
| 从 Gemini API 切回订阅 | 在 Antigravity 的「连接与供应商」里选「恢复官方订阅」。切换账号或重启前，管理器会先检查是否有任务在运行。 |

## 日常使用中的几个改进

- **用滑杆切换思考强度。** 如果同一家供应商把不同强度列成 `-low`、`-high` 等独立模型，Codex 网关可以按滑杆选择匹配的档位，省去手动切模型的步骤。
- **长对话压缩有备用方案。** 为压缩模型指定的供应商不可用时，网关会回退到主模型，避免把请求发给公共池里同名但不支持压缩的接口。
- **在侧栏里更容易找到旧对话。** 内置的「简洁会话标题」默认在首轮结束后用本地规则精简标题，保留你手动改过的名字。开启 AI 概括会额外调用模型，多窗口下会对同一会话的起名请求去重。
- **关掉窗口，网关继续运行。** 点右上角的 × 就能把管理器收进系统托盘。下次打开时会恢复窗口位置和大小，拔掉外接显示器后也会回到可见区域。要完全退出，在托盘菜单选「退出程序」。

## 安装与更新

从[个人版 Releases](https://github.com/jacywallny/CodexPlusPlus/releases) 下载 Windows x64 安装包（`-setup.exe`）或便携包（`.zip`）。应用默认从本仓库检查更新。版本号采用 `X.Y.Z.N`，前三段对应上游版本，最后一段是个人版修订号。

首次使用时，打开对应应用的「连接与供应商」。只用一个账号或 API 时选「直连」，需要多家供应商时先配置供应商池，再选「聚合」。切换 Antigravity 的连接方式后，请按提示重启 Antigravity。

[按模型设置上下文窗口](docs/model-window-overrides.md) · [修复会话索引](docs/session-index-repair.md) · [找回未显示的历史消息](docs/history-turn-recovery.md)

## 致谢与许可

感谢 [BigPizzaV3](https://github.com/BigPizzaV3/CodexPlusPlus) 和[所有上游贡献者](https://github.com/BigPizzaV3/CodexPlusPlus/graphs/contributors)。通用功能介绍和其他平台的下载见[上游 README](https://github.com/BigPizzaV3/CodexPlusPlus#readme)。

Copyright © 2026 BigPizzaV3 · [AGPL-3.0-only](LICENSE)

CodexPlusPlus 的修改与分发、通过网络提供修改后版本的源代码义务，以 [GNU AGPL v3.0](LICENSE) 为准。许可证覆盖本项目自身代码，第三方素材遵循各自声明。许可证不授予 OpenAI、ChatGPT、Codex、Anthropic、Claude、xAI、Grok 等商标或应用资源的权利。
