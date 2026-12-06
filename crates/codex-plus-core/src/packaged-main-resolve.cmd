set "CODEX_PACKAGE_EXE="
set "CODEX_PACKAGE_QUERY=$ErrorActionPreference = 'Stop';"
set "CODEX_PACKAGE_QUERY=%CODEX_PACKAGE_QUERY% $package = Get-AppxPackage -PackageTypeFilter Main | Where-Object PackageFamilyName -eq '@PACKAGE_FAMILY@' | Sort-Object Version -Descending | Select-Object -First 1;"
set "CODEX_PACKAGE_QUERY=%CODEX_PACKAGE_QUERY% if (-not $package) { throw 'Codex package is not registered for the current user.' };"
set "CODEX_PACKAGE_QUERY=%CODEX_PACKAGE_QUERY% $manifest = Get-AppxPackageManifest -Package $package.PackageFullName;"
set "CODEX_PACKAGE_QUERY=%CODEX_PACKAGE_QUERY% $app = $manifest.Package.Applications.Application | Where-Object Id -eq '@APP_ID@' | Select-Object -First 1;"
set "CODEX_PACKAGE_QUERY=%CODEX_PACKAGE_QUERY% if (-not $app.Executable) { throw 'Codex application executable is missing from the package manifest.' };"
set "CODEX_PACKAGE_QUERY=%CODEX_PACKAGE_QUERY% $exe = [IO.Path]::GetFullPath((Join-Path $package.InstallLocation $app.Executable));"
set "CODEX_PACKAGE_QUERY=%CODEX_PACKAGE_QUERY% if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Codex application executable was not found.' }; $exe"
for /f "usebackq delims=" %%I in (`^""%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "%CODEX_PACKAGE_QUERY%"^"`) do set "CODEX_PACKAGE_EXE=%%I"
set "CODEX_PACKAGE_QUERY="
if not defined CODEX_PACKAGE_EXE (
    >>"%~dpn0.trace.log" echo [%DATE% %TIME%] package executable resolution failed
    >&2 echo Unable to resolve the registered Codex executable. See "%~dpn0.trace.log".
    exit /b 1
)
for %%I in ("%CODEX_PACKAGE_EXE%") do cd /d "%%~dpI."
