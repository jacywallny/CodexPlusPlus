# Codex++ Windows 云端构建复用说明

本文记录如何在 `jacywallny/CodexPlusPlus` 使用 GitHub Actions 构建 Windows 成品，适用于只验证云端编译、不改动本机安装的场景。

## 个人版默认使用 JACY 直接发布

Windows 个人版由自己的 JACY 实体机通过局域网接收源码、本地编译、测试和打包。控制台和 JACY 只比较上传速度，选中哪台上传都使用 JACY 生成的同一批文件。GitHub 托管源码并发布正式附件。个人仓推送 main、推送版本标签和每周定时任务不再自动编译。外部 PR 的托管检查保留，云端构建和依赖预热仍可手动调度。下文旧版本的自动构建流程仅作历史记录。

在已提交开发改动的仓库根目录执行。一次只对 JACY 的同一个工作目录发起一个命令。下面的命令按需分开使用，示意版本号替换成实际新版本。

1. 测试程序用 `node scripts/jacy-dev.mjs build --pull --fast`。保留 `--fast` 兼容入口，和正式发布同用 `cargo build --release --locked -p codex-plus-manager --bin codex-plus-plus`、`target\release` 及增量缓存。拉回位置仍为 `dist/jacy-dev/codex-plus-plus.exe`，正在使用该文件时不要覆盖。
2. 需要提前做完整回归时，用 `node scripts/jacy-dev.mjs verify`。它会在 JACY 核对提交、准备前端资源和验证前后端，不打包或上传。已执行 `node scripts/jacy-dev.mjs test --profile jacy-ci --workspace --status-level fail` 的干净提交也可单独复用 Rust 结果。手写日志、单包和筛选测试不作为全量通过依据。
3. 更新 `CHANGELOG.md`，按仓库原流程执行 `node scripts/release.mjs X.Y.Z.N`。不要预推标签。用户确认发布后执行 `node scripts/jacy-dev.mjs release vX.Y.Z.N`。默认自动核对测试记录、补跑缺项，与正式编译并行。任何一项失败、工作区污染、提交漂移或 EXE 版本不符都会阻止打包和上传。发布后核对 GitHub 附件和清单。
4. 前端与 Rust 各自记录最近的全量成功结果，有效期 24 小时，复用不会续期。须为当前提交或其祖先，工具链指纹相同，Git 内容仅允许更新日志及同一三段版本内由发版脚本精确重现的应用版本变化。变更依赖、Cargo 版本、源码、测试、脚本等均重新验证。脚本升级后的首次使用没有旧记录，需要完整验证。
5. 用 `verify --fresh-tests` 或 `release vX.Y.Z.N --fresh-tests` 强制全量重测。旧的 `--skip-tests` 与 `--skip-frontend-tests` 会提示改用核验记录，缺记录时正常测试。`--changed-tests` 是显式的局部回归选项，局部结果不写入全量通过记录。版本一致性检查、前端资源校验、正式编译和打包不依赖测试记录跳过。
6. `build-info.json` 的 `validation` 给出各项测试是否复用、来源提交、时间及本次编译耗时。并行阶段的实际用时查看日志中的 `parallel`，不能把各任务时长相加。JACY 上的记录位于 `E:\codexpp-preflight\target\jacy-tested-{frontend,rust}.json`。仅需 GitHub Actions 审计时参阅下文的混合方案。

### JACY 失败回归和 Release 专项

`jacy-ci` 仍使用 8 个测试线程，其中 `codex-plus-data` 最多占 3 个。大样本串行，普通数据测试另排一队，最多同时运行 2 项。等批量测试结束后，再逐项独占执行刷新闸门和子进程句柄测试，减少其他测试对线程调度的影响。33 MiB 双向帧测试仍独占全部线程，排到最后执行。默认档和 `cargo test` 回退仍串行运行数据包。测试筛选、用例内部并发、超时、样本量和进程树互斥规则保持不变。

某一阶段失败时，脚本等其他任务结束，复查提交和工作区，再分别保存已完成的前端、Rust 全量通过记录。工作区有变化时不写入新的通过记录。任一失败都会阻止本次验收和交付。修复环境问题后重跑原命令即可复用仍有效的记录，编译和 Release 专项仍按原参数执行。修改源码后照常重新验证。需要两边都重跑时加 `--fresh-tests`。

构建和测试同一提交时，优先用一条命令，避免另开 SSH 同步到同一工作区。以下命令都不会打包、测速或发布。使用已提交的干净工作树，主仓还有其他开发改动时可在独立工作树执行。

| 需求 | 命令 |
|---|---|
| 全量验收，同时构建正式优化档 EXE 并拉回 | `node scripts/jacy-dev.mjs verify --pull` |
| 在上述流程中加入加加队列的优化版专项 | `node scripts/jacy-dev.mjs verify --pull --release-test=remote_control::jiajia::tests::input_queue_` |
| 空闲时只预编译 core 的 Release 单测程序 | `node scripts/jacy-dev.mjs warm-release-tests` |
| 常规验收期间预热，暂时不跑专项 | `node scripts/jacy-dev.mjs verify --warm-release-tests` |

`--build` 只在 JACY 生成并检查 EXE。`--pull` 包含这一步，全部通过后才拉回。`--release-test=` 接受 Rust 用例名或模块子串，可重复指定，自动合并到同一次 `cargo test --release --locked -p codex-plus-core --lib`。每个筛选条件至少要有一个通过的用例。与预热同时指定时直接编译并运行一次。单独预热使用相同目标加 `--no-run`，不产生测试通过记录。首次编译仍有成本，后续由 Cargo 判断可复用的产物。EXE 和专项串行使用同一 release 目录，均可与常规回归重叠。默认不会为普通构建额外编译测试程序。

全量 nextest 失败时，JACY 在 `target/jacy-failed-rust.json` 中随进度保存最多 256 个失败用例名。24 小时内对同工具链、同提交或其后续提交再次全测时，先构建一次工作区测试程序，按确切用例名回归。仍有失败就提前停止。通过后用同一批程序执行不带用例筛选的 jacy-ci 全量回归。已移除的用例不会挡住全量回归，任何专项都不能充当全量通过记录。`--fresh-tests` 仍要求全测。清单过期、缺失、格式异常、工具链变化或使用 cargo test 回退时照常测试。单包和手工过滤的测试不参与这套调度。

### JACY 调试缓存自动清理

JACY 计划任务 `CodexPP-Idle-Debug-Cache` 每天当地时间 03:40 以已登录的 jacywalln 普通权限运行，低优先级，不唤醒电脑。错过计划时间后允许补跑，同一时刻只运行一个实例。它独立于构建、上传和发布脚本，不会同步或切换源码。

- 仅处理 `E:\codexpp-preflight\target\debug` 下的旧编译目录。每次逻辑文件总量不超过 20 GiB。保留当前源码版本和最近两个不同的三段版本，四段修订号归入相同的三段版本。至少要有三组可核验的个人仓打包记录。
- 只选最后写入已超过 14 天、且早于倒数第三个基础版本最后一次打包的目录。对 `build` 只处理本项目的包，须从 Cargo 的 `.d` 文件读到明确旧版本。对没有版本号的 `incremental` 按上述时间边界筛选，并额外保留每个目标最新的两个目录。
- 遇到 Rust 构建、打包、上传、Runner 任务或最近一小时内更新的构建目录及回执时跳过。重新检查候选和 Cargo 锁，再将目录移出活跃路径。若发生异常，先检查日志和 `target\.retired-*` 隔离目录，再决定如何恢复。未完成的隔离操作会暂停后续自动清理。
- 不自动清理 `release`、历史 `fast-release`、第三方依赖、工具链、验收记录、发布附件或 Runner 工作区。磁盘实际释放量会受硬链接影响。

在 JACY 上用 `D:\Python312\python.exe -I -B -S E:\codexpp-preflight\cache-maintenance\jacy_cache_prune.py` 只读预览。任务日志为同目录的 `history.jsonl`。暂停用 `Disable-ScheduledTask -TaskName CodexPP-Idle-Debug-Cache`，恢复用 `Enable-ScheduledTask -TaskName CodexPP-Idle-Debug-Cache`。

实现见 [清理脚本](../scripts/jacy_cache_prune.py)、[安装脚本](../scripts/Install-JacyCachePrune.ps1) 和 [保护条件测试](../scripts/tests/test_jacy_cache_prune.py)。首次部署可在 JACY 从同一份源码运行安装脚本，或从控制台通过 `Invoke-WindowsSshScript.ps1` 将安装脚本作为 `-ScriptFile`，清理脚本作为 `-PayloadFile` 传递。安装器不覆盖内容不同的已有文件。

### 每次发版实测 GitHub 上传线路

正式发版须获得用户授权。普通 `build`、`test`、`verify` 不联网测速。`probe-upload` 只上传随机文件到本次专用非公开测速草稿，命令不会同步源码、上传软件包、创建正式版本或推送标签。独立测速需要相应授权。

- `node scripts/jacy-dev.mjs probe-upload` 复用正式上传选线流程。先向 GitHub 上传 1 MiB 随机样本，测本机和 JACY 的直连、各自代理和最多两个本机隔离节点。每台机器用自己的 GitHub CLI 登录。每个样本核验文件名、字节数、状态和 SHA-256，最多两条上传并行。
- 两机都有成功线路时，比较最快线路同机双传与两台各自最快线路分流。两组默认每路 2 MiB。只有 ZIP 已就绪、两机最佳线路初筛均达到 2 Mbps 且领先方至少快 20% 时，两组才缩至每路 1 MiB。单机或仅安装包任务不做双流对照。
- 每组取两件中较长的上传请求耗时。这样选线可以排除 SSH 启动和草稿查询耗时，日志仍保留含这些开销的全程时间。分流至少节省 10% 才采用，分流复测中更快的一路传 ZIP，另一路传安装包。同机复测失败而分流通过时采用分流。两组均失败时排除参与复测的两条线路。
- `node scripts/jacy-dev.mjs probe-upload --split-compare` 做四轮固定对照。按 JACY 代理双传、控制台直连与 JACY 代理分流、再次分流、再双传的顺序，各传两件 2 MiB。以两组各 8 MiB 的累计实际耗时为准。任何样本缺失或无效时不计算提速。
- `node scripts/jacy-dev.mjs probe-upload --compare` 用于较长的单线路对比。原四路和最多六个隔离节点各上传 1 MiB，前三复测 5 MiB，前二反序再测 5 MiB，最后两种策略各传 8 MiB。测速会占用上传带宽和代理流量，样本结果无法保证正式大包的速度。
- 两机代理默认各自的 `127.0.0.1:7897`，可分别用 `LOCAL_UPLOAD_PROXY_PORT`、`JACY_UPLOAD_PROXY_PORT` 调整。直连只清除子进程代理变量并设置 `NO_PROXY=*`，透明代理或 VPN 仍可能影响结果。`--local-upload` 和 `--jacy-upload` 限制上传主机，二者互斥。
- Windows 控制台可使用本机已有的 Python、PyYAML 与 Mihomo 隔离测速。只读现有节点，按回环端口分别绑定，独立工作目录，通过标准输入传配置。无需切换日用节点、修改系统代理或重启常驻进程。隔离进程退出时收回其子进程。未发现依赖或可用节点时仍测原有线路。`CODEXPP_UPLOAD_NODES=0` 仅关闭额外节点候选。
- 两台机器共用一份随机命名的 `codexpp-route-probe-*` 草稿。清理前核对 ID、随机名、未公开状态、附件归属，清理后核对 404。不能确认清理时停止正式上传。断网或强制关闭时只按该次日志里的确切名称复查，不操作其他草稿或标签。

### 压缩、传输和中断恢复

- 正式构建与测速同时开始。默认 NSIS 使用 LZMA，便携 ZIP 保留原格式。可用 `--fast-compress` 选择 zlib，`--setup-only` 默认使用 zlib，显式 `--lzma` 可覆盖。前后端验证、正式编译及 EXE 版本核对通过后才允许打包。ZIP 就绪、哈希一致且测速草稿清理成功后，可向正式版本的非公开草稿提前上传 ZIP。公开前仍须确认安装包、构建记录、校验文件、更新清单及所有回执。
- 上传进度来自本次 gh 子进程的读取计数，成功以 GitHub 回执为准。读数仍在增长时，速度低于短测结果也继续传输。每件只允许首次尝试主动换线一次。曾观测到递增且读数达到 256 KiB、进度不足 70%、连续 150 秒读数完全不变，才考虑换线。缺测、计数回退或采样间隔超过 12 秒时重置判断。
- 主动换线还要求下一条线路通过并发复测。取初筛与对应复测的较低单流速率，按六折估算整件重传时间，加 15 秒准备时间后须小于 20 分钟。单次上传仍有 20 分钟硬超时。实际失败后可用其他初筛通过的线路补传，每件合计最多尝试三次。每次重试前先回读同一草稿，仅重传仍缺的整件附件。遇同名冲突、摘要不一致、遗留 starter 状态或草稿身份异常时保留现场并停止。
- 发版状态保存在执行发版的工作树 `dist/jacy-release/<tag>/` 下，包括 `pack-session.json`、`upload-routes.json` 和 `upload-state.json`。保留该工作树及 JACY 的 `E:\codexpp-preflight\release\<tag>\`。先查正式标签、草稿和版本状态。已公开时只核验，不重复执行。需要恢复仍在授权范围内的同一版时，在原工作树以原参数追加 `--resume`。不要附加强制复测参数。
- 恢复时复查提交、模式、构建批次和原件摘要。记录完整时复用；ZIP 完成后若 NSIS 中断，仅在原始验证记录、EXE、ZIP 和安装脚本均可核实时补打安装包。不能核实时保留原件。缓存下载先写临时文件，核对后再归位，原有不匹配文件留作备份。
- 草稿正文暂含本次唯一标识，创建响应丢失时须核对该标识，不能只看版本号。转正前再次校验远端 main、标签和全部附件，转正时使用原更新说明。若公开回执丢失，先回读同一版本。该流程不接管旧脚本留下的无标识草稿。

## Windows 并行构建与验收

个人仓 main 的 Windows 全量手动调度默认走四路并行。GitHub 第一台 Windows 运行器执行除数据包以外的完整 Rust 回归。第二台独立执行全部 codex-plus-data 测试，仍使用单线程以隔离内存预算。第三台执行前端和原生脚本回归、浏览器检查器校验、TypeScript 检查及 Rust 工作区全目标检查。第一台和第三台分别构建所需的前端资源。JACY 复用 E 盘缓存，编译同一提交、离线实测并直接上传。四个任务均须成功。其他平台和筛选测试保持云端默认，PR 和普通推送不调度 JACY。

```powershell
node scripts/confirm-windows-hybrid.mjs --start-jacy
if ($LASTEXITCODE) { throw '先核对已调度的运行号和状态' }
```

手动界面的默认值为 `platform=windows`、`runner=auto`、`jacy_acceptance=auto`。只有选择传回本机时才显式指定 `runner=hybrid` 和 `jacy_acceptance=false`，在冻结后执行下方本机实测。若任何必要任务失败、跳过或取消，停止发布。查询断线时先按原运行号恢复核验。

### 默认的 JACY 编译、隔离实测与直传

JACY 运行器须处于已解锁的 Windows 交互桌面，并具备 WebView2、中文界面和 PowerShell 7。首次验证时先运行以下命令，仅构建和核验。

```powershell
node scripts/confirm-windows-hybrid.mjs --start-jacy
```

这会在个人仓 main 上调度 `platform=windows`、`runner=hybrid`、`jacy_acceptance=true`。GitHub 并行跑完整回归。JACY 直接从 dist/windows 导入 EXE，复用隔离 UI 验收脚本，检查迁移、路由、开关、项目 MCP 和重启。验收后核对待上传和实测文件的 SHA-256，再向 GitHub 上传 EXE、清单和小型验收记录。跳过局域网压缩包，不上传桌面截图和配置。调度端需保持在线以跟踪任务，只取回清单和验收记录。桌面不可用、验收失败或校验不一致时停止。

已明确授权正式发布时，用 `node scripts/confirm-windows-hybrid.mjs --start-jacy --publish <v四段版本号>` 一次调度构建、核验和发布。若已有成功运行，改用 `node scripts/confirm-windows-hybrid.mjs --jacy <运行号> --publish <v四段版本号>` 复用该运行。去掉发布参数可仅核验。没有返回唯一运行号时先到 Actions 查证，禁止猜测最新运行或自动重发。正式附件仍由 release-assets.yml 打包，发布调度后继续核对运行结论、标签、正式附件和更新清单。已发版的标签不能覆盖。

### 旧版串行流程排障记录

- 51624458654 的 Windows 服务找不到 Bash。缓存检查使用 PowerShell，逐项检查外部程序退出码。
- 51625057095 找不到 Cargo。验证和打包都要在缓存检查前把 JACY 的工具目录写入 GITHUB_PATH，环境变量写入 GITHUB_ENV。交互式 SSH 能运行工具，仍要检查服务账户的环境。
- 51626229700 的验证遇到 npm ECONNRESET。JACY 复用本机 npm 缓存，安装优先读取缓存，仅对指定网络错误等待 5 秒、10 秒各重试一次。锁文件不一致等错误直接失败。
- 同次打包上传后 runner 失联，原因未确认。日志 404 时可查 `gh api repos/jacywallny/CodexPlusPlus/check-runs/<JOB_ID>/annotations`。核对 runner 在线、任务结束和提交一致后再重试。已上传安装包不能代替验证与交付成功。

- 51702302079 暴露了两项迁移失败。连接资料在落盘时以配置文本保存，读取旧快照和 AGY 直连时要恢复运行时字段。回归用例必须实际写入、重开并检查连接可用性。
- 同次还发现 JACY 的 python3 是 WindowsApps 占位程序，PATH 中的 Codex 是 codex.cmd，默认临时目录未提供 8.3 别名。Windows 使用真实 python，CLI 检查对齐支持的完整文件名。只为短路径用例指定支持 8.3 的临时目录，保留真实别名断言。
- 51704866451 上述用例全部通过。并发执行时另有诊断日志行数和探针启动时限失败。只给主测试程序传 `--test-threads=1`，保留断言和测试范围。51707614589 使用全局 RUST_TEST_THREADS 后，子进程的标准输出协议测试反复等待，不能让子进程继承该变量。

### 备选的本机实测与发布确认

使用本次运行号、尝试号和完整提交。正式安装包在发布工作流中生成。验收失败时不发版。

在仓库根目录、中文 Windows 交互桌面运行，保持测试窗口无遮挡。脚本在默认缓存核对来源和摘要，使用模拟配置、独立 WebView2 数据目录和独立端口。每次启动前写入测试目录的 `latest-status.json`，避免恢复逻辑使用日用端口。只对测试进程窗口执行 UI Automation，检查 `toolbar.png` 中两个加号与文字是否同行。若有意外启动或原配置路径参与，停止验收并排查。

```powershell
$pkg = & ./scripts/Get-WindowsAcceptancePackage.ps1 -RunId $run -RunAttempt $attempt -Commit $sha -FromJacy
node scripts/windows-offline-acceptance.mjs $pkg.Path $pkg.Sha256
if ($LASTEXITCODE) { throw '隔离验收失败' }
```

记录脚本输出的 `Test root` 目录。等并行运行全部成功后，在本机将本次验收目录赋给 `$testRoot` 再执行以下检查。它重新计算实测 EXE 的 SHA-256，核对验收记录、GitHub 当前尝试号、提交、两台运行器的任务结果和全量测试步骤。检查不触发发布。

```powershell
$accepted = node scripts/confirm-windows-hybrid.mjs (Join-Path $testRoot 'verified.json')
if ($LASTEXITCODE -or !$accepted) { throw '验收记录与并行构建不匹配' }
```

向 `release-assets.yml` 传入同一运行的 `windows_build_run_id=$run` 和 `accepted_exe=$accepted`。完成后核对正式附件、更新清单和标签。原 `platform=windows-serial`、`runner=jacy` 保留用于排障。

## 跨网络续传 Windows 验收包

仍用上面的 `-FromJacy` 命令。它先检查本机缓存，只对完整验证的 EXE 启用下面的传输顺序。所需工具为 Windows OpenSSH 的 `sftp.exe`、Python 3.11 或更高版本（本机优先用 `D:\Python313\python.exe`），以及已登录的 GitHub CLI。无需安装第三方 Python 包。

1. 先用 `jacy` 走 SFTP，SSH 代理优先局域网，异地使用已建立的皎月连。开始 5 秒后，最近 10 秒内的平均速度低于 4 MiB/s 时，在后台检查 GitHub。GitHub 尚未成功或暂时不可用时继续 SFTP，慢速时隔 30 秒复测。快速局域网无需等待测速。
2. GitHub 仅接受同次成功的手动运行。核对提交、尝试号和构建清单后，从程序 ZIP 已保存的位置下载下一块 4 MiB，计入进度。按各自实际剩余字节和实测速率估算完成时间。预计节省超过 5 秒且超过 20% 才暂停 SFTP 转向 GitHub。若连续两块按相同标准判断回切更快、单块超时 25 秒或网络失败，则回到 SFTP 续传。一次连接只主动回切一次，减少来回振荡。
3. SFTP 故障时再试皎月连专用别名 `jacy-jiaoyuelian`，通过 `reget` 接续同一冻结 tar.gz。连接超时 12 秒，连续 45 秒无进度或单次传输超过 20 分钟时停止该次尝试。脚本不改变皎月连连接。两条 SSH 路径均不可用时回退 GitHub，每块最多尝试三次。服务器忽略 Range 时仅接受长度相符的完整响应。ZIP 与 tar.gz 单独保存，不能跨格式拼接。

在 `dist/windows-acceptance-cache/.transfers/` 下按运行号、尝试号和提交隔离进度。GitHub 另按产物 ID 区分。中断后按相同参数重跑即可续传。文件锁防止两个进程同时追加。SSH 主机身份错误、包结构异常、来源或哈希不符时停止验收。检查原始构建和主机身份，不能关闭校验。只有通过校验的三份文件才会一起移入正式验收缓存。

本机离线回归命令为 `& D:\Python313\python.exe -B scripts/tests/test_acceptance_transfer.py -v`。测试使用临时目录和模拟的网络响应，不启动桌面程序。

## 先复用 Windows 验收包

只看 CI 是否通过时，查运行状态和摘要即可。用 PowerShell 7（`pwsh`）运行下方脚本。需要启动隔离实例时用 `-Kind exe`，测试安装过程时用 `-Kind installer`。先在本机查缓存，未命中再查另一台电脑的缓存、该次验收的暂存包或已保留的验收产物。同版本名的不同构建需分别核对运行号、尝试次数和完整提交。

```powershell
$packageTool = 'D:\github\CodexPlusPlus\scripts\Get-WindowsAcceptancePackage.ps1'
$build = @{
    RunId = '<RUN_ID>'
    Commit = '<40 位构建提交 SHA>'
    RunAttempt = 1
    Kind = 'exe'
}
& $packageTool @build
& $packageTool @build -FromDirectory '<已下载的包及校验文件所在目录>'
```

脚本在 `D:\github\CodexPlusPlus\dist\windows-acceptance-cache` 保存所选文件和两份校验文件。命中时返回已重新核对 SHA-256 的路径。针对 `windows-preview` 构建传入 `-BuildMode preview`。第二次尝试传 `-RunAttempt 2`，以实际运行记录为准。隔离运行时从缓存复制 EXE 到本次的测试目录。

另一台电脑若有同一份包，经局域网 SSH/SCP 复制所需的 EXE、`build-info.json` 和 `SHA256SUMS.txt` 到同一目录，再用 `-FromDirectory` 导入。两台电脑都没有时，从该运行单独下载 `codex-plus-plus-windows-binaries` 或 `codex-plus-plus-windows-installer`，以及小体积的 `codex-plus-plus-windows-build-info`，放在同一目录后导入。若运行只上传了组合产物，例如 `codex-plus-plus-windows-preview`，下载该产物一次并从解包目录导入。缓存独立于验收临时目录。

发版继续在云端传 `windows_build_run_id`。核对 Release 时先比对附件摘要、`SHA256SUMS.txt` 和 `build-info.json`。只有需要实测正式安装或安装到本机时，才取对应附件。如果正式安装包被云端重新打包，要核验该附件自己的摘要。

## 2.8.3 串行与并行构建对照（2026-11-21）

在同一个个人 fork 提交上，手动触发两个模式；不设置 Rust 测试筛选。验证和打包使用相同定义、Windows runner 类型和缓存设置。串行模式等待完整验证成功后才调度打包 runner；并行模式同时调度。两者都在验证和打包成功后交付正式命名的产物。

```powershell
gh workflow run pr-build.yml --repo jacywallny/CodexPlusPlus --ref fix/personal-windows-tray-v2.8.3 -f platform=windows-serial
gh workflow run pr-build.yml --repo jacywallny/CodexPlusPlus --ref fix/personal-windows-tray-v2.8.3 -f platform=windows
```

对照时核对两轮的 head SHA、工具链和实际缓存命中；分别记录排队、验证、Release 编译、NSIS 打包和产物可用时间。并行主要缩短等待时间，不能用总耗时推导编译器提速。若一轮缓存未命中或排队异常，应单列条件，必要时重跑对照。

## Windows CI 提速初稿（2026-11-20）

基线为个人 fork `main` 的 `8863002d`。v2.8.2 的 [冷缓存运行 #44701908799](https://github.com/jacywallny/CodexPlusPlus/actions/runs/44701908799) 用时 32 分 05 秒：Rust 测试 12 分 17 秒，data 串行测试 5 分 08 秒，Release 编译 11 分 17 秒，NSIS 打包 57 秒。随后 `main` 已预热测试和 Release 两份 Windows 缓存。这个基线用于比较，不能代表缓存命中后的耗时。

优化放在个人 fork 分支 `ci/windows-build-speedup`。当前仅静态检查，不触发编译、测试、打包或发布。启用后，`platform=windows` 让两个 Windows runner 分别跑验证和构建；两者通过后，Ubuntu runner 才上传三个原名产物。`windows-preview` 只出独立的自测包，保留 7 天；正式发布会在创建标签前拒绝缺少正式产物的运行，并保留版本、提交、完整测试及摘要校验。

等待需要构建时再手动触发；下面两条命令任选其一，目前都不执行：

```powershell
gh workflow run pr-build.yml --repo jacywallny/CodexPlusPlus --ref ci/windows-build-speedup -f platform=windows
gh workflow run pr-build.yml --repo jacywallny/CodexPlusPlus --ref ci/windows-build-speedup -f platform=windows-preview
```

首次启用先跑 `windows`，核对两个 Windows job 并行、`windows-release` 缓存恢复结果、三份原名产物与 SHA-256；再用同一提交比较命中情况和总耗时。日常构建和验证都在 GitHub Actions 执行。正式复用路径仍是 `release-assets.yml` 的 `windows_build_run_id`。

## 2.7.2 修复构建（2026-11-17）

个人 fork 基于上游 `v2.7.1`（`d5dcad3b3b9d1ef1dc83ba76a3b8f4c4098d2abe`）修复 #3151、#3154、#3155，版本升为 `2.7.2`。保留个人仓库原有历史与云端构建能力，不改写历史。

- 修复分支：`fix/ws-context-and-http-fallback`。
- 修复实现：`51096e7f335ad81e7a207d619e48163b214b9e2b`。
- 本轮测试和打包提交：`971bf162b1d45a2a6d1153ec26c5fd62c921311d`。
- Windows 全量运行：`https://github.com/jacywallny/CodexPlusPlus/actions/runs/44075197454`，未设置 Rust 测试筛选。
- 验证结果：2026-11-17 19:34:12 至 20:04:00（Asia/Shanghai）运行成功，总耗时 29 分 48 秒。前端测试、注入回归、TypeScript 检查、Vite 构建和全部 Windows 打包步骤通过。
- Rust 汇总：5420 通过、0 失败、47 忽略。统计 21 组 `0 filtered out` 的测试结果，不重复计入独立子进程的定向摘要；忽略项没有执行。
- 新增的五项 Rust 回归全部通过；版本脚本 LF/CRLF 两项 Node 测试通过；六处版本元数据一致为 `2.7.2`。
- Rust workspace 编译与测试 11 分 20 秒，data 串行编译与测试 5 分 25 秒；Release 编译 10 分 03 秒，NSIS 打包与版本检查 45 秒。云端工具链为 `rustc 1.100.0 (0ef1bc386 2026-11-09)`。
- 成品：`codex-plus-plus-windows-binaries`（Artifact 14326257724）、`codex-plus-plus-windows-installer`（14325873594）、`codex-plus-plus-windows-build-info`（14325074983），均已上传且未过期。安装包文件名为 `CodexPlusPlus-2.7.2-windows-x64-setup.exe`。
- 构建验证后的记录提交只更新文档；发布阶段仅调整 Release 说明的通用前缀，程序代码及测试、打包逻辑保持一致。未在本机下载、安装或执行本次成品。

官方账号网关的 WebSocket 请求保留响应、输入项和工具调用标识；纯工具增量沿用首轮缓存键，未知续接 ID 明确拒绝。第三方 Responses 供应商默认回退 HTTP；确实支持原生 Responses WebSocket 时，在供应商配置快照的活动 provider 下显式声明：

```toml
model_provider = "custom"

[model_providers.custom]
supports_websockets = true
```

该声明不替代原有 provider 的 URL、认证和其他配置，需与真实上游能力一致。显式 `false` 禁用；路由池中存在不支持的成员时，现有保守检查让整个入口在升级前返回 426。没有增加 WS 到 HTTP 的桥接或生成后自动重放。

新增测试使用本地模拟上游覆盖官方账号网关连续两轮工具调用、缓存键及连接复用、未知续接拒绝和握手前回退。云端通过只能证明这些测试及构建通过，真实账号和客户端仍需实机验证。

### 2.7.2 正式发布

2026-11-17 21:39:51（Asia/Shanghai）已在个人仓库公开发布，非草稿、非预发布，`releases/latest` 已确认为 `v2.7.2`。

- Release：`https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.7.2`。
- 发布运行：`https://github.com/jacywallny/CodexPlusPlus/actions/runs/44094615472`，最终成功，21:37:38 至 21:39:54，耗时 2 分 16 秒。
- 版本标签精确指向完整测试通过的 `971bf162b1d45a2a6d1153ec26c5fd62c921311d`；发布工作流提交为 `52575d8ceed95b221dd7f23ccae64c82a92e602e`。
- Windows EXE 复用构建运行 `44075197454`，来源、版本、完整测试标记和 SHA-256 均由发布流程校验；NSIS 安装包和便携 ZIP 重新打包。
- 五个非空附件均已上传：`CodexPlusPlus-2.7.2-windows-x64-setup.exe`、`CodexPlusPlus-2.7.2-windows-x64.zip`、`SHA256SUMS.txt`、`build-info.json`、`latest.json`。本次只发布 Windows x64。
- 已从 Release 读取三份元数据并核对：构建版本 `2.7.2`、源码提交、构建及发布运行编号、`testFilter=""`，更新元数据版本 `v2.7.2` 和正式 tag 地址均一致。安装包和 ZIP 的 GitHub asset digest 与 `SHA256SUMS.txt` 一致。

```text
92b94368dccef099ca4533cdd964ec5855ad45a15b701127a01ee85bde17ba0f  codex-plus-plus.exe
219a93e2f0011eadbeac0793863c2ad7df69936df85d3450a4cc22fe483993d1  CodexPlusPlus-2.7.2-windows-x64-setup.exe
347ad9cd33ecd1dc6bcd6f3049791e64086a995092036defe3371686d1536964  CodexPlusPlus-2.7.2-windows-x64.zip
```

EXE 摘要来自已核验的 `build-info.json`，安装包和 ZIP 摘要来自 Release 清单与 GitHub asset digest；本机没有下载和重新计算成品摘要。实际账号行为仍需安装后实测。

## 2.3.1 历史基线（2026-11-06）

- 上游版本：`BigPizzaV3/CodexPlusPlus` 的 `v2.3.1`。
- 上游源码提交：`7d7832edfb93afbcc9759c8d970b07cbcb27ae44`。
- 当时维护分支：`main`，源码基线为已验证的 `2.3.1`。
- 首次云端验证分支：`ci/windows-v2.3.1-20261106`，已在分支收敛时归档。
- 首次 CI 提交：`432beedc2fbaee18fb085596e46624184b2c5d84`。
- 当时本地检出：`D:\github\CodexPlusPlus-2.3.1-project-state-repair`。

首次同步时 fork 的旧 `main` 与上游已经分叉：上游领先 1527 个提交，fork 有 8 个独立提交，当时使用独立验证分支。发布成功后，按用户确认，将已验证的 `2.3.1` 和 CI 优化整理为唯一维护分支 `main`；通过保留旧 `main` 为合并父提交的方式正常推进，没有强推改写历史。当时 Rust、前端及注入脚本与已验证构建相同；旧分支上的定制功能保存在归档中，尚未逐项移植到这个源码基线。

## 触发 Windows 构建

前提是 GitHub CLI 已登录，且对仓库有运行 Actions 的权限。下面的 `gh` 表示 PATH 中可用的 GitHub CLI；本机本次使用 `D:\DevTools\GitHubCLI\bin\gh.exe`。

```powershell
gh workflow run pr-build.yml --repo jacywallny/CodexPlusPlus --ref main -f platform=windows
```

`platform` 支持 `windows`、`macos`、`linux`、`all`，默认 `all`。配置已经并入 `main`。日常手动 Windows 验证使用 `--ref main -f platform=windows`，避免同时启动其他平台的构建。

`main` 的普通推送会按现有配置自动触发各平台检查；需要仅验证 Windows 时使用上述手动命令。2.7.2 使用已经通过的精确提交完成云端验证后推进 `main`，后续记录提交只更新文档，带 `[skip ci]`，不重复触发完整构建。

## 跟踪结果

触发命令返回本次 Actions 运行链接。获取和跟踪运行时，保留明确的运行编号与提交 SHA，避免误读其他版本的历史成功记录：

```powershell
gh run list --repo jacywallny/CodexPlusPlus --branch main --event workflow_dispatch --limit 5 --json databaseId,headSha,status,conclusion,url
gh run view <RUN_ID> --repo jacywallny/CodexPlusPlus
gh run watch <RUN_ID> --repo jacywallny/CodexPlusPlus --exit-status --interval 30
```

刚触发后的列表可能暂时为空；优先使用触发命令返回链接中的运行编号。只有运行最终 `conclusion=success` 且三个 Windows 产物都上传完成，才算本次交付成功。

在提速分支上，Windows 验证 job 运行前端测试、注入脚本回归、TypeScript 检查和 Vite，再运行 `cargo test --workspace --locked --exclude codex-plus-data`，最后单独串行运行 `cargo test --locked -p codex-plus-data -- --test-threads=1`，以遵守共享内存预算。手动打包 job 同时运行 Vite、`cargo build --release --locked -p codex-plus-manager` 和 NSIS；两路结束后才上传正式交付产物。尚未合入提速改动的分支继续使用原串行流程。

不要为了得到绿色状态而跳过失败测试。可用下面的命令查看失败证据；修正 CI 问题后，提交、推送并针对新提交重新触发：

```powershell
gh run view <RUN_ID> --repo jacywallny/CodexPlusPlus --log-failed
```

`rust_test_filter` 仅用于定向排障；填写它会缩小 Rust 测试范围，不能把这类运行记为全量测试通过。

## 成品与校验

成功运行会上传三个 Artifacts：

| 名称 | 内容 |
| --- | --- |
| `codex-plus-plus-windows-binaries` | `codex-plus-plus.exe` |
| `codex-plus-plus-windows-installer` | Windows x64 NSIS 安装包 |
| `codex-plus-plus-windows-build-info` | `build-info.json` 和 `SHA256SUMS.txt` |

先自行确定下载目录，再下载指定运行的产物。下面的路径是占位符，不能原样执行：

```powershell
gh run download <RUN_ID> --repo jacywallny/CodexPlusPlus -n codex-plus-plus-windows-binaries --dir '<选定目录>\app'
gh run download <RUN_ID> --repo jacywallny/CodexPlusPlus -n codex-plus-plus-windows-installer --dir '<选定目录>\installer'
gh run download <RUN_ID> --repo jacywallny/CodexPlusPlus -n codex-plus-plus-windows-build-info --dir '<选定目录>\metadata'
Get-FileHash -LiteralPath '<选定目录>\app\codex-plus-plus.exe' -Algorithm SHA256
```

对照 `SHA256SUMS.txt`，并确认 `build-info.json` 的仓库、版本、提交、运行编号和测试筛选条件均符合预期。SHA-256 用于核对下载文件，不代表 Windows 代码签名或实机功能验证。从 2.7.2 起，安装包文件名和安装登记版本使用程序版本，不再使用分支名；来源分支和提交记录在 `build-info.json`。

本流程只产出云端安装包和 EXE，不会自动发布 Release，也不会替换 `D:\Codex++`、重启 Codex、改变供应商或修复项目归属。

## 缓存与等待时间

- `actions/setup-node` 缓存 npm 下载内容，键关联 `package-lock.json`；仍执行 `npm ci`。
- `Swatinem/rust-cache` 缓存 Cargo 依赖和编译依赖产物，结合 Rust 工具链、依赖清单及构建环境区分缓存。
- Windows 四路验证中，主测试写入 `windows-hybrid-test`，单线程数据测试只读同一份。全目标检查单独写入 `windows-hybrid-check`。仅 main 成功任务可写入。两份缓存沿用 rust-cache 的编译器、编译环境、依赖锁文件和清单哈希，排除工作区包和工具目录。
- 未精确命中或恢复中断时，GitHub 托管机把残留的 target 移入临时目录，从头编译。隔离失败、语音库刷新失败、编译或测试失败均阻止通过。只有缓存恢复步骤容许失败。精确命中仍刷新 sherpa-onnx-sys，照常编译工作区和运行全部测试。
- 普通 Windows 验证沿用 `windows`。JACY 使用本机持久目录。云端打包读取 `release-cache.yml` 在 main 预热的 `windows-release`，复用现成 EXE 发版时跳过 Rust 缓存下载。
- 同一分支的自动推送构建会取消旧的自动运行；手动构建按运行编号独立，不自动互相取消。
- Windows 发布构建只编译管理器包，Rust 测试仍覆盖整个 workspace。

首次运行没有该分支的缓存，仍可能花费几十分钟。只有实际比较后续缓存命中运行，才能判断加速幅度；更换工具链、依赖或分支可能导致缓存未命中。GitHub 排队与缓存上传也计入等待时间。

## fork 的 Actions 被平台暂停时

本次遇到的错误为 `HTTP 422: Actions has been disabled for this repository.`。同时，权限 API 仍返回 `enabled=true`，工作流状态也是 `active`，因此这两个接口不足以证明 fork 能运行。

应使用已登录的仓库维护者账号打开仓库的 Actions 页面。若显示 `Workflows on this fork have been disabled`，检查工作流用途后点击 `I understand my workflows, go ahead and re-enable them`。本次网页操作后显示“操作已启用”，随后命令行触发成功。

只调用 `gh workflow enable pr-build.yml` 或更新仓库 Actions 权限，没有解除本次 fork 层面的暂停。遇到同样的提示时，不必重复改 YAML 或重编译本机应用。

## 本次验证记录

2026-11-06（Asia/Shanghai）实际运行成功，GitHub 运行编号 `42233898399`，第 1 次尝试；构建提交为 `432beedc2fbaee18fb085596e46624184b2c5d84`。运行从 22:26:14 开始，总耗时 **22 分 32 秒**；Windows 作业成功，macOS 与 Linux 按输入参数跳过。

运行记录：`https://github.com/jacywallny/CodexPlusPlus/actions/runs/42233898399`。

| 阶段 | 结果 | 耗时 |
| --- | --- | --- |
| 前端测试、注入回归、TypeScript 检查、Vite 构建 | 成功 | 各步骤已核对 |
| Rust workspace 测试（含首次测试编译） | 4722 通过、0 失败、44 忽略；未设置测试筛选 | 11 分 04 秒 |
| Release 管理器编译 | 成功 | 8 分 16 秒 |
| NSIS 安装包 | 成功 | 33 秒 |
| EXE、安装包、构建信息上传 | 三个 Artifacts 均成功 | 已核对 |

构建信息确认程序版本 `2.3.1`、仓库 `jacywallny/CodexPlusPlus`、Windows runner、测试筛选为空，提交与运行编号正确。实际 Rust 工具链为 `rustc 1.99.1 (58cf8f9c3 2026-10-13)`。

4722/0/44 是该次 `cargo test` 日志中 18 组结果的通过、失败、忽略总和；44 项忽略用例没有执行，不能记为通过。缓存 API 已确认该分支保存了 npm 缓存 40,474,693 字节和 Rust 缓存 1,182,898,377 字节。

CI 生成的文件 SHA-256：

```text
33446f5ec26fdcee7869757e783cfe4dcd9f11903d17a865bcaeec31de9ad0bf  codex-plus-plus.exe
afce36b1026a980a8cce3d6ca7a5ec747df321288659e2c17ce3210c778aeeb9  CodexPlusPlus-ci-windows-v2.3.1-20261106-windows-x64-setup.exe
```

GitHub 在 Artifacts 列表显示的 digest 是产物压缩包的摘要，与这里的 EXE 文件摘要对象不同，不能混用。

已将 EXE 与安装包下载到任务临时工作目录，并分别计算 SHA-256；两者均与上述 CI 清单一致。下载副本没有执行。

本次证明该提交可在 GitHub Windows runner 上通过流程、编译和打包。没有运行或安装产物，没有验证供应商切换后的项目恢复行为，也没有执行第二轮缓存命中耗时对比。后续补充本文档的提交不改变本次已经核验的构建 SHA。

## 发布已通过的 Windows 构建

本 fork 的发布流程支持仅发布 Windows，并直接复用同仓库成功的 `PR build artifacts` 运行，免于再次编译 Rust 和前端。完整测试运行编号、版本、提交及 EXE 的 SHA-256 必须全部匹配；使用过 Rust 测试筛选的产物会被拒绝。正式 NSIS 安装包会用已校验的 EXE 重新打包，确保安装登记版本使用正式版本号。

在通过构建和隔离验证的工作树里，先核对已约定的远端基线 `$expectedMain` 和已验证构建的完整提交 `$verifiedCommit`，再运行：

```powershell
node scripts/windows-release-push.mjs $expectedMain $verifiedCommit --dry-run
```

脚本验证 fork 推送地址和本地快进关系，读取远端 `main` 并核对基线，再运行 Git 推送 dry-run。远端读取或 dry-run 遇到连接中断或超时，整次预检最多回退一次，使用仅对本次 Git 进程生效的 `http://127.0.0.1:7897`。代理成功后后续 Git 命令沿用该路线。权限错误、远端基线变化等问题会直接中止。

得到正式推送授权后，用相同的两个 SHA 改传 `--apply`。脚本重新预检、快进推送并读回远端 SHA，断线时只查询结果。确认远端 `main` 已指向已验证的提交后，再用对应版本和构建编号触发下方的 Windows 发布命令。

```powershell
gh workflow run release-assets.yml --repo jacywallny/CodexPlusPlus --ref main -f tag=v2.3.1 -f platform=windows -f publish=true -f windows_build_run_id=42233898399
```

该命令会公开发布版本，只有确认需要发版时才执行。日常仅验证构建时使用前面的 `pr-build.yml` 命令。

`windows_build_run_id` 留空时仍采用原有重新编译流程；默认 `platform=all` 的双平台完整性检查保持不变。显式选择 `windows` 时只要求 Windows 安装包、便携 ZIP 和校验清单齐备，再生成 `latest.json` 并自动发布。整个过程由 `Release assets` 工作流管理草稿和发布，不手工创建 Release。

复用模式首次发版会用工作流的 `GITHUB_TOKEN` 创建缺失的 fork 标签，使标签精确指向成功构建的提交；此操作不会触发另一轮 tag push 构建。已有标签与构建不一致时会拒绝操作，禁止覆盖标签。

如果目标提交含相对默认分支的工作流修改，GitHub 可能在创建标签时返回 `403 Resource not accessible by integration`；本次首轮运行 `42241055387` 即遇到这一限制。无需向仓库添加个人令牌密钥，可以用已登录维护者的 CLI 预建精确标签，再运行上面的命令。为避免预建标签另起默认双平台发版，暂挂的仅是 `Release assets`，并在 `finally` 中恢复：

```powershell
$releaseWorkflowDisabled = $false
try {
    gh workflow disable release-assets.yml --repo jacywallny/CodexPlusPlus
    if ($LASTEXITCODE -ne 0) { throw '暂挂自动 tag 发布失败' }
    $releaseWorkflowDisabled = $true
    gh api --method POST repos/jacywallny/CodexPlusPlus/git/refs -f ref=refs/tags/v2.3.1 -f sha=432beedc2fbaee18fb085596e46624184b2c5d84
    if ($LASTEXITCODE -ne 0) { throw '创建发布标签失败' }
} finally {
    if ($releaseWorkflowDisabled) {
        gh workflow enable release-assets.yml --repo jacywallny/CodexPlusPlus
        if ($LASTEXITCODE -ne 0) { throw '重新启用发布工作流失败' }
    }
}
```

标签已存在时跳过预建，不删除、移动或覆盖它。后续版本替换命令前，应先核对实际版本、成功运行编号与提交，不能照抄本次提交。

本 fork 的 `v2.3.1` 标签对应已验证提交 `432beedc2fbaee18fb085596e46624184b2c5d84`，其中应用源码与上游 `v2.3.1` 相同，另含 CI 调整。上游同名标签仍指向 `7d7832edfb93afbcc9759c8d970b07cbcb27ae44`；从两个远端获取标签时注意区分来源，不强制覆盖本地标签。

发布说明会注明仅提供 Windows，以及旧定制分支未逐项合入、此次未新增项目恢复修复等边界。该流程不会部署本机。

## 本次正式发布结果

2026-11-06 **23:17:36（Asia/Shanghai）**，`jacywallny/CodexPlusPlus` 的 `v2.3.1` 已公开发布，`draft=false`、`prerelease=false`，并标为 Latest。

- Release：`https://github.com/jacywallny/CodexPlusPlus/releases/tag/v2.3.1`。
- 成功发版运行：`https://github.com/jacywallny/CodexPlusPlus/actions/runs/42241273288`。
- 工作流提交：`15dba0236f85095e776a3be53d1818a0d2dc6d5f`，运行 23:15:03–23:17:39，总耗时 **2分36秒**。
- Windows 作业成功，macOS 按平台参数跳过；正式 NSIS 打包44秒。
- 发布附件共5个：Windows 安装包、便携 ZIP、`SHA256SUMS.txt`、`build-info.json`、`latest.json`。

本次复用了运行 `42233898399` 的 EXE，没有重新编译，也没有重跑该次已通过的完整测试；2分36秒是这次复用与重新打包发布的耗时，不能当作一次完整构建的耗时。

正式发布文件 SHA-256：

```text
4acaa81fe1a04517d5ffc8360ab180eb1b5e6cfad075e960ec4ddc8a04db5c9e  CodexPlusPlus-2.3.1-windows-x64-setup.exe
a579f539bee7940bc18356069f9a4492d5dddb43481a4547777ba18a29c3e4f9  CodexPlusPlus-2.3.1-windows-x64.zip
```

已下载公开 Release 的5个附件：安装包与 ZIP 的本地 SHA-256 均与清单一致，ZIP 只包含一个 Windows x64 的 `codex-plus-plus.exe`，其 SHA-256 与首次 CI 的 `33446f5ec26fdcee7869757e783cfe4dcd9f11903d17a865bcaeec31de9ad0bf` 一致。`build-info.json` 的源提交、版本和两个运行编号均匹配；`latest.json` 的版本、说明、正式页面地址及附件列表一致。

这些副本仅用于核验，没有执行或安装。本地证据为任务工作目录 `work/release-2.3.1/verification-summary.json` 与 `verify-release.py`。

## 分支收敛与恢复

2026-11-06 以已发布的 `2.3.1` 和云端构建优化作为 `main`，其他14个远程分支清理前，已为全部15个原分支建立并验证恢复标签：

```text
archive/branches/20261106-233558/<原分支名>
```

其中旧 `main` 为 `ea39facf149487fcd44553595cf1a0b28372c98c`，归档标签为 `archive/branches/20261106-233558/main`；验证分支归档保留整理前的提交 `4545c9786e4382e7c344ecad706db9a4709dd5f4`。这些是恢复标签，不作为新的发布版本，也不触发 `v*` 发版工作流。

要检查旧代码，可从标签恢复到单独的本地分支，再决定后续处理：

```powershell
git fetch fork tag archive/branches/20261106-233558/main
git switch -c recovered-old-main archive/branches/20261106-233558/main
```

旧版 PR #1 的来源 `codex/provider-startup-repair` 同样已归档；PR 记录保留，按此次只保留新 `main` 的安排关闭。GitHub Release、版本标签、已发布附件和缓存均不主动删除；其他本地检出目录也不清理。本次没有重新编译，因此迁移到 `main` 后首次构建的缓存命中与耗时仍待实测。
