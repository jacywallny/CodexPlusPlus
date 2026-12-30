# Codex++ · Personal Windows Edition

[**Download for Windows x64**](https://github.com/jacywallny/CodexPlusPlus/releases/latest) · [Changelog](CHANGELOG.md) · [中文](README.md)

I maintain this personal fork of [Codex++](https://github.com/BigPizzaV3/CodexPlusPlus) to fix issues I run into using Codex and Antigravity side by side on Windows. **Each app can use its own accounts and provider pool.** I also removed promotions from the manager home screen, the providers page, and the Codex sidebar.

## Separate configurations for Codex and Antigravity

For example, Codex can use your ChatGPT subscription while Antigravity uses a Gemini API. Switching providers in Antigravity leaves your Codex sign-in alone.

If you have two Antigravity subscription accounts, you can group them with a Gemini relay in Aggregate mode. Try them in order, rotate between them, or prioritize by remaining quota.

| What you want to do | How it works in this fork |
| --- | --- |
| Give each app a different model selection | Open **Local service → Provider pool** and switch between **Codex** and **Antigravity**. Choose the providers for each pool, then set a default model for each app. |
| Try the gateway and keep your direct connection | Copy a direct provider into the pool. Editing, disabling, or removing that copy leaves the original connection intact. |
| Switch ChatGPT accounts | Manage saved accounts under **Official login → Edit** in Codex. This fork fixes a bug where old API credentials could overwrite the login when switching back to a direct ChatGPT connection. |
| Switch back from a Gemini API to a subscription | In Antigravity, open **Connection & providers** and select **Restore official subscription**. The manager checks for active tasks before switching accounts or restarting the app. |

## Everyday fixes

- **Switch reasoning levels with the slider.** Some providers list reasoning levels as separate models with suffixes like `-low` and `-high`. The Codex gateway can match the slider to a variant from the same provider, saving you a trip to the model picker.
- **Long conversations.** If the provider you specified for context compaction is unavailable, the gateway falls back to the main model. This keeps the compaction request from going to an incompatible endpoint in the shared pool.
- **Shorter sidebar titles.** The built-in `compact-session-title` extension tidies up titles after the first turn and keeps manual edits. It works locally by default. Optional AI summaries make an extra model call, with duplicate requests filtered out across windows.
- **Close the window and keep the gateway running.** Click × to send the manager to the Windows system tray. It remembers its size and position and moves back on screen if you unplug a monitor. Select **Quit** in the tray menu to exit completely.

## Installation and updates

Get the Windows x64 installer (`-setup.exe`) or portable archive (`.zip`) from [this fork’s releases](https://github.com/jacywallny/CodexPlusPlus/releases). The app checks this repository for updates by default. In `X.Y.Z.N`, the first three numbers identify the upstream version and the last is this fork’s revision.

Open **Connection & providers** for the app you want to use. Choose **Direct** for a single account or API. For multiple providers, set up the provider pool first, then select **Aggregate**. Restart Antigravity when prompted after changing its connection mode.

[Per-model context windows](docs/model-window-overrides.md) · [Session index repair](docs/session-index-repair.md) · [Loading hidden conversation history](docs/history-turn-recovery.md) (in Chinese)

## Credits and license

Thanks to [BigPizzaV3](https://github.com/BigPizzaV3/CodexPlusPlus) and [all upstream contributors](https://github.com/BigPizzaV3/CodexPlusPlus/graphs/contributors). I maintain this Windows edition independently. See the [upstream README](https://github.com/BigPizzaV3/CodexPlusPlus/blob/main/README_EN.md) for general features and downloads for other platforms.

Copyright (C) 2026 BigPizzaV3

CodexPlusPlus is licensed under the [GNU Affero General Public License v3.0](LICENSE), SPDX identifier `AGPL-3.0-only`. Modified versions that are distributed or offered to users over a network must provide the corresponding source code as required by AGPLv3.

The license covers CodexPlusPlus code only. It does not grant rights to OpenAI, ChatGPT, Codex, Anthropic, Claude, xAI, or Grok trademarks, application assets, or other third-party content.
