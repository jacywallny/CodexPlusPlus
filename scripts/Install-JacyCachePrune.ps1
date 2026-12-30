#requires -Version 7.2
# 在 JACY 本机运行，或由 Invoke-WindowsSshScript.ps1 通过 -PayloadFile 传入 Python 文件。
$ErrorActionPreference = 'Stop'
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if ($env:COMPUTERNAME -ne 'JACY' -or $account -ne 'JACY\jacywalln') {
    throw 'Unexpected machine or account'
}
$name = 'CodexPP-Idle-Debug-Cache'
$base = 'E:\codexpp-preflight'
$homeDir = Join-Path $base 'cache-maintenance'
$file = Join-Path $homeDir 'jacy_cache_prune.py'
$python = 'D:\Python312\python.exe'
$pythonw = 'D:\Python312\pythonw.exe'
$arguments = '-I -B -S "' + $file + '" --scheduled'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
if (Get-Variable -Name SshPayload -ErrorAction SilentlyContinue) {
    $source = $SshPayload
} else {
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'jacy_cache_prune.py'), $utf8)
}
if (!$source -or !$source.Contains('def automatic(apply):')) { throw 'Missing cache script' }
foreach ($path in @($base, "$base\target", $python, $pythonw)) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected link at $path" }
}
$existing = Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $name }
if ($existing -and ($existing.Actions.Count -ne 1 -or $existing.Actions[0].Execute -ne $pythonw -or
    $existing.Actions[0].Arguments -cne $arguments)) { throw 'Unrelated task already exists' }
if (!(Test-Path -LiteralPath $homeDir)) { [void][IO.Directory]::CreateDirectory($homeDir) }
$dir = Get-Item -LiteralPath $homeDir -Force
if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Not a regular maintenance directory'
}
if (Test-Path -LiteralPath $file) {
    if (((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ([IO.File]::ReadAllText($file, $utf8).Replace("`r`n", "`n") -cne $source.Replace("`r`n", "`n"))) {
        throw 'Refusing to overwrite a different or linked maintenance file'
    }
} else {
    $stream = [IO.File]::Open($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try {
        $bytes = $utf8.GetBytes($source)
        $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
}
& $python -I -B -S $file
if ($LASTEXITCODE -ne 0) { throw 'Dry run failed' }
if (!$existing) {
    $action = New-ScheduledTaskAction -Execute $pythonw -Argument $arguments -WorkingDirectory $homeDir
    $trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]::Today.AddHours(3).AddMinutes(40))
    $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -Priority 8 -ExecutionTimeLimit (New-TimeSpan -Minutes 45)
    Register-ScheduledTask -TaskPath '\' -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Codex++ JACY old Debug cache only, 14 days, keep two versions and current, 20 GiB maximum.' | Out-Null
}
$task = Get-ScheduledTask -TaskName $name -TaskPath '\'
$info = Get-ScheduledTaskInfo -TaskName $name -TaskPath '\'
[ordered]@{ name=$task.TaskName; executable=$task.Actions[0].Execute; args=$task.Actions[0].Arguments
    sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash; next=$info.NextRunTime.ToString('o')
    state=[string]$task.State; identity=$task.Principal.UserId; level=[string]$task.Principal.RunLevel
} | ConvertTo-Json -Compress
