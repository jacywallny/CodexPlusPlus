param([int]$ProcessId,[string]$Root,[switch]$Restart)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
$app=Get-Process -Id $ProcessId
if ($app.Path -ine (Join-Path $Root 'codex-plus-plus.exe') -or $app.Path -notlike '*\dist\offline-acceptance\*') { throw 'Unexpected window' }
trap {
  Write-Output "CHECK ui-error line $($_.InvocationInfo.ScriptLineNumber)"
  break
}
foreach ($i in 1..80) {
  $app.Refresh()
  if ($app.MainWindowHandle -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 125
}
$window=[System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
function Get-Controls {
  $window.FindAll([System.Windows.Automation.TreeScope]::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
}
function Show-Controls {
  $index=0
  foreach($item in Get-Controls) {
    $type=$item.Current.ControlType.ProgrammaticName.Substring(12)
    if($index -gt 20 -and $type -match 'Button|TabItem|MenuItem' -and $item.Current.Name -notmatch 'Key|token|apiKey') { "$index $type $($item.Current.Name)" }
    $index++
  }
}
function Invoke-Control([string]$Pattern,[int]$Index=0) {
  foreach ($i in 1..15) {
    $items=@(Get-Controls | Where-Object { $_.Current.Name -match $Pattern -and $_.Current.IsEnabled -and $_.Current.ControlType.ProgrammaticName -match 'Button|TabItem|MenuItem|CheckBox|ListItem' })
    if($items.Count -gt $Index) {
      $item=$items[$Index]
      $action=$null
      if ($item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$action)) { $action.Invoke() }
      elseif ($item.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$action)) { $action.Select() }
      elseif ($item.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$action)) { $action.Toggle() }
      elseif ($item.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$action)) { $action.Expand() }
      else { throw "Unexpected action $Pattern" }
      Start-Sleep -Milliseconds 450
      return
    }
    Start-Sleep -Milliseconds 180
  }
  Show-Controls | Select-Object -Last 10
  throw "Missing $Pattern"
}
function Open-Pool {
  if ((Get-Controls).Current.Name -contains '稍后设置') { Invoke-Control '^稍后设置$' }
  Invoke-Control '^本地服务$'
  Invoke-Control '^供应商池$'
}
function Read-Pools { Get-Content (Join-Path $Root 'state/gateway.json') -Raw | ConvertFrom-Json }
function Wait-Binding([string]$Agent,[bool]$Enabled) {
  foreach ($i in 1..50) {
    if ((Read-Pools).bindings.$Agent.enabled -eq $Enabled) { return }
    Start-Sleep -Milliseconds 100
  }
  throw "Timed out waiting for $Agent binding"
}
function Check-Original {
  $g=Read-Pools
  if(($g.providers.relay.id -join ',') -ne 'C-Pool,A-Pool,disabled' -or !$g.providers[0].enabled -or !$g.providers[1].enabled -or $g.providers[2].enabled -or !$g.agyDirectProviders[0].enabled) { throw 'Original pool changed' }
  if ($g.agentGroups.codex[0].members[0].model -ne 'C-Pool/gpt-5.4') {throw 'Route changed'}
  if ((Get-Content (Join-Path $Root 'state/settings.json') -Raw | ConvertFrom-Json).activeRelayId -ne 'C-Direct') { throw 'Selection changed' }
}
Check-Original
if (!$Restart) {
  Write-Output 'CHECK project-mcp'
  if ((Get-Controls).Current.Name -contains '稍后设置') { Invoke-Control '^稍后设置$' }
  Invoke-Control '^工具与提示词$'
  Invoke-Control '^MCP$'
  Start-Sleep -Milliseconds 800
  if (!((Get-Controls).Current.Name -match '^local_srv · Codex')) { throw 'Project MCP missing' }
  $seen=$false
  $menuIndex=0
  foreach ($control in Get-Controls) {
    if ($control.Current.Name -match '^local_srv · Codex') { $seen=$true }
    if ($control.Current.Name -eq '更多操作' -and $control.Current.IsEnabled) {
      if ($seen) { break }
      $menuIndex++
    }
  }
  Invoke-Control '^更多操作$' $menuIndex
  Invoke-Control '^编辑项目配置$'
  $updated=$false
  foreach ($field in Get-Controls) {
    $value=$null
    if ($field.Current.ControlType.ProgrammaticName -eq 'ControlType.Edit' -and $field.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$value) -and $value.Current.Value.Contains('fixture')) {
      $value.SetValue($value.Current.Value.Replace('fixture','edited'))
      $updated=$true
      break
    }
  }
  if (!$updated) { throw 'Missing project editor' }
  Invoke-Control '^保存$'
  if (!(Get-Content (Join-Path $Root 'home/project/.codex/config.toml') -Raw).Contains('edited')) { throw 'MCP save' }
  Write-Output 'Project MCP edited'
}
Write-Output 'CHECK open-pool'
Open-Pool
Invoke-Control '^Codex$'
if (!((Get-Controls).Current.Name -match '给 Codex 用 C-Direct') -or ((Get-Controls).Current.Name -match '编辑 A-Pool')) { throw 'Codex pool mismatch' }
if ($Restart) {
  Invoke-Control '^Antigravity$' 1
  if (!((Get-Controls).Current.Name -match '编辑 A-Pool')) { throw 'Missing AGY on restart' }
  return
}
$controls=Get-Controls
$left=($controls | Where-Object { $_.Current.Name -eq '从直连模式导入' } | Select-Object -First 1).Current.BoundingRectangle
$right=($controls | Where-Object { $_.Current.Name -eq '添加供应商' } | Select-Object -First 1).Current.BoundingRectangle
if (!$left.Width -or !$right.Width) { throw 'Missing toolbar' }
Add-Type -AssemblyName System.Drawing
$bitmap=[Drawing.Bitmap]::new([int]($right.Right-$left.Left+12),[int]($right.Height+14))
$graphics=[Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen([int]$left.Left-6,[int]$right.Top-7,0,0,$bitmap.Size)
  $bitmap.Save((Join-Path $Root 'toolbar.png'),[Drawing.Imaging.ImageFormat]::Png)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
Write-Output "Toolbar $($left.Height) / $($right.Height)"
if ([math]::Abs($left.Height-$right.Height) -gt 1 -or [math]::Abs($left.Top-$right.Top) -gt 1 -or $left.Right -ge $right.Left) { throw 'Provider action alignment' }
Write-Output 'CHECK copy-codex'
Invoke-Control '从直连模式导入'
Invoke-Control '^复制到网关池$' 1
Invoke-Control '^供应商操作$' 2
Invoke-Control '^停用$'
if ((Read-Pools).providers.Count -ne 4 -or (Read-Pools).providers[3].enabled) {throw 'Codex toggle'}
Invoke-Control '^供应商操作$' 2
Invoke-Control '^删除供应商$'
Invoke-Control '^删除$'
Check-Original
Write-Output 'CHECK copy-agy'
Invoke-Control '^Antigravity$' 1
if (((Get-Controls).Current.Name -match '给 Codex 用 C-Direct') -or !((Get-Controls).Current.Name -match '编辑 A-Pool')) { throw 'AGY pool mismatch' }
Invoke-Control '从直连模式导入'
Invoke-Control '^复制到网关池$'
$copy=(Read-Pools).providers[3].relay.id
if (!$copy -or $copy -ceq 'A-Pool') {throw 'AGY copy'}
Invoke-Control '^A-Pool 参与调度$' 1
if (((Read-Pools).bindings.agy.poolExclude -join ',') -cne $copy -or !(Read-Pools).agyDirectProviders[0].enabled) {throw 'AGY toggle'}
Invoke-Control '^已关闭 1$'
Invoke-Control '^A-Pool 参与调度$' 1
Invoke-Control '^详情$' 1
Invoke-Control '^删除$'
Invoke-Control '^删除$' 1
Check-Original
Write-Output 'CHECK switch-agy'
Invoke-Control '^Antigravity$'
Invoke-Control '^使用$'
Invoke-Control '^确认切换$'
$agyFile=Join-Path $Root 'home/.gemini/config/config.json'
$directUrl=(Get-Content $agyFile -Raw | ConvertFrom-Json).gateway.url
if ($directUrl -notmatch '^http://127.0.0.1:') {throw 'AGY direct failed'}
Invoke-Control '^聚合$'
Wait-Binding agy $true
Invoke-Control '^直连$'
Invoke-Control '^断开并还原$'
Wait-Binding agy $false
if ((Read-Pools).bindings.agy.enabled -or (Get-Content $agyFile -Raw | ConvertFrom-Json).gateway.url -ne $directUrl) {throw 'AGY return'}
Write-Output 'CHECK switch-codex'
Invoke-Control '^Codex ·'
if ((Get-Controls).Current.Name -match '给 Codex 用|已停用 Responses') {throw 'Gateway records in direct list'}
Invoke-Control '^聚合$'
Wait-Binding codex $true
Invoke-Control '^直连$'
Write-Output 'CHECK restore-codex'
if ((Get-Controls).Current.Name -contains '预览断开并还原' -and (Get-Controls).Current.Name -notcontains '完整切换并断开') { Invoke-Control '^预览断开并还原$' }
Invoke-Control '^完整切换并断开$'
Wait-Binding codex $false
Check-Original
Write-Output 'CHECK ui-complete'
Write-Output 'Pool UI verified'
