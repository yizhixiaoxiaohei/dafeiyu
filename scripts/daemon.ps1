# DaFeiYu daemon —— 无窗口常驻守护（单实例）
# 职责：只在「进程缺失」时拉起 LLBot 与 DSH 桥；不做事就什么都不做（不杀 QQ、不弹窗、不刷日志）。
# 由 wscript run-hidden.vbs 启动 → 全程无控制台窗口。
$ErrorActionPreference = 'Continue'

$log      = 'C:\dafeiyu\Documents\03_日志\dafeiyu-daemon.log'
$pidFile  = 'C:\dafeiyu\Documents\03_日志\.dafeiyu-daemon.pid'
$failsFile= 'C:\dafeiyu\Documents\03_日志\.dafeiyu-daemon.fails'
$llbotDir = 'C:\dafeiyu\Documents\04_项目\大肥鱼QQ\llbot\cli'
$llbotExe = Join-Path $llbotDir 'LuckyLillia.exe'
$llbotArgs= '--webui-port 3080 --plugin @luckylillia-dev/plugin-nt-protocol'
$nodeExe  = 'E:\deepseek\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$bridgeJs = 'C:\dafeiyu\Documents\04_项目\qfish-link\qfish-link.mjs'
$bridgeDir= 'C:\dafeiyu\Documents\04_项目\qfish-link'
$deadline = (Get-Date).AddHours(12)   # 守护自身寿命上限，超时退出让登录任务重拉，避免长期泄漏

function L($m) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

function CmdLines() {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Select-Object ProcessId, Name, CommandLine
}

function PortOpen([int]$port) {
    try {
        $hit = netstat -ano | Select-String -Pattern (":{0}\s" -f $port) | Select-String -Pattern 'LISTENING'
        return [bool]$hit
    } catch { return $false }
}

function LlbotProcs($all) {
    $all | Where-Object { $_.CommandLine -and ($_.CommandLine -like '*llbot-core.js*' -or $_.CommandLine -like '*llbot-manager.js*' -or $_.CommandLine -like '*LuckyLillia*') }
}

function BridgeProcs($all) {
    $all | Where-Object { $_.CommandLine -and $_.CommandLine -like '*qfish-link.mjs*' }
}

function StartLlbot {
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = ('"' + $llbotExe + '" ' + $llbotArgs)
        CurrentDirectory = $llbotDir
    }
    L ("LLBot 拉起 returnValue=$($r.ReturnValue) pid=$($r.ProcessId)")
}

function StartBridge {
    # 直接由 WMI 创建 node 进程（不经过 cmd 重定向，避免引号/重定向解析问题）。
    # 桥自身把日志写进 qfish-link/bridge.log，控制台输出不需要。
    $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = ('"' + $nodeExe + '" "' + $bridgeJs + '"')
        CurrentDirectory = $bridgeDir
    }
    L ("桥拉起 returnValue=$($r.ReturnValue) pid=$($r.ProcessId)")
}

# ── 单实例 ──
if (Test-Path $pidFile) {
    $old = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if ($old -match '^\d+$') {
        $p = Get-Process -Id ([int]$old) -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -eq 'powershell') {
            L "已有守护在跑（pid=$old），本次退出"
            exit 0
        }
    }
}
Set-Content -LiteralPath $pidFile -Value $PID -Encoding ASCII
L ("守护启动 pid=$PID")

try {
    while ((Get-Date) -lt $deadline) {
        $all = CmdLines
        # 1) LLBot
        $lb = LlbotProcs $all
        if (-not $lb) {
            $wrongPort = netstat -ano | Select-String ':3001' | Select-String 'LISTENING'
            if ($wrongPort) {
                L "3001 被非 LLBot 进程占用，跳过拉起（请检查 NapCat 残留）"
            } else {
                StartLlbot
                Start-Sleep -Seconds 90
                $fails = 0
                if (Test-Path $failsFile) { [int]::TryParse((Get-Content -LiteralPath $failsFile -Raw).Trim(), [ref]$fails) | Out-Null }
                if (PortOpen 3001) {
                    L "LLBot 已就绪（3001 开）"
                    Set-Content -LiteralPath $failsFile -Value '0' -Encoding ASCII
                } else {
                    $fails++
                    Set-Content -LiteralPath $failsFile -Value $fails -Encoding ASCII
                    L "LLBot 90 秒未开 3001（连续 $fails 次）"
                    if ($fails -ge 3) {
                        L "连续 3 次失败 → 停止自动拉起，等待人工检查（避免反复触发风控）"
                        Start-Sleep -Seconds 600
                    }
                }
            }
        }
        # 2) 桥
        $all = CmdLines
        if (-not (BridgeProcs $all)) { StartBridge; Start-Sleep -Seconds 8 }
        Start-Sleep -Seconds 45
    }
    L "守护到达寿命上限，退出"
} finally {
    Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue
}
