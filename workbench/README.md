# 个人工作台（Jws 托管）

个人工作台的界面、入口、内核和数据都归 Jws。DeepSeek Harness（下称 DSH）只剩两件事：提供引擎程序、被调用模型。两边的数据互不读写，可以同时开着。

## 怎么用

双击桌面上的「个人工作台」，或运行 `.\Start-Workbench.ps1`。窗口标题是「个人工作台 · Jws」。

托盘菜单里有「打开 Jws 面板」，那是 Jws 自己的交办、收集箱、币圈等页面。只想开面板：

```powershell
.\Start-Workbench.ps1 -Panel
```

## 数据在哪

| 东西 | 位置 |
| --- | --- |
| 工作台的会话、记忆、待办、附件 | `D:\app\Jws\data\kernel-home` |
| 工作台的内核配置与插件 | `D:\app\Jws\data\kernel-home\profiles\workbench` |
| DSH 自己的数据 | `%USERPROFILE%\.dsh`（工作台不再读写它） |

两边各有一份，改一边不影响另一边。工作台的这份是首次分离时从 DSH 复制过来的快照，之后的对话、笔记、待办只写进工作台这份。

## 首次准备：把数据分开

```powershell
node workbench/separate-kernel.mjs
```

做三件事：把 `%USERPROFILE%\.dsh` 的数据复制到 `D:\app\Jws\data\kernel-home`；把 `profiles/desktop` 复制成 `profiles/workbench`；把副本里写死的老路径改成新路径。

可以重复跑，但它是复制：DSH 那边后来新增的文件会被搬过来覆盖同名文件，工作台这边独有的文件保留。

为什么需要单独一份：DSH 的启动器不允许在桌面端之外启动 `desktop` 配置（原话 `profile "desktop" is managed exclusively by the Electron application`）。而且两个内核共用一份数据时，会话库、记忆库、待办板会互相抢写。

## 内核怎么来

默认由 Jws 自己启动：`dsh --profile workbench web --no-open --port 0`，数据目录是上面那份，窗口关掉时内核一起退出。首次启动通常十几秒，窗口会先显示一行启动提示。

两种例外：

- `--kernel <地址>` 或 `JWS_WORKBENCH_KERNEL`：直接用给定内核，不启动。
- `--reuse`：复用 DSH 桌面端正在跑的内核（读它的日志找地址）。注意这时用的是 DSH 那份数据，不是工作台自己的。

## 参数

| 参数 | 说明 |
| --- | --- |
| `--kernel <url>` | 直接用这个内核地址（要带 `?token=`），跳过查找与自启 |
| `--port <n>` | 宿主监听端口，0 表示让系统挑 |
| `--dist <dir>` | 前端构建产物目录，默认本目录 `dist/` |
| `--home <dir>` | 工作台内核的数据目录，默认 `D:\app\Jws\data\kernel-home` |
| `--profile <name>` | 内核配置名，默认 `workbench` |
| `--dsh-bin <path>` | 内核启动器，默认优先用 DSH 安装后自带的那个 |
| `--token <s>` | 本宿主的口令，默认随机 |
| `--reuse` | 复用 DSH 桌面端的内核，不自己启动 |
| `--reuse-home <dir>` | 配合 `--reuse`，去哪里找 DSH 留下的内核地址 |

环境变量同名：`JWS_WORKBENCH_KERNEL`、`JWS_WORKBENCH_DIST`、`JWS_WORKBENCH_HOME`、`JWS_WORKBENCH_PROFILE`、`JWS_DSH_BIN`、`JWS_WORKBENCH_TOKEN`、`JWS_WORKBENCH_REUSE`。`JWS_WORKBENCH_LOG=1` 会把每条转发的请求和状态码打到标准错误。

## 前端构建产物

页面文件是工作台前端的构建结果。镜像到本目录后，Jws 不再依赖 DSH 检出里的文件路径：

```powershell
npm run sync
```

约 481 MB，含历史构建留下的分块；`dist/` 不进版本库。DSH 那边重新构建前端之后再跑一次。

## 安全边界

- 宿主只监听 `127.0.0.1`。
- 页面有单独口令，URL 形如 `/launch?token=...`，随后换成 `HttpOnly` Cookie，刷新不用再带。
- 转发给内核的请求会把 `Host`、`Origin` 改回内核自己的地址，并附上内核登录 Cookie；这枚 Cookie 只在本进程内存里，不落盘、不回给页面。
- 日志不写内核口令和页面口令。

## 验证

```powershell
cd workbench
npm test
```

四个用例：无口令拒绝、`/launch` 发 Cookie、静态文件与缓存头、接口转发带上内核 Cookie 与 `Host`、WebSocket 升级转发。

分离是否成功，看两点：`artifacts/desktop/desktop.log` 里 `数据目录=D:\app\Jws\data\kernel-home`；工作台里跑一轮对话后，`C:\Users\Administrator\.dsh\sessions` 下不出现新目录。

## 出问题

- 窗口标题变成「Jws 面板 · 个人工作台未连接」：内核没起来。`artifacts/desktop/desktop.log` 最后一条 `[workbench]` 写着原因，常见是分离还没做，或 DSH 安装目录被移动。
- 想退回共用 DSH 的数据：`--reuse` 启动一次即可；配置文件没有被改过。
