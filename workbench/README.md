# 个人工作台（Jws 托管）

个人工作台的界面源码、私有插件、入口和数据都归 Jws。DeepSeek Harness（下称 DSH）只提供官方引擎程序与模型调用。两边的数据互不读写，可以同时开着。

## 怎么用

模型选择为 **DeepSeek Flash**（API ID `deepseek-flash`）和 **DeepSeek Pro**（API ID `deepseek-v4-pro`），默认使用 Flash。前端选项、服务端校验和默认配置共用 `shared/models.ts`，Flash 请求会原样发送。旧会话中的 `deepseek-chat`、`deepseek-reasoner` 和旧 Flash 别名会迁移为当前 Flash；已有 Pro 选择保持不变。官方模型列表见 [DeepSeek API 文档](https://api-docs.deepseek.com/api/list-models/)。

「设置 → 插件市场」统一管理交互问答、任务计划、搜索、网页与文档读取、Git、项目验证和知识检索；精选预设可一键安装、卸载，也能导入导出插件包，或按模板生成新的可调用插件。同页的「DSH 插件市场」会启动独立的 DeepSeek Harness 运行时，浏览索引源、启停官方组合包，并通过 npm/Git 安装第三方 DSH 插件；插件工具以 `dsh_` 前缀加入 Agent 工具目录。第三方代码以当前用户完整权限运行，安装前需显式确认。Agent 提问后会等待你提交回答，再继续当前执行。范围、扩展入口和验证方法见 [插件工厂说明](../docs/plugin-factory.md)。

双击桌面上的「个人工作台」，或运行 `.\Start-Workbench.ps1 -Dev`。桌面按钮默认启用实时热更新（Vite HMR）：修改 `workbench/frontend/src/` 下的代码并保存后，工作台界面会即时更新，无需重新打包或重启；窗口内也可用 `F5` / `Ctrl+R` 刷新、`F12` 开关开发者工具。如需运行静态构建产物版，可执行 `.\Start-Workbench.ps1` 或 `.\Install-Workbench.ps1 -NoDev`。

托盘菜单里有「打开 Jws 面板」，那是 Jws 自己的交办、收集箱、币圈等页面。只想开面板：

```powershell
.\Start-Workbench.ps1 -Panel
```

## 抖音直播弹幕互动

顶部「直播模式」打开弹幕互动控制区，可框选自己直播伴侣的弹幕区域，使用本机 Umi-OCR 识别、去重和挑选问题，再由 Jws 现有模型生成回答。支持人工检查后播出、自动回复、系统语音和独立字幕窗口。首次安装、操作与验证见 [直播互动说明](../docs/live-interaction.md)。

## 项目管理 Agent

左侧「项目管理」用于集中维护多个项目的目标、优先级、阻塞和下一步，并调度资料收集、信息分析、算法撰写和项目拆解 Agent。协作按任务依赖执行，产物按项目保存；失败可续接，生成的代码和方案可以转入研发会话继续实施。详见 [使用说明与执行范围](../docs/project-management-agent.md)。

## 数据在哪

| 东西 | 位置 |
| --- | --- |
| 工作台会话、阶段与产物 | `hub/data/studio/` |
| 知识大脑（工作台与 Hub 共用） | `hub/data/brain/local-brain.json` |
| 事项、协作、行情、币圈数据 | `hub/data/assistant/`、`hub/data/runtime/`、`hub/data/external/`、`hub/data/crypto/` |
| 前端源码与构建产物 | `workbench/frontend/`、`workbench/dist/`（不进版本库） |

工作台与 Hub 共用同一份知识大脑数据，因此同一时刻只允许一个写入方。本地数据文件损坏时保留原文件并报错，不会以空状态覆盖。

## 启动方式

```powershell
pnpm start     # 生产模式
pnpm dev       # 开发模式（前端热更新）
```

`workbench/separate-kernel.mjs` 已删除，不再需要单独分离内核数据。工作台服务与 Hub 共用同一份知识大脑数据（`hub/data/brain/local-brain.json`）：

- 同一进程内注入并复用同一个知识大脑实例。
- 独立 Hub 已占用端口时，通过带 token 校验的本机接口复用该 Hub；无法确认身份或数据目录不一致时停止共享写入并记录原因。
- 本地数据文件损坏时保留原文件并报错，不会以空状态覆盖。

## 第四道复核（Trae Agent）

研发流水线默认是 Codex 规划 → DeepSeek 实施 → Antigravity 验收。设置 `JWS_TRAE_REVIEW=1` 后，Antigravity 通过之后再跑一道 Trae Agent 独立复核，形成第四道门；保持默认关闭时流水线行为完全不变。`JWS_TRAE_MAX_STEPS` 控制单次复核的步数预算（1～400，默认 80）。

开启前需要本机有两样东西：`trae-cli`（`uv tool install trae-agent` 装出来，另外要补 `docker`、`pexpect`、`pydantic<2.12`）和一个 OpenAI 兼容的模型凭证（复用 `JWS/hub/model-api.env` 或 `DEEPSEEK_API_KEY`）。缺任意一个时，阶段会标记为跳过或工具故障，不会让任务假装通过。

行为约定：

- 复核报告落盘为 `05-trae-review-r<N>.md`，与 Antigravity 报告并列。
- 结论只认最后一行 `DECISION: PASS` / `DECISION: REWORK`。PASS 继续；REWORK 带着复核意见进入下一轮返工；缺标记一律按「结论不明确」挂起等你判定，不猜。
- Trae 进程本身报错会重试 2 次，仍失败则标记「复核工具故障，未取得复核结论」并等待人工介入，不把工具故障算成代码不合格。
- Trae 两个平台都保留 `bash` 工具：它要自己跑构建和测试。Windows 的崩溃根因是 trae-agent 用 `cmd.exe` 承接命令却按严格 UTF-8 解码，中文环境的 GBK 输出必然抛 `UnicodeDecodeError`。启动前会给本机 trae-agent 打一个幂等补丁（`workbench/server/trae-patch.ts`），把两处 `stdout._buffer.decode()` 换成「UTF-8 失败退回 GB18030」；补丁装不上时才降级为只给编辑工具。

## 开发阶段换人（Trae Agent 写代码）

流水线的实施环节默认由 DeepSeek 承担（它自己调用工具改文件）。设置 `JWS_DEV_AGENT=trae` 后，这道工序整段交给 Trae Agent CLI：它同样能读写文件、跑命令，一轮调用即为整轮，没有 DeepSeek 那套「工具步数续接」。两道开关彼此独立——`JWS_DEV_AGENT=trae` 不会顺带打开第四道复核，`JWS_TRAE_REVIEW=1` 也不会改变开发执行者。

行为约定：

- 阶段表里开发阶段变成 `trae_dev`（显示名「工作区开发实现（Trae Agent）」），产物落盘为 `03-trae-dev-r<N>.md`。
- Trae 进程异常退出时，阶段标记 failed、线程挂起为 `dev_tool_failure`，并且**不会**拿没改动过的代码进验收——直接等你介入。
- 返工轮会重新调用 Trae 开发并产出 `r<N+1>`，与 DeepSeek 分支一致。
- 服务重启导致验收中断后再继续，开发阶段标记为 skipped，沿用已有产物，不会重跑开发改动工作区。
- 交付取证、证据收集、阶段跳过判定统一走 `workbench/server/dev-stage.ts` 的 `isDevStageId`，换开发 agent 不需要再改这些地方。


## 测试入口

DeepSeek 每批最多执行 36 轮模型调用，达到上限后默认在原有工具上下文中自动续接，最多续接 2 次，总计最多 108 轮；一轮可以包含多个工具操作。续接保留原始工具结果，不会另起一次任务。用完额度后会保存进展并显示「待确认」，点击「继续执行」接着处理，未收尾结果不会标成完成。自动拆解会保留任务树，继续时跳过已完成子任务。模型输出截断与执行轮次耗尽分别记录；研发流水线不会在引擎已经耗尽续接额度后再叠加一组续接。

直接调用执行器时，`maxSteps` 设置每批轮次（1～64），`maxContinuations` 设置自动续接次数（0～10，默认 2）；纯文本总结等明确禁用工具的调用不启用自动续接。

```powershell
pnpm run test:workbench   # workbench/test/*.test.ts + workbench/test/host.test.mjs
```

## 服务怎么来

`workbench/start.mjs` 是唯一入口，由它启动 Hub、工作台服务与前端，不再有独立的内核分离脚本，也不再调用 `dsh` 命令。

- 同进程内先启动 Hub，再把同一个知识大脑实例注入工作台服务，只有一份实例写 `hub/data`。
- 若独立 Hub 已占用端口，`start.mjs` 会带 token 请求 `/api/identity` 校验服务标识与 `dataDir`：一致则通过本机接口复用该 Hub，不构造第二个实例；无法确认身份或数据目录不一致时停止共享写入，并在日志中写明原因。
- 提醒服务只由持有数据所有权的一方启动，不会重复启动。

## 参数

| 参数 | 说明 |
| --- | --- |
| `--port <n>` | 工作台宿主监听端口，0 表示让系统挑 |
| `--token <s>` | 本宿主的口令，默认随机 |

环境变量：`JWS_WORKBENCH_TOKEN`、`JWS_WORKBENCH_LOG=1`（把每条转发的请求和状态码打到标准错误）。页面只从 Jws 的 `workbench/dist/` 提供，没有旧构建或 DSH 前端回退。

## 前端构建产物

页面源码和资源在 `workbench/frontend/`。同步命令先用 pnpm 构建这份源码，再把本地产物同步到 `workbench/dist/`：

```powershell
npm run sync
```

`dist/` 不进版本库。修改 Jws 前端源码后再运行一次；该命令不读取 DSH 的前端源码或构建产物。

## 安全边界

- 宿主只监听 `127.0.0.1`。
- 页面有单独口令，URL 形如 `/launch?token=...`，随后换成 `HttpOnly` Cookie，刷新不用再带。
- `/api`、`/personal-control`、`/workbench-appearance`、`/wallpaper-sources`、`/workbench-accounting` 及对应 WebSocket 显式转发到内核，不会被 SPA 的 `index.html` 截获。
- 上述路由转发时会把 `Host`、`Origin` 改回内核自己的地址，并附上内核登录 Cookie；这枚 Cookie 只在本进程内存里，不落盘、不回给页面。
- 日志不写内核口令和页面口令。

## 验证

在 Jws 根目录执行：

```powershell
pnpm run test:workbench      # workbench/test/*.test.ts + workbench/test/host.test.mjs
pnpm run typecheck:frontend
pnpm exec tsc -p workbench/tsconfig.json
pnpm run build:frontend
```

`host.test.mjs` 覆盖宿主口令、`/launch` 发 Cookie、静态文件与缓存头、HTTP 路由转发与相似路径不被误代理；`studio.test.ts` 覆盖续接上下文、截断挂起、验收判定、Git 交付约束与中断恢复；`trae.test.ts` 覆盖第四道复核的配置生成、轨迹解析、工具清单、bash 补丁，以及 PASS / 返工 / 结论不明确 / 工具故障四条复核分支，另外覆盖 `trae_dev` 开发阶段的产物归属、开发失败挂起、返工第二轮和仅重跑验收。

## 出问题

- 窗口标题变成「Jws 面板 · 个人工作台未连接」：服务没起来。`artifacts/desktop/desktop.log` 最后一条 `[workbench]` 写着原因。
- 日志提示知识大脑只读降级：独立 Hub 已占用端口但身份或数据目录校验未通过，工作台不会写入共享数据。关闭独立 Hub 后重启工作台即可恢复写入。
