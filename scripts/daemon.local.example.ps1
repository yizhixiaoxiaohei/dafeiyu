# 复制本文件为 daemon.local.ps1 并填你自己的路径（daemon.local.ps1 不入库，绝不进仓库）。
# daemon.ps1 顶部默认值是占位符；本文件存在时会被 dot-source 覆盖下面的变量。
# 不需要改的项可以删掉该行，保留 daemon.ps1 的占位默认。

# 日志与状态文件（放哪都行，建议放仓库外或仓库内的隐藏目录）
# $log      = '<你的日志目录>\dafeiyu-daemon.log'
# $pidFile  = '<你的目录>\.dafeiyu-daemon.pid'
# $failsFile= '<你的目录>\.dafeiyu-daemon.fails'
# $offlineFile = '<你的目录>\.dafeiyu-daemon.offline'

# LLBot 安装目录（其下的 cli/LuckyLillia.exe）
# $llbotDir = '<LLBot 目录>\cli'
# $llbotExe = Join-Path $llbotDir 'LuckyLillia.exe'

# node 可执行文件绝对路径（桥用 node 跑）
# $nodeExe  = '<node.exe 绝对路径>'
