# 个人工作台（Jws 托管）

个人工作台的界面源码、私有插件、入口和数据都归 Jws。DeepSeek Harness（下称 DSH）只提供官方引擎程序与模型调用。两边的数据互不读写，可以同时开着。

## 怎么用

「设置 → 插件工厂」统一管理交互问答、任务计划、搜索、网页与文档读取、Git、项目验证和知识检索，也可以按模板生成新的可调用插件。Agent 提问后会等待你提交回答，再继续当前执行。范围、扩展入口和验证方法见 [插件工厂说明](../docs/plugin-factory.md)。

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

## 测试入口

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

`host.test.mjs` 覆盖宿主口令、`/launch` 发 Cookie、静态文件与缓存头、HTTP 路由转发与相似路径不被误代理；`studio.test.ts` 覆盖续接上下文、截断挂起、验收判定、Git 交付约束与中断恢复。

## 出问题

- 窗口标题变成「Jws 面板 · 个人工作台未连接」：服务没起来。`artifacts/desktop/desktop.log` 最后一条 `[workbench]` 写着原因。
- 日志提示知识大脑只读降级：独立 Hub 已占用端口但身份或数据目录校验未通过，工作台不会写入共享数据。关闭独立 Hub 后重启工作台即可恢复写入。
