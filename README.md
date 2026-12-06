# 大肥鱼（DaFeiYu）

一个「一条鱼专门说话、一条鱼专门工作、两者时刻联系」的 QQ 机器人方案：

- **LLBot（LuckyLilliaBot）** 负责 QQ 协议层：direct 模式直连签名服务，登录态持久、免反复扫码 —— 专门说话的那条鱼。
- **DSH（DeepSeek Harness）** 负责 AI 干活：收到 QQ 消息后出结果 —— 专门工作的那条鱼。
- **OneBot11 桥**（本项目，独立 node 进程）在两者之间时刻传话，并且自己会重连。
- **无窗口守护**（本项目 daemon.ps1）只在进程真的不见了才补拉，不杀 QQ、不弹窗、不定时重拉。

## 它解决了什么

| 旧痛点 | 本方案 |
|---|---|
| QQ 机器人工作一会就断链 | LLBot direct 模式直连签名服务，登录态持久；桥在 LLBot/DSH 换端口或重启后自己重连 |
| 反复扫码登录 | 首次登录后 auth_token + 已保存 session 免反复扫码，重启只做 session 恢复 |
| 定时脚本反复重拉、任务栏空白窗口、屏幕闪烁 | 单个登录触发的无窗口守护；检查不到进程才补拉，全程隐藏控制台 |
| 两条鱼抢同一个号、抢同一批消息 | LLBot 走 direct 协议不占 QQ 客户端，本机 QQ 可正常登录自己的号；Coopanion 等其它机器人侧不要再连 3001 |
| 只会发文字 | 桥支持语音条（[[语音:...]]，Windows 离线 SAPI 合成）、QQ 小黄脸（[[表情:...]]） |

## 架构

    QQ 服务器
       |  (nt-protocol, direct + 签名服务)
    LLBot (LuckyLillia.exe --plugin nt-protocol --plugin onebot11)
       |  OneBot11 HTTP :3000 / WS :3001
    DSH 桥 (bridge/qfish-link.mjs, 独立 node 进程)
       |  DSH /api/session/prompt  与  /api/remote.mux
    DSH 会话（AI 干活）  →  回复原路返回 QQ

## 组件与依赖

| 组件 | 说明 | 许可证 |
|---|---|---|
| LuckyLilliaBot (LLBot) | QQ 机器人框架，第三方，需另行下载 | 其自身许可证 |
| @luckylillia-dev/plugin-nt-protocol | LLBot 的 QQ 协议插件（direct 模式需签名服务 token） | GPL-2.0 |
| @luckylillia-dev/plugin-onebot11 | LLBot 的 OneBot11 适配器 | GPL-2.0 |
| @luckylillia-dev/plugin-ffmpeg | 可选。发语音条必需（把 wav/mp3 转 SILK），见下方「语音条」 | GPL-2.0 |
| scripts/ | 本项目：无窗口守护、启动项安装、隐藏运行器 | MIT |
| bridge/ | 本项目：DSH 桥（OneBot11 收 → DSH 会话投 → 回发 QQ） | MIT |

## 快速开始

### 1. 准备 LLBot

下载 LuckyLilliaBot，装好 nt-protocol 与 onebot11 插件，并确认：

- nt-protocol：`mode: direct`、`signCDN: china`、`autoLoginUin: 你的机器鱼QQ号`
- onebot11：HTTP `:3000`、WS `:3001` 打开

到签名服务（auth.luckylillia.com）注册拿 Auth Token（GitHub 登录 → 填用途 → 等审核），
然后在 LLBot WebUI（默认 http://127.0.0.1:3080）录入 token。

### 2. 桥配置

    copy bridge\config.example.json bridge\config.json

填 `qqOwners`（允许唤醒机器人的 QQ 号）、`bridgeCwd`（桥接会话工作目录）、`oneBotWs`（一般留默认 `ws://127.0.0.1:3001`），`dshBase` 留空会自动发现 DSH 端口。`chat`（拟人化出站：去 Markdown/HTML、切气泡、模拟打字停顿、`quoteReply` 引用牢大那条消息、`nightSlowdown` 深夜放慢语速、`debounceMs` 连发合并、`ackMs` 慢任务先垫一句）、`voice`（语音条，`engine` 填 `sapi` 用 Windows 离线音色 / `edge` 用在线 edge-tts）、`sticker`（表情，`index` 是表情索引 JSON、`mediaDir` 是表情素材目录、`onlyGif` 只收 gif）都有默认值，按需改。嵌套段是**逐键深合并**的，只写想改的键即可；桥在每个 prompt 尾巴自动附上当前时间与时段语气提示。

### 3. 无窗口守护（推荐）

`scripts/daemon.ps1` 顶部默认值是占位符（不含本机绝对路径）。复制 `scripts/daemon.local.example.ps1` 为 `scripts/daemon.local.ps1` 并填你自己的 LLBot 目录、node 路径、日志目录（`daemon.local.ps1` 不入库），然后：

    powershell -ExecutionPolicy Bypass -File scripts\install-startup.ps1

它会往「当前用户登录启动文件夹」写一个隐藏启动项（普通权限即可，不需要管理员），
登录后自动常驻：每 45 秒看一眼 LLBot 与桥，缺哪个补哪个，都在就什么都不做。

> 为什么不用计划任务：注册这类任务通常需要管理员权限；登录启动文件夹 + `run-hidden.vbs` 同样无窗口，
> 而且失败面更小。想用计划任务的话，`scripts/install-llbot-task.ps1`、`install-bridge-task.ps1` 仍保留。

### 4. 语音条（可选）

Windows 自带离线 TTS（SAPI，例如 `Microsoft Huihui Desktop`）负责合成 wav，
再由 LLBot 的 ffmpeg 插件转成 SILK 发给 QQ。需要：

1. 安装 `@luckylillia-dev/plugin-ffmpeg` 到 LLBot 的 `data/plugins/` 并在 `plugins.json` 里登记 + 信任。
2. **坑**：该插件默认把原生库解压到 `%TEMP%\lucky-lillia-ffmpeg`，在某些机器上会
   `EPERM: operation not permitted, mkdir ...`。修法是让缓存目录落到插件自己目录下：
   在 `plugin-ffmpeg/lib/index.js` 里把
   `require(loaderPath).loadNative(nativeRoot)`
   改成
   `require(loaderPath).loadNative(nativeRoot, { cacheDir: fileURLToPath(new URL('../native/.cache/', import.meta.url)) })`。

桥里的语音能力：模型回复写 `[[语音:要说的话]]` 就发语音条；合成失败会自动退回文字。
若想用在线音色（edge-tts），把 config 里 `voice.engine` 设为 `edge` 并装 `edge-tts`（依赖网络，不稳）。

### 5. 表情

回复里写 `[[表情:情绪词]]`。桥优先用本地表情目录（config 里的 `sticker.dir`，只收 gif），
找不到就退回 QQ 自带小黄脸（face）。**不会**去随机发你收到的私人图片。

## 测试（无需 QQ）

没登录 QQ 也能验证桥的全闭环（QQ → DSH → QQ）：

    node bridge/test/mock-onebot.mjs

mock 会在 127.0.0.1:3000/:3001 起一个假 OneBot11，向每个 WS 连接推一条「桥测试」私聊，
若桥闭环成功会打印「✅ 桥闭环成功」。

## 排障

- **「机器人频繁断链」先分清是「真掉线」还是「探针误报」**：别拿 `get_login_info` 的响应延迟当在线判据——它会穿过协议插件、被签名服务卡顿拖慢。要看真实在线状态，用 `GET http://127.0.0.1:3000/get_status`，返回的 `data.online` 才是协议层在线状态，而且不排队、不卡。
- **签名服务抖动**：direct 模式依赖 `auth.luckylillia.com` 的签名服务，偶发 HTTP 500（`auth lookup failed`）/ 524 会短暂拖慢协议层，导致一条消息慢几秒——这是外部依赖，不是本桥的问题。可在 LLBot 里把 nt-protocol 的 `signCDN` 在 `cf` / `china` 之间切换试试。
- **桥不回复**：桥会在 DSH 重启换端口后自己重发现重连（最多探测 60 秒）；`bridge/bridge.log` 现在带日期（`MM-DD HH:mm:ss`），看它比看控制台清楚。
- **被踢号/双开互踢**：确保只有 LLBot 一个协议端在跑，本机不要再开 NapCat 等其它 OneBot 端连 3001。

## 隐私

仓库不含任何账号、QQ 号、密钥、token 或本机绝对路径。本机路径走 `scripts/daemon.local.ps1`（`.gitignore` 排除，不入库）；桥的 `config.json`、DSH 凭据文件同样不入库。

## 许可

本项目（scripts/ + bridge/）MIT；LLBot 及其插件为各自许可证（nt-protocol / onebot11 / ffmpeg 均为 GPL-2.0）。
