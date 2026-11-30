<#
  把无窗口守护注册到「当前用户的登录启动文件夹」。

  为什么不用计划任务：注册 DaFeiYu 这类任务需要管理员权限，而登录启动文件夹
  对普通用户即可写、登录时自动运行、配合 run-hidden.vbs 全程无窗口。

  用法（普通权限即可）：
    powershell -ExecutionPolicy Bypass -File scripts\install-startup.ps1
  卸载：
    powershell -ExecutionPolicy Bypass -File scripts\install-startup.ps1 -Uninstall
#>
param(
  [switch]$Uninstall,
  [string]$DaemonScript,
  [string]$HiddenVbs
)
$ErrorActionPreference = 'Stop'

$here = $PSScriptRoot
if (-not $DaemonScript) { $DaemonScript = Join-Path $here 'daemon.ps1' }
if (-not $HiddenVbs)    { $HiddenVbs    = Join-Path $here 'run-hidden.vbs' }
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$entry   = Join-Path $startup 'DaFeiYuDaemon.vbs'

if ($Uninstall) {
  if (Test-Path $entry) { Remove-Item -LiteralPath $entry -Force; Write-Output ('已移除启动项: ' + $entry) }
  else { Write-Output '没有找到启动项' }
  return
}

foreach ($p in @($DaemonScript, $HiddenVbs)) {
  if (-not (Test-Path $p)) { throw ('找不到文件: ' + $p) }
}

$body = 'Set sh = CreateObject("WScript.Shell")' + "`r`n" +
        'sh.Run "wscript.exe //nologo ""' + $HiddenVbs + '"" ""' + $DaemonScript + '""", 0, False' + "`r`n"
# 启动文件夹里的 .vbs 用 Unicode 保存，避免中文路径变乱码
[System.IO.File]::WriteAllText($entry, $body, [System.Text.UnicodeEncoding]::new($false, $true))
Write-Output ('已注册登录启动项: ' + $entry)
Write-Output ('  守护脚本: ' + $DaemonScript)
Write-Output '  下次登录时自动以无窗口方式常驻；现在想立刻启动可执行:'
Write-Output ('  wscript.exe "' + $HiddenVbs + '" "' + $DaemonScript + '"')
