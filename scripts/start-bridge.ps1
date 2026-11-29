# Daemon guard for the DafeiYu bridge (DSH <-> QQ OneBot11).
# Starts the bridge via WMI Win32_Process.Create so the node process is
# detached from this script (survives script exit, no console flash) and
# never respawned by a timer loop - the bridge reconnects on its own.
$ErrorActionPreference = "SilentlyContinue"

# Resolve the bridge dir relative to this script (repo layout: scripts/ -> ../bridge)
$bridgeDir = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "..\bridge"
$bridgeJs  = Join-Path $bridgeDir "onebot11-bridge.mjs"
$bridgeCfg = Join-Path $bridgeDir "config.json"

if (-not (Test-Path $bridgeJs))  { exit 1 }
if (-not (Test-Path $bridgeCfg)) { exit 1 }

# Already running? Match by command line (prevents a second instance).
$running = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -like "*onebot11-bridge.mjs*" }
if ($running) { exit 0 }

# Locate node.exe (PATH first; users may ship their own Node).
$nodeExe = $null
$c = Get-Command node.exe -ErrorAction SilentlyContinue
if ($c) { $nodeExe = $c.Source }
else {
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c) { $nodeExe = $c.Source }
}
if (-not $nodeExe) { exit 2 }

$cmdline = '"' + $nodeExe + '" "' + $bridgeJs + '" "' + $bridgeCfg + '"'
$res = Invoke-CimMethod Win32_Process Create -Arguments @{ CommandLine = $cmdline; CurrentDirectory = $bridgeDir }
if ($res.ReturnValue -ne 0) { exit 3 }

# node.exe launched this way normally has no window; hide it if one appears.
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class WinHider { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); }'
$newPid = $res.ProcessId
for ($i = 0; $i -lt 10; $i++) {
    $proc = Get-Process -Id $newPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
        [WinHider]::ShowWindow($proc.MainWindowHandle, 0) | Out-Null
        break
    }
    Start-Sleep -Milliseconds 500
}
exit 0
