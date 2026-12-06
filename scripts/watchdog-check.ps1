# DaFeiYu 守护自愈 watchdog：守护死了就拉（schtasks 每 5 分钟跑一次）
# 默认路径相对仓库；本机真路径与 daemon.ps1 共用 scripts\daemon.local.ps1（不入库）。
$ErrorActionPreference = 'Continue'
$repoRoot = $PSScriptRoot
$daemon   = Join-Path $repoRoot 'daemon.ps1'
$pidFile  = Join-Path $repoRoot '.daemon.pid'
$log      = Join-Path $repoRoot 'daemon.log'
if (Test-Path (Join-Path $repoRoot 'daemon.local.ps1')) {
    . (Join-Path $repoRoot 'daemon.local.ps1')   # 覆盖 $pidFile/$log 等为真路径
}
$alive = $false
# ① pidfile 指向的进程还活着
if (Test-Path $pidFile) {
    $old = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ($old -match '^\d+$') {
        $p = Get-Process -Id ([int]$old) -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -eq 'powershell') { $alive = $true }
    }
}
# ② pidfile 丢了/过期，但守护进程其实还在（续命竞态会造成重拉出双守护）
if (-not $alive) {
    $running = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like '*daemon.ps1*' }
    if ($running) { $alive = $true }
}
if ($alive) { exit 0 }
# 守护死了（或 pidfile 失效）→ 拉新守护
try {
    Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-WindowStyle','Hidden','-ExecutionPolicy','Bypass','-File',('"' + $daemon + '"') -WindowStyle Hidden
    Add-Content -LiteralPath $log -Value ("[{0}] watchdog: 守护已死，重拉" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')) -Encoding UTF8
} catch {}
