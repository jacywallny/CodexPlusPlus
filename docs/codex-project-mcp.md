# Codex 项目级 MCP

管理器的 MCP 页在每行提供「全局」和「项目」。全局按钮直接启停，亮色表示这个范围已启用。项目按钮打开目录选择器，选择后可以确认将该 MCP 移到目标项目并启用。项目 MCP 的停用位于该行菜单。项目的信任由原生 Codex 管理。列表下方的「配置来源与生效详情」显示各层来源。

默认跟随 Codex 桌面当前账号。在进入页面、点击「跟随当前项目」或刷新时，优先只读查询 `.codex-global-state.sqlite` 的当前账号项目选择。仅在数据库不存在时兼容旧 JSON。根据本地项目 ID 取得项目首个根目录。旧活跃目录字段用于兼容没有项目选择字段的账号。目录不能确定时显示全局 MCP，并提示手动选目录或在 Codex 中选择后刷新。手动目录在本页独立保存，可以选择项目根目录或工作子目录。

## 配置层与来源

通过原生 app-server 的 `config/read`（`cwd`、`includeLayers`）获取生效配置和配置层。项目层从项目根到工作目录，靠近工作目录的字段优先。相同 ID 可以合并同名 TOML 表中的字段，面板显示各参与层。项目层是否启用取自原生返回值。显示的项目根由配置的根标记或原生返回的项目层辅助定位。面板可看见命令名和非敏感设置，参数、环境变量、HTTP 路径及凭据值均脱敏。

供应商模板和插件缓存声明分开显示。模板里的 MCP 不会因切换供应商而投影到全局，否则原生递归合并可能把全局的 HTTP URL 和项目的 stdio 命令合为无效配置。已明确由公共 MCP 管理页维护的条目仍由现有公共配置写入路径处理。插件面板显示已缓存插件的声明，真实注册和可用性以 Codex 的会话为准。

## 写入和回滚

供应商切换和启动重放读取现有 `CODEX_HOME/config.toml`，保留全局 MCP、项目根标记和信任设置。普通 MCP 编辑器编辑公共配置。停用保留条目。迁入项目需确认目录，点击「全局」可直接移回全局。迁移时管理器移除旧定义并启用新定义。迁入项目写入已信任项目根目录下的 `.codex/config.toml`，已有项目条目的启停写入该条目的来源文件。检测到同名配置会保留原文件。迁移源备份位于 `CODEX_HOME/backups/mcp-scope/`，同目录 `source-path.txt` 记录原位置。

## 生命周期

原生 MCP 由 Codex app-server 启动、共享和释放。配置检查仅发出 `config/read`，不会创建会话、调用 MCP 状态枚举或发出 reload。每条生效定义含稳定配置指纹，供应商模板的来源提示不参与该指纹。官方进程的 stdio 共享取决于运行时协议、协商及会话所有权。项目目录选择只改变管理器的检查范围。已有协作 MCP 的原有专用刷新路径继续运行。

### Windows 旧协议项目桥

Virtuoso 和 L-Edit 可通过受信任项目中的 stdio 声明使用项目桥。旧版服务的工具处理器在同一个进程中按 Codex 会话分别初始化。启动、共享以及最后一个引用后的释放由 Codex 原生连接池负责，管理器不需要常驻。固定 `cwd` 为项目根目录，使同一项目的子目录会话共用启动参数，不同项目保持隔离。供应商和模型切换不需要改写该声明。

在要启用的项目配置中替换已有同名 MCP 的启动设置。以下为示例，各路径使用本机绝对路径，`source` 对应含 Python 包的 `src` 目录，`state` 使用当前用户私有的 D 盘目录。保留原有 MCP ID、工具设置和服务环境，项目级配置仍留在项目中。

```toml
[mcp_servers.virtuoso]
command = 'D:\Codex++\codex-plus-plus.exe'
args = ['--codex-plus-project-mcp', 'virtuoso', 'D:\mcp\_venvs\virtuoso-mcp\Scripts\python.exe', 'D:\mcp\virtuoso-mcp\src', 'D:\virtuoso_design', 'D:\mcp\project-state']
startup_timeout_sec = 30
cwd = 'D:\virtuoso_design'
```

L-Edit 用 `ledit` 和 `ledit_mcp` 所在源码目录，项目桥只提供只读工具。两个服务需要本次适配的 `create_project_tools` 入口，运行环境使用已验证的 MCP Python SDK 1.28.1。在官方 Codex 中启用 `mcp_connection_sharing`。回滚时恢复项目原有 stdio 的 `command` 和 `args`。若项目有同名全局定义，检查 `env` 等继承字段是否符合预期。

迁移时把团队或科研专用 MCP 留在项目的 `.codex/config.toml`，通用服务器留在 `CODEX_HOME/config.toml`。从 Codex 的信任入口核准项目后，回到管理器选择该目录核对来源。如有需要长期使用的供应商模板专用 MCP，请在核对后由用户明确放入适当的全局或项目配置。

## Windows v2.9.9.25 发布验收

2026-12-12 01:01:54（Asia/Shanghai）已在个人 fork 正式发布 Windows x64。源码 `3bc1292c0667432757bb55d041b2f5f56bcb60f0`，全量构建 `48827600288`，发布 `48831205609`。发布使用同一份通过测试的 EXE，SHA-256 为 `e6a6dcb7bd44346a5e27e6de74b620efea19d5a1f89ba3be30d3a8828dcb2949`。安装包、便携包的 GitHub 资源摘要均与发布清单一致，更新源已指向 `v2.9.9.25`。

隔离 Windows 实例通过正常点击验证了全局与项目互锁、停用后解锁、取消确认、同名冲突拦截及双向迁移。回读确认保留参数与无关 TOML 项。本机正式安装和活动 Codex 保持原版本，未验证旧会话里已启动 MCP 的即时停止。

[Windows x64 Release](https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.9.9.25) · [全量构建](https://github.com/jacywallny/CodexPlusPlus/actions/runs/48827600288) · [发布运行](https://github.com/jacywallny/CodexPlusPlus/actions/runs/48831205609)

## Windows v2.9.9.26 发布验收

2026-12-12 11:45:32（Asia/Shanghai）正式发布。源码 `2c788e97df7d66af45541cc8d7647f0eb806e2ce`，全量构建 `48924714804`，发布运行 `48926692978`。已核对安装包与便携包摘要、更新元数据和隔离实测 EXE 摘要 `e9d1588f9d9bda2e4851f92d30d094f468fd14917222f17fef30e75ee5788f8d`。

隔离 Windows 实测全局按钮直接启停、全局启用时一键弹出原生目录选择器、取消选择保留原配置、全局迁入项目、在项目间迁移和一键切回全局。回读核对保留源参数及无关 TOML 配置。正式安装和正在运行的 Codex 保留原状态。

[Windows x64 Release](https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.9.9.26) · [全量构建](https://github.com/jacywallny/CodexPlusPlus/actions/runs/48924714804) · [发布运行](https://github.com/jacywallny/CodexPlusPlus/actions/runs/48926692978)

## 当前项目跟随修复

2026-12-12 12:41（Asia/Shanghai）记录。JACYWALLN 的 Windows 账号 `18127` 切到 PMUT 会话后，实时状态库中的当前账号选择对应一个有 8 个目录的项目，主目录是 `D:\PMUT_Research`，旧 JSON 仍指向 `D:\codex_cli`。即使读取 SQLite，旧 `active-workspace-roots` 字段仍指向 `D:\codex_cli`，因此以当前账号选中的本地项目为准。用真实目录调用原生 `config/read`，返回 6 项已启用 MCP，项目层的 `drawio` 和 `analog-canvas` 均启用。

在本机用隔离实例复现 v2.9.9.26 点跟随后只剩 4 个全局 MCP。修复源码 `7d2269f90b7d225cfa4b9b6cd29c2184cc93f595` 已推送 `feat/personal-project-mcp`。Windows 构建 `48931191021` 的暂存产物 `16598661657` 已校验来源与摘要，验收 EXE SHA-256 为 `b445fbcadc424cc3501409866aabe76145805d078e7265d78a18a1b89d1a7b28`。

候选版隔离点击验收通过。使用与目标机器相同的状态结构，点「跟随当前项目」后显示 4 个全局 MCP 和 2 个项目 MCP。顶部「切换项目」打开原生目录选择器并切换到手动指定目录。行内「项目」一键打开目录选择器，取消后原配置保留。全局按钮实测由亮转暗再点亮，隔离全局 TOML 写入 `enabled = false` 后恢复为 `true`，两个项目 TOML 回读一致。实时状态明确无项目时提示当前只显示全局 MCP，恢复项目选择后刷新可重新显示项目项。真实账号通过原生配置接口核验，界面和开关回归在隔离实例完成。

2026-12-12 12:55（Asia/Shanghai）复核。Windows 全量验证、打包与分发均成功，四个项目跟随与范围切换相关 Rust 用例通过。安装器产物 `16598861880`，便携产物 `16598791940`。当前为候选构建，版本资源沿用 v2.9.9.26。正式发布和在用户电脑覆盖安装属于后续步骤。

## Windows v2.9.9.27 正式发布

2026-12-12（Asia/Shanghai）按用户授权准备个人 fork Windows x64 Release。发布源码 `04c105f7a7090d7bda415a7098f85bccef6e8efd` 与已验收修复的功能代码一致，仅补版本、更新说明和验收记录。Windows 全量构建 `48933595815` 产出 `2.9.9+27`，暂存产物 `16599182886`。已核对版本资源及 EXE SHA-256 `7b6d035d3511b185dfe7d54bef5ad1995bc077a83734be29e7a21504d2ec6f6c`。

用正式版本 EXE 再次通过隔离 Windows 点击验收，包括跟随后恢复 2 个项目 MCP、保留 4 个全局 MCP、手动目录选择、行内项目选择器取消、全局启停、无法跟随时提示及刷新恢复。两个项目 TOML 的内容一致。Windows 全量测试通过后，以同一次构建运行编号启动发布工作流 `48935690330`。

2026-12-12 13:22:43（Asia/Shanghai）正式发布并标为 Latest。个人 fork `main` 与 `v2.9.9.27` 指向发布源码。公开安装包 SHA-256 为 `053ec1f08025754ce600bdaedd8aa572f42934e5da09547c37a2b0f3a62042e3`，便携 ZIP SHA-256 为 `6567e68027a48d47e4a2a02e3275e74bf79720e698178698bea952b935445252`。实际下载后校验 GitHub 资源摘要、`SHA256SUMS.txt`、`build-info.json`，便携 ZIP 内 EXE 与隔离实测 EXE 摘要一致。

稳定更新源已返回 `v2.9.9.27`，隔离运行 v2.9.9.26 的更新检查实际选中了 `CodexPlusPlus-2.9.9.27-windows-x64-setup.exe`。本次授权范围为发布，安装留待用户更新。

[Windows x64 Release](https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.9.9.27) · [全量构建](https://github.com/jacywallny/CodexPlusPlus/actions/runs/48933595815) · [发布运行](https://github.com/jacywallny/CodexPlusPlus/actions/runs/48935690330)
