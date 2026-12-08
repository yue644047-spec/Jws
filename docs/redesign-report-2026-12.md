# 总体设计重做报告

> 报告日期：2026-12（对应仓库当前工作区状态）
> 覆盖任务：Jws Studio 大任务「Jws」会话「重新做一下总体设计」
> 顺序：先重做系统总体架构，再据此重做工作台界面总体设计
> 交付物：
> - [系统总体设计 v3](system-design-v3.md)
> - [工作台界面总体设计 v1](interface-design-v1.md)
> - [系统架构图（可交互）](../diagrams/system-architecture/index.html)
> - [界面设计演示页（可交互）](../diagrams/interface-design/index.html)

---

## 一、摘要

本次重做没有新增任何业务功能，产出是**一份可执行的架构基线 + 一份可落地的界面基线**，全部以工作区现有代码为准，不以旧文档的目标态为准。

五条结论：

1. **架构的核心不是模块图，而是「谁写哪份数据」。** 全部取舍最后收敛到 5 条不变量（I1–I5），其中 I1「一份数据只有一个写者」是最硬的一条，直接决定了工作台与 Hub 之间只能实例复用或走 HTTP，不能各起一份。
2. **端口口径在文档里是错的**，这是最容易让用户第一次就失败的坑。Hub 是 `0.0.0.0:7788`；`7787` 是 Hub 自带的遗留静态看板，不是工作台；工作台 host 默认监听**随机端口**，真实地址由启动日志 `__JWS_WORKBENCH_URL__` 交给桌面壳。README 写的 `http://127.0.0.1:7787` 是错的。
3. **v2 文档属于目标态蓝本**，MySQL、GraphRAG、Domain Packs、Tuner Eval Gate、语音唤醒在代码里没有或只有半截。重做时把它们单列为「未落地清单」，不混进架构描述，避免读文档的人高估现有能力。
4. **界面的第一问题是分组维度错了。** 现有导航按「工作 / 知识 / 研究 / 管理」划分，是按数据形态分，不是按用户动作分，导致高频视图与三、四个月开一次的设置项同权重。v1 改为「推进 / 素材 / 研究 / 系统」四域，并只改 `GROUPS`，不动 `NavView` 类型、不动路由、不动接口。
5. **11 个视图必须收敛到 3 种页面骨架**，并统一到一套「圆点 + 词」的状态语言。不允许出现第四种骨架和第二种状态表达法。

---

## 二、范围与方法

### 2.1 范围

| 做了 | 没做 |
| --- | --- |
| 重写系统总体架构文档，替换旧的总控式描述 | 不改动 `hub/`、`workbench/`、`desktop/`、`android/`、`mobile/` 任何业务代码 |
| 重写工作台界面总体设计（信息架构、骨架、令牌、状态、交互、断点） | 不做像素级视觉稿，不逐个描述组件 |
| 出两个可离线打开的可交互演示页（架构图、界面小样） | 演示页不连接口，不替代真实实现 |
| 明确技术债与演进路线，给出可验收的阶段口径 | 不在本次执行 D1–D7 的代码修复 |

### 2.2 方法：只用代码事实

三条口径，贯穿两份文档：

1. **能跑起来的才写进架构。** 判断依据是入口文件、路由注册、`package.json` 脚本、实际目录与数据目录，而不是文档描述。
2. **数字要可复核。** 行数、端点规模、目录归属均取自工作区实测（见第五节）。
3. **目标态与现状分栏。** v2 蓝本中未实现的条目统一进「未落地清单」，标题写明「代码里没有，不算架构」。

---

## 三、架构重做要点

文件：[docs/system-design-v3.md](system-design-v3.md)，共 10 节；可交互图：[diagrams/system-architecture/index.html](../diagrams/system-architecture/index.html)。

### 3.1 五条不变量（架构的边界条件）

| 编号 | 不变量 | 落地机制 |
| --- | --- | --- |
| I1 | 一份数据只有一个写者 | `hub/data/**` 只由 Hub 写；工作台要么同进程复用 `KnowledgeBrainService`，要么走 `RemoteBrainClient`，绝不另建实例覆盖 `local-brain.json` |
| I2 | 事实先落盘，再谈智能 | 采集先写原文（`raw/`、`items/`），分类、摘要、研判都是派生层；模型不可用时原文照留 |
| I3 | 本机不设防，公网只转发 | 工作台 host 只绑 `127.0.0.1`；Hub 绑 `0.0.0.0` 但需 token；公网 HTTPS 入口只做转发，不承担执行与存储 |
| I4 | 对外动作必须人过手 | Git 推送、发信、删文件、超预算继续执行，一律挂起等确认 |
| I5 | 模型结论不等于验收结论 | Codex 规划、DeepSeek 开发、Antigravity 验收是三进程；DeepSeek 返回只推到 `awaiting_review`，闸门通过才算交付 |

### 3.2 运行时拓扑

一台机器最多五个进程加两端手机：

| # | 角色 | 绑定 | 说明 |
| --- | --- | --- | --- |
| P1 | Hub | `0.0.0.0:7788` | 采集接收、事项、币圈、提醒 |
| P2 | Hub 遗留看板 | `127.0.0.1:7787` | `hub/src/dashboard.ts` 托管 `web/`，随 P1 启动 |
| P3 | 工作台服务 | `127.0.0.1:<随机>`，可 `--port` 固定 | URL 经 stdout `__JWS_WORKBENCH_URL__` 输出 |
| P4 | 工作台前端 | 由 P3 托管 | 生产读 `workbench/dist`，开发连 Vite |
| P5 | 桌面壳（Electron） | 无端口 | 托盘、面板、屏幕/OCR 采集，spawn P3 |

**关键取舍**：工作台不是 Hub 的从属进程。`pnpm start` 在同进程内建 Hub 实例；若 7788 已被独立 Hub 占用，则先带 token 打 `/api/identity` 校验服务标识与 `dataDir`，一致才复用，不一致就停止共享写入并记录原因。这条是 I1 的执行机制，改动前必须保留。

### 3.3 分层与依赖方向

L1 入口（desktop / workbench frontend / android / mobile / web）→ L2 服务（`workbench/server`、`hub/src`）→ L3 能力（runners / traffic / tuner / brain / git / documents / catalog / watcher）→ L4 存储（`hub/data/**` 13 个目录 + 历史只读 `data/kernel-home/`）。

依赖方向单向：`workbench/**` 可以 import `hub/src/**`，**反向不允许**；Hub 不知道工作台存在，只暴露 HTTP。前端只经 `api.ts` 与 `hub-api` 访问后端，跨端类型契约放 `workbench/shared/`，不允许两边各写一份。

### 3.4 数据归属

`hub/data/**` 下 13 个目录逐个标了拥有者、内容、读写方、损坏时的行为。三条硬规则：

- 原始事实只读：`raw/`、`items/`、`kernel-home/` 一旦写入不再覆盖，派生数据必须带来源引用。
- 单写者：跨进程共享的数据只能一个写者，另一方走 HTTP。
- 配置与数据不进代码库，日志不打印密钥。

### 3.5 三组接口，不混用

Hub API `/api/*`（31 个，提供者 Hub）、Workbench API `/api/studio/*`（约 45 个，提供者工作台）、代理通道 `/api/hub/*`（工作台转发到 Hub）。

信任边界三条：Hub 用 Bearer token；`/api/studio/*` 无独立鉴权，靠「只监听本机」+ 同源，**因此禁止把工作台端口映射到外网**；公网入口只允许转发 7788，不得转发 7787 与工作台随机端口。

事件流顺序固定：先 `bootstrap()` 拉全量，再订阅 `/api/events` 增量。这条顺序在 `App.tsx` 已有实现，改动必须保留。

### 3.6 三套互相独立的状态机

- **研发流水线**（工作台 `studio.ts`）：草稿 → 规划 → 开发 → 待验收 → （全部验收人通过）可交付 → 用户勾选推送。分级由 `triage()` 打分，≥5 重大、2–4 复杂、其余简单，简单任务不派工不设闸门。任一验收人要求返工即结束本轮并清空报告。
- **协作运行时交办**（Hub `hub/src/runtime/`）：统筹 / 工作 / 记忆 / 安排 / 执行五角色，对外动作只登记待确认，重启后从 `hub/data/runtime/` 续跑不重跑。
- **手机提醒投递**（Hub `hub/src/mobile/`）：待发送 → 已发送（通道接受）→ 手机系统已发布 → 已打开。三者必须分开显示，通道接受 ≠ 系统发布 ≠ 用户打开。

### 3.7 技术债 D1–D7 与未落地清单

D1 两套前端并存（`web/` vs `workbench/frontend/`）；D2 巨石文件；D3 README 端口错误；D4 README 引用已不存在的 `toolbox/`；D5 v2 文档误导能力；D6 遗留目录占位；D7 导航分组维度错误。

未落地清单（v2 有、代码无）：MySQL 主库与向量列、GraphRAG 多跳与 RRF、Domain Packs、Tuner Eval Gate、语音唤醒 / 全局热键 `Alt+Space` / 悬浮指令框；云账号与厂商推送按 I3 明确不在范围。

---

## 四、界面重做要点

文件：[docs/interface-design-v1.md](interface-design-v1.md)；交互小样：[diagrams/interface-design/index.html](../diagrams/interface-design/index.html)。

### 4.1 北极星

> 任一时刻，用户都能在 3 秒内回答三个问题：现在有哪几件事在推进、卡在哪一步、下一步该我做什么。

不服务这条北极星的信息一律降级或删掉。这是本次界面重做唯一的取舍标准。

### 4.2 导航：从「数据形态」改为「用户动作」

现有分组（`AppNavigation.tsx` 的 `GROUPS`，实测第 49–53 行）：

```
工作：项目管理 会话 事项 协作
知识：收集箱 知识大脑 资料库
研究：币圈研究
管理：迭代中心 手机连接 设置
```

改为四域：

```
推进：会话（默认落地） 项目 协作 事项
素材：收集箱 资料库 知识大脑
研究：币圈研究
系统：手机连接 迭代中心 设置
```

只改 `GROUPS` 与默认顺序，`NavView` 类型不变，不涉及路由与接口。语义重叠的「知识大脑 / 迭代中心」在页面顶部各写一句边界：前者管「记住什么」，后者管「系统表现如何」。

配三个救急入口：待我处理计数（合并四处待办为一个数字）、`Ctrl+K` 跨域搜索、右上角三态状态灯（Hub / 工作台服务 / 手机通道）。

### 4.3 三种页面骨架

| 骨架 | 适用视图 | 结构要点 |
| --- | --- | --- |
| A 会话三栏 | `workspace` | 左树 244px 可收起；中间会话脊 48px（身份·状态·主按钮）+ 消息流 + 贴底 composer；右检查器 34%/max480，可拖拽可全屏 |
| B 列表 + 详情 | `projects`、`work`、`matters`、`inbox`、`vault`、`knowledge`、`crypto` | 页头（标题·说明·筛选·≤1 主操作）；左列表 320–400，行左状态点右时间；详情底部固定操作区 |
| C 系统面板 | `mobile`、`brain`、`settings` | 单列 max 880，分区卡片，每区标题带状态徽章，开关旁必须写「失败时会发生什么」 |

会话骨架的具体规则来自已定方向（`spine.css` 已在 `ThreadWorkspace.tsx` 接入）：首屏从消息流第一行开始，无 5 层横幅；阶段信息就地成为消息流内的阶段分隔条并右端落章；检查器只有「看过程 / 看产出」两个模式，模式之下才是页签。

### 4.4 视觉与状态语言

- 令牌全部复用 `studio.css` 现有变量，**不新增色相**；彩色只允许出现在状态与主操作两处，其余灰阶。
- 排版尺度六级（页面标题 17/600、标题 15/600、正文 14/1.65、次正文 12.5、微标签 11、数字 mono + tabular-nums）。
- 圆角 10/8/6/999，描边恒 1px，阴影只有一级，图标沿用 `WorkbenchIcon`，不用 Emoji 当图标。
- 状态表达全系统只有一套：**圆点 + 词**，禁止彩色填充胶囊表示状态。三条硬规则：失败必须自解释（红点旁必须有一句人话原因）、忙碌不许假装空闲（禁用 + 阶段名 + 已用时长）、不确定就说不确定（投递三态分开写）。

### 4.5 交互、断点与可访问性

- 每视图**只允许一个主按钮**，位置固定（表单右下 / 详情底部 / 会话 composer 与脊右端）。
- 键盘：`Ctrl+K` 搜索、`Ctrl+Shift+B` 收导航、`Ctrl+Enter` 发送、`Esc` 关浮层、`Alt+↑/↓` 列表移动；所有可点元素可 Tab 到达且焦点环可见。
- 四态必须交齐：加载（骨架条）、空（一句话 + 一个动作）、错误（原因 + 重试 + 日志入口）、部分成功（N/M + 单条重试）。
- 破坏性动作二次确认必须写出**具体影响对象的名字**；「取消总控不会停止已派发的会话」这句必须写在确认框里。
- 断点沿用已验收基线：≥1280 / 1100–1280 / 900–1100 / <900；布局按**容器宽度**而非窗口宽度决定。
- 对比度 ≥4.5:1（微标签 ≥3:1），深色单独核对，状态不能只靠颜色。

### 4.6 实现差距 U1–U3

U1 导航分组按数据形态（`AppNavigation.tsx`）；U2 `session-sidebar.css` 写好未接入；U3 `workspace.css` 与 `studio.css` 职责重叠、状态徽章多套写法。

---

## 五、复核记录（实测）

本节数字全部来自本次在工作区执行的读取与命令，不是转述旧文档。

| 项 | 实测结果 | 方式 |
| --- | --- | --- |
| `workbench/server/studio.ts` | 3054 行（含空行） | `(Get-Content ...).Count` |
| `workbench/server/handler.ts` | 914 行 | 同上 |
| `workbench/frontend/src/App.tsx` | 881 行 | 同上；**修正**：v3 初稿写 871，本次已改为 881 |
| `session-sidebar.css` | 存在于 `workbench/frontend/src/styles/`，全仓无任何 import 引用 | 递归 grep `sidebar.css` 返回空 |
| 已接入样式 | `main.tsx` 只引入 studio / workspace / project-manager / live-interaction；`spine.css`、`inspector-modes.css`、`plugins.css` 由组件 import | 读 `main.tsx` + grep `styles/` |
| 导航分组 | `GROUPS` 为「工作 / 知识 / 研究 / 管理」，11 视图 | 读 `AppNavigation.tsx:49-53` |
| 导航计数 | 导航项右侧已有计数徽章，但目前是组件内局部变量 `counts`（第 62 行），只覆盖 `matters` / `crypto` / `vault` 三处 | 读 `AppNavigation.tsx:62,73` |
| Hub 路由 | 33 处 `pathname ===` 判断（含少量非 `/api` 分支），v3 按业务口径记 31 个端点 | `Select-String` 计数 |
| Workbench 路由 | 49 处 `pathname ===` 判断，v3 记约 45 个端点 | 同上 |
| 工作区状态 | v3 与 v1 两份文档、两个 `diagrams/` 目录均为未跟踪新文件 | `git status --short` |

演示页的静态检查（上一轮已完成并记录）：HTML 标签平衡、内联 JS `node --check` 通过、无外部 http 引用、无重复 id、`getElementById` 引用的 id 全部存在、CSS 变量全部有定义；起本地 HTTP 服务取回两页均 `200 text/html`；文档相对链接全部可解析。

---

## 六、与旧文档的差异与修正

| 旧内容 | 问题 | 本次处理 |
| --- | --- | --- |
| README「电脑工作台 http://127.0.0.1:7787」 | 7787 是 Hub 遗留看板，工作台端口是随机 | v3 记为 D3，建议改文档或固定 `--port`；README 尚未改 |
| README 首段引用 `toolbox/README.md` | 该目录已不存在 | v3 记为 D4，建议删除或恢复；README 尚未改 |
| v2 文档描述 MySQL / GraphRAG / Domain Packs | 与运行实现不符 | v3 顶部声明「以本篇为准」，并把未实现项列入第 8 节；v2 正文未改 |
| `architecture.md` 三段式总控 | 仍有效，但只是 §6.1 的细化 | v3 明确其定位，不重复描述 |
| `diagrams/jws-overview/`、`diagrams/second-brain/` | 早期图，未与 v3 对齐 | 本次未动，建议后续在各自 README 标注「历史版本，非架构依据」 |

---

## 七、风险与未验证项

必须写清楚的部分：

1. **配色与观感未经目视确认。** 我无法读取图片或渲染结果，两个演示页的视觉效果需要人打开确认；结构、语义与静态检查已通过。
2. **演示页不连接口。** 页面里的数字、日志、阶段名是示例数据，真实行为仍以 `workbench/frontend/` 为准。
3. **31 / 45 两个端点规模是 v3 的业务口径计数**，与 `pathname ===` 语句数（33 / 49）不等，含少量非端点分支。若需要精确清单，应另做一次路由导出。
4. **手机侧未验证。** OPPO 真机送达、公网入口转发效果需要部署实测，单测不能代替。
5. **本次没有跑 `pnpm run verify`**，因为未改动任何业务代码；下次改代码（如 U1）前应先跑一次基线。

---

## 八、下一步建议

按「先对齐认知、再拆解、后深化」推进，每阶段以 `pnpm run verify` 通过为验收口径。

**阶段 A · 收敛（不改行为）**
1. 修 D3 / D4 / D5：README 端口与 `toolbox` 引用改正，v2 文档加「目标态」标注。
2. `web/` 降级为健康页 + 手机配对页（D1）。
3. 界面侧先做 U1：按 v1 §2.2 改 `GROUPS`；U2 接入或删除 `session-sidebar.css`，二选一，不留悬空样式。

**阶段 B · 拆解（可测可分）**
4. `studio.ts` 按 threads / review-gate / delivery / live 拆四个模块，拆完 `pnpm run test:workbench` 全绿。
5. `App.tsx` 视图装配迁到 `views/`，单文件不超 400 行；`DiffInspector.tsx` 按检查器双模式拆分。
6. 样式收敛：状态表达统一到 v1 §5，`workspace.css` / `studio.css` 的存量写法随视图改造逐步退役（U3）。

**阶段 C · 深化**
7. 知识大脑接可插拔向量后端，保留本地哈希作降级，召回必须带来源路径。
8. Tuner Eval Gate：策略变更前后用固定回归集对比，退化自动回滚。

---

## 九、交付物清单

| 文件 | 类型 | 状态 |
| --- | --- | --- |
| `docs/system-design-v3.md` | 架构正文 | 新增（本次修正 1 处行数） |
| `docs/interface-design-v1.md` | 界面正文 | 新增 |
| `docs/redesign-report-2026-12.md` | 本报告 | 新增 |
| `diagrams/system-architecture/index.html` + `README.md` | 可交互架构图 + 说明 | 新增 |
| `diagrams/interface-design/index.html` + `README.md` | 可交互界面演示 + 说明 | 新增 |

未改动：`hub/`、`workbench/`、`desktop/`、`android/`、`mobile/` 全部业务代码；`README.md` 与 v2 文档正文（仅列入待修清单）。
