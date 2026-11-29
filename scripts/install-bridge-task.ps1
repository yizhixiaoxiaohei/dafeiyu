# Register a logon-triggered, windowless scheduled task for the DafeiYu bridge.
# One task at logon (NOT a repeating timer): the bridge self-heals, so it is
# launched once and left to reconnect on its own.
$ErrorActionPreference = "Stop"

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ps1 = Join-Path $dir "start-bridge.ps1"
$vbs = Join-Path $dir "run-hidden.vbs"

$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$taskName = "DaFeiYu Bridge"
$action  = New-ScheduledTaskAction -Execute "wscript.exe" -Argument ('"' + $vbs + '" "' + $ps1 + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
$trigger.Delay = "PT10S"
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Registered task: $taskName"
