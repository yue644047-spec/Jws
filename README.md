# Jws

最新工程架构以 [电脑端工作台工程架构方案（v0.7）](docs/system-design-v0.7.md)、[V1.0 大版本路线图与物联网演进方案](docs/roadmap-v1.0.md)、[总体架构实施计划与量化进度（Plan）](docs/PLAN.md) 与 [可交互架构图](diagrams/system-architecture/index.html) 为准；底层端口与数据归属约束见 [系统总体架构 v3](docs/system-design-v3.md)，v4 同心工作流参考见 [系统总体架构 v4](docs/system-design-v4.md)，DSH 工具拆分背景见 [工具拆分说明](docs/dsh-tools-extraction.md)。

电脑端 **0.10.0**、安卓 **0.3.0** 新增手机提醒通道：一次加密配对，自动重连，离线保留提醒，并区分「待发送」「手机系统已发布」「已打开」。币圈预警与临近事项均可下发；电脑与手机共用原静默和提醒额度。电脑工作台「手机提醒」可配置已有公网 HTTPS 入口、生成配对文件、发送测试和核对回执。当前采用安卓常驻连接，未接入厂商推送或云账号；OPPO 真机送达与公网入口需在部署时验收。具体操作见 [安卓说明](android/README.md#接收电脑提醒030)。

电脑端0.9.0新增**国际事件跟踪、独立提前预警与动态权重**：BBC国际/商业、德国之声、半岛电视台补充国际消息；快讯每5分钟独立扫描，不等待DeepSeek预测结束。BLS/FOMC官方日程分层事前提醒，事件保留发现时间及升级/缓和演变。BTC、ZEC、ETH分别结合1小时、4小时和日线结构、资金费率与持仓量，按消息时效、来源、冲击和消化判断动态融合；每日24小时预测与复盘继续保留。新闻自动中文归档，夜间静默和提醒额度保持原设置。范围与边界见[币圈Agent说明](docs/crypto-agent.md)。

鸿蒙、安卓手机采集到常开的 Windows 电脑，本机工作台继续跟踪承诺、待办、会议与取件事项。原文保留为 Markdown，本地 Ollama 负责可选的分类整理。

## 个人工作台

桌面端默认打开的就是个人工作台：项目空间、会话、知识库、全局问答。界面源码在 `workbench/frontend/`，服务端在 `workbench/server/`，入口是 `workbench/start.mjs`。

工作台不再依赖 `workbench/separate-kernel.mjs`（该脚本已删除），也不再调用 `dsh` 命令。当前启动方式：

```powershell
pnpm start          # 生产模式，启动 Hub + 工作台服务 + 前端
pnpm dev            # 开发模式，带前端热更新
```

工作台与 Hub 共用同一份知识大脑数据（`hub/data/brain/local-brain.json`）。同一进程内复用同一个知识大脑实例；若独立 Hub 已占用端口，工作台会带 token 请求 `/api/identity` 校验服务标识与 `dataDir`，一致则通过本机接口复用该 Hub，无法确认身份或数据目录不一致时停止共享写入并记录原因。本地数据文件损坏时保留原文件并报错，不会以空状态覆盖。

托盘菜单可以打开 Jws 自己的面板（交办、收集箱、币圈研究、手机提醒）。服务没起来时，主窗口会显示这个面板，标题写「个人工作台未连接」，原因记在 `artifacts/desktop/desktop.log`。

启动参数、数据位置、安全边界与验证方法见 [workbench/README.md](workbench/README.md)。

## 项目编码与验收

最新的分级协作目标见 [JWS 个人总控架构图](diagrams/jws-overview/architecture.html)；图中区分了已经接入的能力与仍待实现的自动分级和双验收。

桌面工作台的「项目」页可以选择 `D:\app` 下的项目，点击「Codex 总控」发起任务。Codex 整理需求并派发给 DeepSeek Harness 工作台；DeepSeek 返回后，Codex 独立检查代码和测试，必要时向同一会话发送返工要求。Jws 的交办详情显示工作台会话、执行过程和验收结果。DeepSeek 返回本身不代表验收通过。

运行前需要已安装并登录的 Codex CLI，以及本机的 `D:\app\luyou`。工作台服务由 `pnpm start` 启动，不再需要单独拉起 DeepSeek 工作台。

从项目页提交需求后，Codex 规划、DeepSeek 开发、Antigravity 验收在同一线程内推进。需要提交和推送时，在交办表单中勾选对应选项；只推送本轮可归属且已审阅、内容未变化的文件，要求已有初始提交和当前分支的上游，任务前已有改动、任务期间新暂存内容或验收后内容变化都会停止交付。取消 Jws 的 Codex 总控不会自动停止已经派发的会话；请在工作台核对该会话。

该入口当前使用 Codex CLI 规划、DeepSeek 开发、Antigravity 验收。桥接检查只表示进程存在，不验证模型登录或网络。该总控流程目前只支持即时任务；Jws 原有 DeepSeek 统筹和定时交办仍可使用。总控程序与 Git 验收约束见 [个人总控说明](../luyou/README.md)。

开发验证（在 Jws 根目录执行）：

```powershell
pnpm run test:hub
pnpm run test:workbench      # 覆盖 workbench/test/*.test.ts 与 host.test.mjs
pnpm run test:desktop
pnpm run typecheck:frontend
pnpm exec tsc -p workbench/tsconfig.json
pnpm run build:frontend
```

`scripts/test-managed-workbench.mjs`、`scripts/check-workbench-kernel.mjs` 与 `workbench/separate-kernel.mjs` 已随旧内核一并删除，不再可用。

电脑端 0.3.0 新增**事项跟进工作台**：从明确表达中提取责任人和时间，关联已采集资料，准备可编辑草稿，到时请求 Windows 提醒，完成后停止提醒并保留过程。含糊表达与模型建议进入待确认区。当前资料关联基于本机记录，草稿使用规则模板；完整能力和边界见 [事项跟进说明](docs/assistant-workflow.md)。

电脑端 0.4.0 新增**多 Agent 协作运行时**：一条交办拆给统筹、工作、记忆、安排、执行五个角色，取背景、查时间冲突、写草稿和清单；对外动作只登记待确认，过程和失败可在工作台「协作」页回看，服务重启后能接着跑。当前产物是规则模板，不调用模型生成；范围、接口与边界见 [协作运行时说明](docs/agent-runtime.md)。

电脑端 0.5.0 新增**OKX 行情感知**：每 60 秒读取 OKX 公开行情（BTC、ETH、ZEC），按到价或 24 小时涨跌幅规则触发，把事件写成收集箱来源；触发时弹一次电脑提醒（遵守静默，每小时最多一次），其余时间只记录。只看公开数据，不登录、不下单；配置与边界见 [行情感知说明](docs/external-market.md)。

电脑端 0.6.0 新增**币圈 Agent**：自动汇集 BTC、ZEC、ETH 的日线、宏观数据和公开资讯，通过 DeepSeek API 进行研究、反向复核与综合说明，保存证据、历史判断、重要变化预警及 7/30 天复盘。模型故障和来源缺口会明确显示；模型只接收本模块公开资料。后续版本已升级为一日预测，并加入手机提醒通道。使用、模型配置与实际口径见 [币圈 Agent 说明](docs/crypto-agent.md)。

第二大脑的 [完整多 Agent 协作方案](notes/jarvis-多Agent协作方案.md)写清功能、职责、任务交接、数据归属、三端部署及分阶段验收。[v2.3 功能图册](diagrams/second-brain/index.html)沿用浅色和横向分层，提供十二个视图。核心是一个统筹 Agent 协调每项功能的负责 Agent，共享记忆、任务与工具；当前确定币圈、项目、工作三个专题，其他五项为候选。阶段 01 已在本机中枢落地，阶段 02 已实现币圈专题的电脑端链路，项目活动记录、完整工作采集和手机推送仍待建设；图册使用与范围见 [架构说明](diagrams/second-brain/README.md)。

安卓 0.2.0 新增**自动通知监听、新短信接收、验证码识别和 Windows 剪贴板**；完成系统授权后无需逐条输入或截图。自动采集与平台限制见 [自动收集说明](docs/automatic-collection.md)。两端已有屏幕采集与持久化队列；鸿蒙的自动通知/短信尚未实现，工程仍待 SDK 编译。OPPO 已由用户确认更新并授权，完整手机到电脑的自动上报仍待验收。

## 运行电脑接收端

需要 Node.js 24.14 或更高版本，无需安装第三方依赖。在项目目录执行：

```powershell
.\Start-Hub.ps1
```

也可以进入 `hub` 后执行 `npm start`。首次启动自动生成 `hub/config.json`，其中 `token` 是手机需要填写的接收密钥。配置和数据已排除在源码提交之外，日志不打印密钥。

- Hub 默认端口：`7788`（供手机与本机接口访问，需 Bearer Token）。
- 个人工作台地址：由 `pnpm start` 在 `127.0.0.1` 上动态分配随机端口，并在启动日志 `__JWS_WORKBENCH_URL__` 中输出（也可用 `--port` 固定）；[http://127.0.0.1:7787](http://127.0.0.1:7787) 为 Hub 自带的遗留静态看板，仅作本机健康与旧版入口参考。
- 健康检查：`http://127.0.0.1:7788/api/health`。
- 原始数据与归档：`hub/data/raw/`、`hub/data/items/`。
- 事项状态与导出：`hub/data/assistant/`；协作状态、记忆和产物：`hub/data/runtime/`；行情状态与快照：`hub/data/external/`；币圈报告和复盘：`hub/data/crypto/`。
- 在 `config.json` 中将 `enableAi` 设为 `false` 可只接收、归档并使用规则分类；Ollama 不可用时仍会先确认接收并保留原文。协作运行时不依赖模型。

手机接收地址填写手机可访问的电脑地址，如局域网 `http://电脑IP:7788` 或已配置好的花生壳公网 HTTPS 地址。公网地址和端口映射需在实际部署电脑上配置，代码没有自动创建外网映射。地址中不要附加 `/api/items`。

独立演示可运行 `node scripts/start-demo.mjs`，随后打开 `http://127.0.0.1:7790`（协作页 `#work`）。演示数据在 `artifacts/jarvis-demo/`，不会发系统提醒或改剪贴板；按 `Ctrl+C` 停止。

## 手机工程

| 平台 | 工程 | 工具和产物 | 当前验证 |
| --- | --- | --- | --- |
| 鸿蒙原生 | [mobile/](mobile/README.md) | DevEco Studio；ArkTS/ArkUI + C++；HAP | 配置、资源和队列核心检查通过；SDK 编译、签名、真机待验证 |
| 安卓原生 | [android/](android/README.md) | Android Studio 或根目录 `Build-Android.ps1`；Java；APK | Android SDK 35 编译、调试签名校验、队列故障恢复检查通过；真机待验证 |

鸿蒙用 DevEco Studio 打开 `mobile/`，兼容基线为 HarmonyOS 5.0 API 12，当前为 arm64 真机配置，需自己的调试签名。安卓用 Android Studio 打开 `android/`，兼容 Android 10/API 29 及以上；Windows 已安装 JDK 和 SDK 时可直接执行：

```powershell
.\Build-Android.ps1
```

产物为 `artifacts/android/Jws-android-debug.apk`，调试密钥仅保存在被忽略的 `artifacts/` 中。两个安装包分别用于对应系统；纯血鸿蒙安装原生 HAP。详细安装步骤分别见两端 README。

开始采集需用户在系统屏幕捕获弹窗中授权。授权会话中，手机每隔 15 秒尝试保存一帧；相同画面跳过。画面和队列记录先写入手机应用目录，随后手机主动请求电脑接口。系统停止会话后需重新发起授权。

安卓支持系统授权后的通知监听与新短信广播，另支持文字分享、前台点击粘贴。鸿蒙仍只有屏幕采集和手动入口，尚无自动通知/短信实现。屏幕画面、新短信广播和历史短信数据库是不同能力；本项目不读取历史短信数据库。后台、锁屏和耗电仍需分别实测。

## 验证

```powershell
cd hub
npm test
cd ..
cd workbench
npm test
cd ..
node scripts/check-mobile.mjs
node scripts/test-android-core.mjs
```

接收服务测试覆盖两端来源、设备隔离、跨重启幂等、图片和鉴权；鸿蒙队列与安卓实际文件队列分别检查离线、重启、确认丢失、错误确认和补发。安卓核心检查需要 JDK 17 或 21。静态检查校验两套工程的配置、资源和入口，不能替代平台编译或真机验证。

协作运行时测试（`hub/test/runtime.test.ts`）覆盖：一条交办分派给四个角色、依赖与并行、材料引用与覆盖范围、确认和拒绝两种结果、产物不重复、敏感来源跳过、取消、服务重启后重新排队，以及工作台接口的完整往返。它验证的是规则链路和状态恢复，不代表后续阶段的模型规划、项目台账或手机推送已经实现。

OKX 行情测试（`hub/test/external.test.ts`）用假接口覆盖解析、规则命中、触发去重与重新布防、静默、失败恢复、重启恢复和配置校验；不依赖外网，也不代表真实接口在长期运行下的限速与稳定性已经验收。真实接口只在启动后由行情页显示，失败会在页面写明。

两端共用 `POST /api/items` 和匹配 `device + clientId` 的持久化确认；`source` 分别为 `harmonyos`、`android`。接口细节见 [接收协议](docs/harmonyos-integration.md#接收协议)，平台差异见 [双平台实施与验收](docs/mobile-platforms.md)。
