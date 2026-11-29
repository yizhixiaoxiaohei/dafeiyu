# 无窗口常驻守护：LLBot 未运行时隐藏启动（替代定时重拉）
# 启动用 WMI Win32_Process.Create：由 WMI 服务建进程、与脚本解耦，
# 无控制台窗口闪烁、不随脚本退出终止；再把 LuckyLillia 控制台窗口 ShowWindow(0) 隐藏。
$ErrorActionPreference = "SilentlyContinue"

# ===== 按你的环境改这里 =====
$llbotExe = "C:\dafeiyu\Documents\04_项目\大肥鱼QQ\llbot\cli\LuckyLillia.exe"
$webuiPort = 3080
# ==========================

if (Get-Process -Name "LuckyLillia" -ErrorAction SilentlyContinue) { exit 0 }   # 防双开
if (-not (Test-Path $llbotExe)) { exit 1 }                                        # exe 不存在

$cmdline = '"' + $llbotExe + '" --webui-port ' + $webuiPort + ' --plugin @luckylillia-dev/plugin-nt-protocol --plugin @luckylillia-dev/plugin-onebot11'
$res = Invoke-CimMethod Win32_Process Create -Arguments @{ CommandLine = $cmdline }
if ($res.ReturnValue -ne 0) { exit 2 }
$newPid = $res.ProcessId

# 等窗口出现后隐藏（最多 20 秒）
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class WinHider { [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); }'
for ($i = 0; $i -lt 40; $i++) {
    $proc = Get-Process -Id $newPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
        [WinHider]::ShowWindow($proc.MainWindowHandle, 0) | Out-Null
        break
    }
    Start-Sleep -Milliseconds 500
}
exit 0