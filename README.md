# 大肥鱼（DaFeiYu）

一个「一条鱼专门说话、一条鱼专门工作、两者时刻联系」的 QQ 机器人方案：

- LLBot（LuckyLilliaBot）负责 QQ 协议层：稳定登录、免反复扫码、常驻不掉线 —— 专门说话的那条鱼。
- DSH（DeepSeek Harness）负责 AI 干活：收到 QQ 消息后出结果 —— 专门工作的那条鱼。
- OneBot11 桥（本项目 bridge，独立 node 进程）在两者之间时刻传话。

## 它解决了什么

| 旧痛点 | 本方案 |
|---|---|
| QQ 机器人工作一会就断链 | LLBot direct 模式直连签名服务，登录态持久，autoLoginUin 掉线自动重登 |
| 反复扫码登录 | 首次扫码后 auth_token + autoLoginUin 免反复扫码 |
| 定时脚本反复重拉、任务栏空白窗口、屏幕闪烁 | 单个登录触发的常驻守护（WMI 分离启动 + 窗口自动隐藏），无定时重拉、无弹窗 |

## 架构

    QQ 服务器
       |  (nt-protocol, direct + 签名服务)
    LLBot (LuckyLillia.exe --plugin nt-protocol --plugin onebot11)
       |  OneBot11 HTTP :3000 / WS :3001
    DSH 桥 (bridge/onebot11-bridge.mjs, 独立 node 进程)  <-- 消息双向流转
       |
    DSH 会话（AI 干活）

## 组件与依赖

| 组件 | 说明 | 许可证 |
|---|---|---|
| LuckyLilliaBot (LLBot) | QQ 机器人框架，第三方，需另行下载 | 其自身许可证 |
| @luckylillia-dev/plugin-nt-protocol | LLBot 的 QQ 协议插件（direct 模式需签名服务 token） | GPL-2.0 |
| @luckylillia-dev/plugin-onebot11 | LLBot 的 OneBot11 适配器 | GPL-2.0 |
| scripts/ | 本项目：无窗口常驻守护 + 计划任务注册 | MIT |
| bridge/ | 本项目：DSH 桥（独立 node 进程，收 OneBot11 -> 投 DSH 会话 -> 回发 QQ，DSH 重启自愈重连） | MIT |

## 快速开始

### 1. 准备 LLBot
下载 LuckyLilliaBot，装好 nt-protocol 与 onebot11 插件。

### 2. 无窗口守护
编辑 scripts/start-llbot.ps1 顶部 llbotExe 指向你的 LuckyLillia.exe，然后：

    powershell -ExecutionPolicy Bypass -File scripts/install-llbot-task.ps1

install-llbot-task.ps1 会注册一个「登录触发、无窗口」的 LLBot 守护计划任务，替代旧式定时重拉。

### 3. QQ 登录（一次性）
- nt-protocol 配置 mode: direct、signCDN: china、autoLoginUin: 机器鱼QQ号。
- 到签名服务 auth.luckylillia.com 注册拿 Auth Token（GitHub 登录 -> 填用途 -> 审核）。
- 在 LLBot WebUI（默认 http://127.0.0.1:3080）录入 token，或写入 plugin-data/.../auth_token.txt。

### 4. OneBot11 桥（本项目核心）
1. onebot11 插件 config.connect 开 HTTP :3000 与 WS :3001。
2. 复制 bridge/config.example.json 为 bridge/config.json，填 dshBase / qqOwners / botQq 等（dshBase 留空会自动发现 DSH 端口）。
3. 注册桥守护任务（登录触发一次，桥自带自愈重连，无需定时重拉）：

    powershell -ExecutionPolicy Bypass -File scripts/install-bridge-task.ps1

## 测试（无需 QQ）

没登录 QQ 也能验证桥的全闭环（QQ -> DSH -> QQ）：

    # 桥已在跑的前提下，另开一个终端：
    node bridge/test/mock-onebot.mjs

mock 会在 127.0.0.1:3000/:3001 起一个假 OneBot11，向每个 WS 连接推一条「桥测试」私聊，
若桥闭环成功会打印「✅ 桥闭环成功」并在 HTTP 侧捕获 /send_private_msg 回发（大肥鱼回复「桥通了」）。

## 隐私
仓库不含任何账号、QQ 号、密钥、token 或本机绝对路径。部署时改 scripts/start-llbot.ps1 里的路径为你自己的。

## 许可
本项目（scripts/ + bridge/）MIT；LLBot 及其插件为各自许可证（OneBot11/nt-protocol 插件 GPL-2.0）。