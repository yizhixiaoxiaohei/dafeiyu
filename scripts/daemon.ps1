# DaFeiYu daemon —— 无窗口常驻守护（单实例）
# 职责：只在「进程缺失」时拉起 LLBot 与 DSH 桥；不做事就什么都不做（不杀 QQ、不弹窗、不刷日志）。
# 由 wscript run-hidden.vbs 启动 → 全程无控制台窗口。
$ErrorActionPreference = 'Continue'
# --renew：由旧实例续命派生时传入，跳过单实例检查（旧实例会自己退出）
$renew = $args -contains '--renew'
$renewing = $false   # 本实例正在续命：finally 不许删 pidfile（那是新实例的）

# ── 路径配置 ──
# 默认值用占位符（不入库、不含本机绝对路径）。部署时复制 scripts/daemon.local.example.ps1
# 为 scripts/daemon.local.ps1 并填真实路径；daemon.local.ps1 存在则 dot-source 覆盖下面默认值。
$repoRoot = $PSScriptRoot
$log      = Join-Path $repoRoot 'daemon.log'
$pidFile  = Join-Path $repoRoot '.daemon.pid'
$failsFile= Join-Path $repoRoot '.daemon.fails'
$offlineFile = Join-Path $repoRoot '.daemon.offline'
$hangFile   = Join-Path $repoRoot '.daemon.hang'
$llbotDir = '<LLBOT_DIR>\cli'
$llbotExe = Join-Path $llbotDir 'LuckyLillia.exe'
$llbotArgs= '--webui-port 3080 --plugin @luckylillia-dev/plugin-nt-protocol'
$nodeExe  = '<NODE_EXE>'
$bridgeRoot = Split-Path $repoRoot -Parent
$bridgeJs = Join-Path $bridgeRoot 'bridge\qfish-link.mjs'
$bridgeDir= Join-Path $bridgeRoot 'bridge'
$deadline = (Get-Date).AddHours(12)   # 守护自身寿命上限；到期不是退出，而是派生新实例续命（防长时间内存/句柄泄漏）

# 本机覆盖（不入库）：存在则 dot-source，覆盖上面默认值
if (Test-Path (Join-Path $repoRoot 'daemon.local.ps1')) {
    . (Join-Path $repoRoot 'daemon.local.ps1')
}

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
    # 精确匹配：LuckyLillia.exe 按 exe 名；node 进程按 llbot-core/manager.js。
    # 排除 powershell 等非组件进程——DSH 的 pwsh 诊断命令含 llbot/LuckyLillia 字样，
    # 曾按 CommandLine 子串误判「LLBot 已存在」跳过拉起（2026-12-04 踩坑）。
    $all | Where-Object {
        $_.Name -eq 'LuckyLillia.exe' -or
        ($_.Name -eq 'node.exe' -and $_.CommandLine -and ($_.CommandLine -like '*llbot-core.js*' -or $_.CommandLine -like '*llbot-manager.js*'))
    }
}

function BridgeProcs($all) {
    # 同样排除非 node 进程，防 CommandLine 子串自我命中
    $all | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine -like '*qfish-link.mjs*' }
}

function StartLlbot {
    # Start-Process 而非 WMI：WMI 版自 2026-12-03 起 Create 返回 9/8；
    # 无 stdio 时 LLBot 会在 session restore 阶段静默挂死（实测 18:17 卡死无报错）。
    $outLog = Join-Path $repoRoot 'llbot.out.log'
    $errLog = Join-Path $repoRoot 'llbot.err.log'
    try {
        $p = Start-Process -FilePath $llbotExe -ArgumentList $llbotArgs -WorkingDirectory $llbotDir -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
        L ("LLBot 拉起(Start-Process) pid=$($p.Id)")
    } catch {
        L ("LLBot 拉起失败: " + $_.Exception.Message)
    }
}

function StartBridge {
    # 同样改用 Start-Process：WMI Create 现在返回 8（unknown failure），桥一直起不来。
    $outLog = Join-Path $repoRoot 'bridge.out.log'
    $errLog = Join-Path $repoRoot 'bridge.err.log'
    try {
        $p = Start-Process -FilePath $nodeExe -ArgumentList ('"'+$bridgeJs+'"') -WorkingDirectory $bridgeDir -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
        L ("桥拉起(Start-Process) pid=$($p.Id)")
    } catch {
        L ("桥拉起失败: " + $_.Exception.Message)
    }
}

function RestartLlbot {
    L "重启 LLBot（QQ 掉线看门狗）"
    $all = CmdLines
    $victims = $all | Where-Object {
        $_.Name -eq 'LuckyLillia.exe' -or
        ($_.Name -eq 'node.exe' -and $_.CommandLine -and (
            $_.CommandLine -like '*llbot-core.js*' -or $_.CommandLine -like '*llbot-manager.js*'
        ))
    }
    foreach ($v in $victims) { try { Stop-Process -Id $v.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }
    Start-Sleep -Seconds 5
    StartLlbot
}

# ── 单实例 ──
if (-not $renew -and (Test-Path $pidFile)) {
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
        # 3) QQ 在线看门狗：端口开着但协议掉线（签名/DNS 抖动、被踢）时自动重登
        $all = CmdLines
        if (LlbotProcs $all) {
            $online = $null
            try {
                $resp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 8 -Uri 'http://127.0.0.1:3000/get_status'
                $js = $resp.Content | ConvertFrom-Json
                if ($js.status -eq 'ok' -and $null -ne $js.data) { $online = [bool]$js.data.online }
            } catch { $online = $null }
            if ($online -eq $null) {
                # 请求超时/异常：进程活着但核心不响应 = 卡死信号，计数后重启
                $hang = 0
                if (Test-Path $hangFile) { [int]::TryParse((Get-Content -LiteralPath $hangFile -Raw).Trim(), [ref]$hang) | Out-Null }
                $hang++
                Set-Content -LiteralPath $hangFile -Value $hang -Encoding ASCII
                L "get_status 无响应（连续 $hang 次，核心可能卡死）"
                if ($hang -ge 3) {
                    Set-Content -LiteralPath $hangFile -Value '0' -Encoding ASCII
                    RestartLlbot
                    Start-Sleep -Seconds 60
                }
            } elseif ($online -eq $false) {
                $off = 0
                if (Test-Path $offlineFile) { [int]::TryParse((Get-Content -LiteralPath $offlineFile -Raw).Trim(), [ref]$off) | Out-Null }
                $off++
                Set-Content -LiteralPath $offlineFile -Value $off -Encoding ASCII
                L "QQ 协议离线（连续 $off 次）"
                if ($off -ge 3) {
                    Set-Content -LiteralPath $offlineFile -Value '0' -Encoding ASCII
                    RestartLlbot
                    Start-Sleep -Seconds 60
                }
            } elseif ($online -eq $true) {
                if (Test-Path $offlineFile) {
                    $prev = (Get-Content -LiteralPath $offlineFile -Raw).Trim()
                    if ($prev -ne '0') { L "QQ 协议恢复在线（之前离线 $prev 次）" }
                    Set-Content -LiteralPath $offlineFile -Value '0' -Encoding ASCII
                }
                if (Test-Path $hangFile) {
                    $prevHang = (Get-Content -LiteralPath $hangFile -Raw).Trim()
                    if ($prevHang -ne '0') { L "核心恢复响应（之前无响应 $prevHang 次）" }
                    Set-Content -LiteralPath $hangFile -Value '0' -Encoding ASCII
                }
            }
        }
        Start-Sleep -Seconds 45
    }
    # 寿命到期：自续命（派生一个脱离父进程的新实例），避免 12 小时后彻底失守
    L "守护到达寿命上限，派生新实例续命"
    $renewing = $true
    $vbs = Join-Path $repoRoot 'run-hidden.vbs'
    try {
        if (Test-Path $vbs) {
            Start-Process -FilePath 'wscript.exe' -ArgumentList ('"{0}" "{1}" --renew' -f $vbs, $PSCommandPath) -WindowStyle Hidden
            L "续命：经 run-hidden.vbs 派生新守护"
        } else {
            Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" --renew' -f $PSCommandPath) -WindowStyle Hidden
            L "续命：直接派生新守护（无 vbs）"
        }
        # 确认新实例真的接管了 pidfile；没接管就让看门狗稍后补拉（旧代码这里留了个竞态坑）
        Start-Sleep -Seconds 6
        $np = ''
        if (Test-Path $pidFile) { $np = (Get-Content -LiteralPath $pidFile -Raw).Trim() }
        if ($np -match '^\d+$' -and $np -ne [string]$PID) { L "续命成功：新守护 pid=$np" }
        else { L "续命未确认（pidfile='$np'），看门狗稍后会补拉" }
    } catch {
        L ("续命失败: " + $_.Exception.Message)
    }
    Start-Sleep -Seconds 2
} finally {
    # 只删自己的 pidfile：旧实例退出时若不检查，会把刚续命的新实例 pid 删掉 → 看门狗误判守护已死
    # → 同时跑起两个守护。2026-12-05 21:29 那次续命后 3 分钟被重拉就是这个竞态。
    if (-not $renewing) {
        try {
            if (Test-Path $pidFile) {
                $mine = (Get-Content -LiteralPath $pidFile -Raw).Trim()
                if ($mine -eq [string]$PID) { Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue }
            }
        } catch {}
    }
}
