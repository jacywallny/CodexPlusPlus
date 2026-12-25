[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_EVENT_NAME -cne 'workflow_dispatch' -or
    $env:GITHUB_REPOSITORY -cne 'jacywallny/CodexPlusPlus' -or
    $env:GITHUB_REF -cne 'refs/heads/main' -or
    $env:RUNNER_NAME -ine 'jacy-win-x64') { throw 'Expected a trusted manual JACY build.' }

function Assert-InteractiveDesktop {
    $session = (Get-Process -Id $PID).SessionId
    $shell = Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session
    $locked = Get-Process -Name LogonUI -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session
    if (!$session -or !$shell -or $locked -or ![Environment]::UserInteractive) {
        throw 'JACY needs an interactive, unlocked desktop. No acceptance receipt issued.'
    }
}

Assert-InteractiveDesktop
$run = $env:GITHUB_RUN_ID
$attempt = $env:GITHUB_RUN_ATTEMPT
$sha = $env:GITHUB_SHA
$pkg = & "$PSScriptRoot/Get-WindowsAcceptancePackage.ps1" -RunId $run -RunAttempt $attempt -Commit $sha -FromDirectory 'dist/windows'
$staged = 'dist/windows/app/codex-plus-plus.exe'
if ((Get-FileHash -LiteralPath $staged).Hash -ine $pkg.Sha256) { throw 'Staged EXE differs from cached EXE' }

$base = [IO.Path]::GetFullPath('dist/offline-acceptance')
$existing = @(Get-ChildItem -LiteralPath $base -Directory -ErrorAction SilentlyContinue | ForEach-Object FullName)
if (!(Test-Path -LiteralPath "$PSScriptRoot/Test-OfflinePoolUI.ps1" -PathType Leaf)) { throw 'Missing UI acceptance suite' }
& node "$PSScriptRoot/windows-offline-acceptance.mjs" $pkg.Path $pkg.Sha256 2>&1 | ForEach-Object {
    # Forward only fixed stage identifiers and source line numbers, never window contents.
    if ([string]$_ -cmatch '^CHECK [a-z0-9-]{1,40}( line [0-9]{1,5})?$') { Write-Host ([string]$_) }
}
if ($LASTEXITCODE) { throw "JACY isolated acceptance failed ($LASTEXITCODE). See the last CHECK step." }
Assert-InteractiveDesktop
$roots = @(Get-ChildItem -LiteralPath $base -Directory -Filter "$run-*" | Where-Object { $_.FullName -notin $existing })
if ($roots.Count -ne 1) { throw 'Expected one new acceptance directory' }
$root = $roots[0].FullName
$result = Get-Content -LiteralPath "$root/verified.json" -Raw | ConvertFrom-Json
if ([string]$result.run -cne $run -or [string]$result.attempt -cne $attempt -or $result.commit -cne $sha -or
    $result.sha256 -cne $pkg.Sha256 -or $result.passes.Count -lt 5 -or
    !(Test-Path -LiteralPath "$root/toolbar.png" -PathType Leaf)) { throw 'Incomplete JACY acceptance receipt' }
foreach ($path in @("$root/codex-plus-plus.exe", $staged)) {
    if ((Get-FileHash -LiteralPath $path).Hash -ine $pkg.Sha256) { throw 'EXE changed during acceptance' }
}
$null = New-Item -ItemType Directory -Path 'dist/jacy-receipt'
[ordered]@{
    run = $run
    attempt = $attempt
    commit = $sha
    sha256 = $pkg.Sha256
    runner = $env:RUNNER_NAME
    passes = @($result.passes)
} | ConvertTo-Json | Set-Content -LiteralPath dist/jacy-receipt/verified.json -Encoding utf8NoBOM
Write-Output "JACY offline verification passed for $run attempt $attempt ($($pkg.Sha256))"
