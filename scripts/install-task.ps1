# 注册「登录触发、无窗口」的 LLBot 守护计划任务（替代旧式定时重拉）
$ErrorActionPreference = "Stop"

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ps1 = Join-Path $dir "start-llbot.ps1"
$vbs = Join-Path $dir "run-hidden.vbs"

$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$taskName = "DaFeiYu LLBot"
$action  = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ('"' + $vbs + '" "' + $ps1 + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
$trigger.Delay = "PT10S"
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "已注册计划任务: $taskName"