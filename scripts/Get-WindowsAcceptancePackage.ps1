[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[1-9][0-9]{0,19}$')]
    [string]$RunId,

    [Parameter(Mandatory)]
    [ValidatePattern('^[a-fA-F0-9]{40}$')]
    [string]$Commit,

    [ValidateRange(1, 9999)]
    [int]$RunAttempt = 1,

    [ValidateSet('exe', 'installer')]
    [string]$Kind = 'exe',

    [ValidateSet('checked', 'preview')]
    [string]$BuildMode = 'checked',

    # An already downloaded artifact directory containing the CI manifest and the requested file.
    [string]$FromDirectory,

    [string]$CacheRoot = (Join-Path $PSScriptRoot '..\dist\windows-acceptance-cache')
)

$ErrorActionPreference = 'Stop'
$repo = 'jacywallny/CodexPlusPlus'
$Commit = $Commit.ToLowerInvariant()
$CacheRoot = [IO.Path]::GetFullPath($CacheRoot)
$key = "$RunId-$RunAttempt-$Commit-$BuildMode-$Kind"
$entry = Join-Path $CacheRoot $key

function Read-VerifiedPackage([string]$Directory) {
    $buildInfo = Get-Content -LiteralPath (Join-Path $Directory 'build-info.json') -Raw -Encoding utf8 | ConvertFrom-Json
    $parsedAttempt = 0
    if ($buildInfo.repository -ine $repo -or
        [string]$buildInfo.runId -ne $RunId -or
        ![int]::TryParse([string]$buildInfo.runAttempt, [ref]$parsedAttempt) -or
        $parsedAttempt -ne $RunAttempt -or
        $buildInfo.commit -ine $Commit -or
        $buildInfo.runnerOS -ine 'Windows' -or
        $buildInfo.buildMode -ine $BuildMode) {
        throw "Build provenance mismatch for $key at $Directory."
    }

    $manifest = Get-Content -LiteralPath (Join-Path $Directory 'SHA256SUMS.txt') -Encoding utf8
    $entries = foreach ($line in $manifest) {
        if ($line -match '^([a-fA-F0-9]{64})[ \t]+\*?([a-zA-Z0-9.+_-]+\.exe)\s*$') {
            [pscustomobject]@{ Name = $Matches[2]; Sha256 = $Matches[1].ToLowerInvariant() }
        }
    }
    $wanted = @($entries | Where-Object {
        if ($Kind -eq 'exe') { $_.Name -ieq 'codex-plus-plus.exe' }
        else { $_.Name -match '^CodexPlusPlus-[a-zA-Z0-9.+_-]+-windows-x64-setup\.exe$' }
    })
    if ($wanted.Count -ne 1) {
        throw "Expected one $Kind checksum in $Directory."
    }

    $binary = Join-Path $Directory $wanted[0].Name
    if ($Kind -eq 'exe' -and !(Test-Path -LiteralPath $binary -PathType Leaf)) {
        $binary = Join-Path (Join-Path $Directory 'app') $wanted[0].Name
    }
    $file = Get-Item -LiteralPath $binary
    if ($file.PSIsContainer -or $file.Length -eq 0 -or
        (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ine $wanted[0].Sha256) {
        throw "SHA-256 mismatch for $binary."
    }

    [pscustomobject]@{
        Path = $file.FullName
        Sha256 = $wanted[0].Sha256
        Bytes = $file.Length
        BuildVersion = $buildInfo.version
        RunId = $RunId
        RunAttempt = $RunAttempt
        Commit = $Commit
    }
}

if (Test-Path -LiteralPath $entry) {
    $verified = Read-VerifiedPackage $entry
    $verified | Add-Member -NotePropertyName Status -NotePropertyValue 'cache-hit' -PassThru
    return
}

if (!$FromDirectory) {
    [pscustomobject]@{ Status = 'cache-miss'; RunId = $RunId; RunAttempt = $RunAttempt; Commit = $Commit; Kind = $Kind; CacheDirectory = $entry }
    return
}

$sourceDirectory = (Get-Item -LiteralPath $FromDirectory).FullName
$source = Read-VerifiedPackage $sourceDirectory
$null = [IO.Directory]::CreateDirectory($CacheRoot)
$resolvedRoot = (Resolve-Path -LiteralPath $CacheRoot).ProviderPath
$pending = Join-Path $resolvedRoot ('.incoming-' + [guid]::NewGuid().ToString('N'))
$entry = Join-Path $resolvedRoot $key
foreach ($target in @($pending, $entry)) {
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($target)) -ine $resolvedRoot) {
        throw "Cache target escapes $resolvedRoot."
    }
}

# Publish all three files together so an interrupted copy cannot appear as a cache hit.
$pendingFiles = @('build-info.json', 'SHA256SUMS.txt', [IO.Path]::GetFileName($source.Path))
try {
    $null = [IO.Directory]::CreateDirectory($pending)
    foreach ($name in @('build-info.json', 'SHA256SUMS.txt')) {
        [IO.File]::Copy((Join-Path $sourceDirectory $name), (Join-Path $pending $name))
    }
    [IO.File]::Copy($source.Path, (Join-Path $pending ([IO.Path]::GetFileName($source.Path))))
    $null = Read-VerifiedPackage $pending
    try {
        [IO.Directory]::Move($pending, $entry)
    }
    catch [IO.IOException] {
        if (!(Test-Path -LiteralPath $entry -PathType Container)) { throw }
        $winner = Read-VerifiedPackage $entry
        if ($winner.Sha256 -ne $source.Sha256) { throw "Conflicting package at $entry." }
        Write-Verbose "Another process imported the same package."
    }
}
finally {
    if (Test-Path -LiteralPath $pending -PathType Container) {
        foreach ($name in $pendingFiles) {
            $staleFile = Join-Path $pending $name
            if (Test-Path -LiteralPath $staleFile -PathType Leaf) {
                [IO.File]::Delete($staleFile)
            }
        }
        try { [IO.Directory]::Delete($pending, $false) } catch { }
    }
}
(Read-VerifiedPackage $entry) | Add-Member -NotePropertyName Status -NotePropertyValue 'imported' -PassThru
