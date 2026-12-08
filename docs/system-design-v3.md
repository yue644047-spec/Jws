# Jws 系统总体设计 v3

> 本版按 2026-12-06 的仓库实际代码重写，不沿用 [Jws v2 完整架构与开发文档](jws-v2-development-guide.md) 中“目标态”的写法。
> v2 文档里的 MySQL、GraphRAG、Domain Packs、Tuner Eval Gate 等条目属于设想或半实现，本篇只把**已经在代码里跑起来的**写进架构，把没跑起来的写进第 8 节“未落地清单”。
> 架构图见 [系统架构图](../diagrams/system-architecture/index.html)，界面设计见 [工作台界面总体设计 v1](interface-design-v1.md)。

---

## 1. 设计立场

这台机器的角色是固定的：**一台常开的 Windows 电脑是唯一的运行与存储中心**，手机只做采集与接收。v3 的全部取舍都服从这五条不变量。

| 编号 | 不变量 | 落地方式（代码事实） |
| --- | --- | --- |
| I1 | 一份数据只有一个写者 | `hub/data/**` 只由 Hub 写；工作台要用知识大脑，要么同进程复用同一个 `KnowledgeBrainService` 实例，要么走 `RemoteBrainClient` 请求独立 Hub，不另建实例覆盖 `local-brain.json`（`workbench/server/brain-client.ts`） |
| I2 | 事实先落盘，再谈智能 | 采集端先写原文（`hub/data/raw/`、`items/`），分类、摘要、研判都是派生层；模型不可用时原文照留 |
| I3 | 本机不设防，公网只转发 | 工作台 host 只绑 `127.0.0.1`；Hub 绑 `0.0.0.0` 但需 token；公网 HTTPS 入口只做连接与转发，不承担执行与存储 |
| I4 | 对外动作必须人过手 | Git 推送、发信、删除文件、超预算继续执行，一律先挂起等确认，模型不直接放行 |
| I5 | 模型结论不等于验收结论 | 研发流水线里 Codex 规划、DeepSeek 开发、Antigravity 验收是三个进程；DeepSeek 返回只把任务推到 `awaiting_review`，闸门通过才允许交付 |

---

## 2. 运行时拓扑

一台电脑上最多同时跑五个进程，另有两端手机客户端。

| # | 角色 | 入口 | 绑定 / 端口 | 启动方式 | 挂掉的后果 |
| --- | --- | --- | --- | --- | --- |
| P1 | Hub（采集接收 + 个人服务端） | `hub/src/server.ts` | `0.0.0.0:7788`（`hub/config.json`） | `Start-Hub.ps1` / `pnpm start` 内嵌 | 手机采集无法上报、事项与币圈停止、提醒不下发 |
| P2 | Hub 遗留看板 | `hub/src/dashboard.ts` → `web/` | `127.0.0.1:7787` | 随 P1 启动 | 只影响 `web/` 静态看板，工作台不受影响 |
| P3 | 工作台服务 | `workbench/start.mjs` → `workbench/host.mjs` | `127.0.0.1:<随机>`，可用 `--port` 固定；URL 由 stdout 的 `__JWS_WORKBENCH_URL__` 交给桌面壳 | `pnpm start` / `pnpm dev`，或被 P5 spawn | 研发流水线、项目页、插件页不可用；Hub 侧功能照常 |
| P4 | 工作台前端 | `workbench/frontend/`（React + Vite） | 生产读 `workbench/dist`，开发连 Vite | 由 P3 托管 | 界面空白，看 `artifacts/desktop/desktop.log` |
| P5 | 桌面壳 | `desktop/main.cjs`（Electron） | 无监听端口 | 用户点击 | 托盘、面板、屏幕/OCR 采集消失，P3 子进程被带走 |
| C1/C2 | 安卓 / 鸿蒙 | `android/`、`mobile/` | 主动外连电脑 | 安装包 | 只影响各自采集与提醒接收 |

**关键取舍**：工作台不是 Hub 的从属进程。`pnpm start` 会在同进程内建 Hub 实例；若 7788 已被独立 Hub 占用，则先带 token 打 `/api/identity` 校验服务标识与 `dataDir`，一致才通过本机接口复用，不一致就停止共享写入并记录原因。这条规则是 I1 的执行机制，改动前必须保留。

---

## 3. 分层与依赖方向

```
┌───────────────────────────────────────────────────────────────┐
│ L1 入口层                                                      │
│  desktop(Electron)   workbench/frontend(React, 11 视图)        │
│  android(Java)       mobile(ArkTS)     web/(Hub 遗留看板)        │
├───────────────────────────────────────────────────────────────┤
│ L2 服务层                                                      │
│  workbench/server  StudioService 流水线 / 项目 / 插件 / 实时交互  │
│  hub/src           server 路由 / assistant / crypto / runtime   │
├───────────────────────────────────────────────────────────────┤
│ L3 能力层                                                      │
│  runners(模型调用)  traffic(计量限流)  tuner(策略与回滚)          │
│  brain(知识大脑)    git / documents / catalog / watcher          │
├───────────────────────────────────────────────────────────────┤
│ L4 存储层                                                      │
│  hub/data/**  (13 个目录)      data/kernel-home (历史只读)       │
└───────────────────────────────────────────────────────────────┘
```

依赖方向是**单向**的，改代码时按这条守：

1. `workbench/**` 可以 `import` `hub/src/**`（现在 `start.mjs` 直接复用 Hub 的 Brain、Config），**反向不允许**。`hub` 不知道工作台存在，只暴露 HTTP。
2. 前端只认 `workbench/frontend/src/api.ts` 与 `hub-api` 两处的封装，不在组件里裸写 `fetch`；跨端共享的类型契约放 `workbench/shared/`（`plugins.ts`、`dsh-plugins.ts`、`project-manager.ts`、`models.ts` 等），前后端各引一次，不允许两边各写一份。
3. `hub/src/brain/types.ts` 是知识大脑的唯一契约；`workbench/server/brain-client.ts` 只做字段白名单映射，不扩展语义。

---

## 4. 数据归属

| 目录 | 拥有者 | 内容 | 读写方 | 损坏时的行为 |
| --- | --- | --- | --- | --- |
| `hub/data/raw/` | Hub | 手机上报原文 | Hub 写；工作台只读引用 | 保留原文件，报错不覆盖 |
| `hub/data/items/` | Hub | 归档条目与分类结果 | Hub 读写 | 同上 |
| `hub/data/assistant/` | Hub | 事项状态、草稿、提醒 | Hub 读写 | 同上 |
| `hub/data/crypto/` | Hub | 日线、证据、研判、复盘、资讯归档 | Hub 读写 | 同上 |
| `hub/data/external/` | Hub | OKX 行情状态与快照 | Hub 读写 | 同上 |
| `hub/data/mobile/` | Hub | 配对、投递记录、回执 | Hub 读写 | 同上 |
| `hub/data/runtime/` | Hub | 协作运行时状态、记忆、产物 | Hub 读写 | 同上 |
| `hub/data/brain/` | Hub | `local-brain.json` 与镜像 | Hub 读写；工作台经实例复用或 HTTP | 保留原文件并报错，禁止空状态覆盖 |
| `hub/data/studio/` | 工作台 | 项目、线程、计划、验收报告、交付 | 工作台读写；Hub 只读回灌 | 保留原文件并报错 |
| `hub/data/traffic/`、`hub/data/tuner/` | 工作台 | Token/预算账本、策略版本与回归记录 | 工作台读写 | 账本缺失按 0 计，策略回退上一版 |
| `hub/data/workbench/` | 工作台 | 项目目录索引、UI 偏好 | 工作台读写 | 重建索引，不删源 |
| `hub/data/state/` | Hub | 运行期快照 | Hub 读写 | 重建 |
| `data/kernel-home/` | 无（历史） | 旧内核会话、`todo-board/board.json`、`storages/schedule.json` | 只读，供回溯与迁移 | 不动 |

三条硬规则：

- **原始事实只读**：`raw/`、`items/`、`kernel-home/` 一旦写入不再覆盖，派生数据必须带来源引用。
- **单写者**：跨进程共享的数据（现为 brain）只能有一个写入者，另一个走 HTTP。
- **配置与数据不进代码库**：`hub/config.json`、token、配对文件都在 `.gitignore` 之外的范围里单独管理，日志不打印密钥。

---

## 5. 接口契约

### 5.1 三组接口，别混用

| 组 | 前缀 | 提供者 | 端点规模 | 调用方 |
| --- | --- | --- | --- | --- |
| Hub API | `/api/*` | `hub/src/server.ts` | 31 个（`items`、`assistant`、`crypto`、`work`、`brain`、`mobile`、`external`、`command`、`memory`、`tasks`、`stats`、`identity`、`health`） | 手机、Hub 遗留看板、工作台代理 |
| Workbench API | `/api/studio/*` | `workbench/server/handler.ts` | 约 45 个（`threads`、`projects`、`project-manager`、`work-items`、`milestones`、`time`、`documents`、`diff`、`catalog`、`plugins`、`dsh`、`live/*`、`traffic`、`tuner`、`legacy/*`、`orchestrate`） | 工作台前端、桌面壳 |
| 代理通道 | `/api/hub/*` | 工作台转发到 Hub | 按需 | 工作台前端（`hubApi`） |

### 5.2 鉴权与信任边界

```
手机(C1/C2) ──token──▶ Hub :7788 (0.0.0.0)        ← 公网 HTTPS 入口只做转发
桌面壳(P5) ──IPC──▶ 工作台前端 ──同源──▶ 工作台服务 :随机 (127.0.0.1)
浏览器     ──token 校验 /api/identity──▶ Hub       ← 工作台启动时的一次性握手
```

- Hub 用 `Authorization: Bearer <config.token>`；工作台访问 Hub 用同一 token。
- 工作台 host 只绑回环，不对外；`/api/studio/*` 无独立鉴权，靠“只监听本机”+ 同源校验保证，**因此禁止把工作台端口映射到外网**。
- 公网入口（花生壳一类）只允许转发到 7788，不得转发 7787 与工作台随机端口。

### 5.3 事件流

工作台前端通过 `/api/events`（SSE）拿实时推进；Hub 侧状态由前端轮询 `hubApi`。断线重连后先 `bootstrap()` 拉全量，再订阅增量——这条顺序在 `App.tsx` 里已有实现，改动时必须保留，否则会出现事件先于快照到达导致的错位。

---

## 6. 三条任务生命周期

系统里有三套彼此独立的状态机，别互相套用。

### 6.1 研发流水线（工作台，`workbench/server/studio.ts`）

```
草稿 ──提交──▶ 规划(Codex) ──▶ 开发(DeepSeek) ──▶ 待验收(awaiting_review)
                                        ▲                 │
                                        │        ┌────────┴────────┐
                                    返工要求     验收通过(全部验收人)   验收不通过 / 缺报告
                                        └─────────┤                 └──▶ 返工 / 停下写明原因
                                                  ▼
                                             可交付 ──用户勾选──▶ 推送（Jws 直调桥接 finish）
```

- 分级由 `desktop/core/architecture.mjs` 的 `triage()` 打分决定：≥5 重大、2–4 复杂、其余简单；级别决定派工与验收人名单，简单任务不派工、不设闸门。
- 验收可以由多个验收人分别提交报告，**全部通过**才 `approved`；任何一人要求返工，本轮立即结束并清空名单与报告。
- “推送”不经过模型，失败原样留错误。

### 6.2 协作运行时交办（Hub，`hub/src/runtime/`）

一条交办拆成统筹 / 工作 / 记忆 / 安排 / 执行五个角色，产物是规则模板；对外动作只登记为待确认。服务重启后从 `hub/data/runtime/` 继续排队，不重跑已完成步骤。

### 6.3 手机提醒投递（Hub，`hub/src/mobile/`）

```
待发送 ──▶ 已发送(通道接受) ──▶ 手机系统已发布 ──▶ 已打开
                └─ 失败/离线 ──▶ 保留待发送，重连补发并核对回执
```

三种状态必须分开展示：**通道接受 ≠ 手机系统发布 ≠ 用户打开**。当前走安卓常驻连接，未接厂商推送或云账号，OPPO 真机送达与公网入口需部署验收。

---

## 7. 现状问题清单（v3 要收敛的技术债）

| # | 问题 | 证据 | 影响 | 处置建议 |
| --- | --- | --- | --- | --- |
| D1 | 两套前端并存：`web/`（Hub 遗留看板，深色静态页）与 `workbench/frontend/`（React） | `hub/src/dashboard.ts` 仍在托管 `web/`；README 把 7787 说成“电脑工作台” | 同一功能两处入口，口径易冲突 | 收敛为：`web/` 只保留健康页与手机配对页，其余入口指向工作台 |
| D2 | 巨石文件：`studio.ts` 3054 行、`handler.ts` 914 行、`DiffInspector.tsx` 1465 行、`App.tsx` 881 行 | 逐文件实测行数 | 改一处牵全身，验收边界不清 | 按域拆：threads / review-gate / delivery / live 四个模块先分 |
| D3 | README 写“电脑工作台 http://127.0.0.1:7787”，实际工作台端口由 `host.listen()` 动态取得 | `workbench/host.mjs`、`workbench/start.mjs:320,450,472` | 用户按文档打不开 | 文档改为“由启动日志 `__JWS_WORKBENCH_URL__` 给出”，或固定 `--port` |
| D4 | README 首段引用 `toolbox/README.md`，该目录已不存在 | `Test-Path toolbox` 为 false | 文档指向空 | 删除该段或恢复目录 |
| D5 | v2 文档描述 MySQL、GraphRAG 向量库、Domain Packs，实际大脑是本地 JSON + 本地哈希检索（`scannedEntries: 0` 时说明未启用向量） | `hub/src/brain/local-store.ts`、`mysql-store.ts`，`search_knowledge` 返回 0 条 | 读文档会误判能力 | 在 v2 文档顶部加“目标态”标注，状态以本篇为准 |
| D6 | 遗留 `data/kernel-home/`、`_legacy_archive/`、`codex-clone/` 仍占位 | 根目录实测 | 新人不清楚哪些是活的 | 归档到 `_legacy_archive/` 并在 README 标注只读 |
| D7 | 前端 11 视图的导航分组是“工作/知识/研究/管理”，与用户真实任务（发需求→看过程→核对产出→验收）不对齐 | `AppNavigation.tsx` 的 `GROUPS` | 高频视图与低频视图同权重 | 见 [界面总体设计](interface-design-v1.md) 的导航模型 |

---

## 8. 未落地清单（代码里没有，不算架构）

以下 v2 文档中出现、但当前代码没有实现的项，一律按“待建”看待：

- MySQL 主库与 `brain_chunks` 向量列：`mysql-store.ts` 存在，但默认运行走本地 JSON 存储。
- GraphRAG 多跳扩展与 RRF 重排：`rag.ts` 只有本地哈希召回，未接图谱扩展。
- Domain Packs 五个标准领域包：`/api/studio/domains` 有路由与分类，未形成可插拔包体系。
- Tuner 的 Eval Gate 自动回归：`tuner.ts` 有策略与回滚接口，没有自动回归门禁。
- 语音唤醒、全局热键 `Alt+Space`、悬浮指令框：桌面壳尚无。
- 云账号、厂商推送、云端执行：按 I3 明确不在范围内。

---

## 9. 演进路线

**阶段 A · 收敛（不改行为，先对齐认知）**
1. 修正 D3/D4/D5 三处文档与代码不一致。
2. `web/` 降级为健康页 + 配对页（D1）。
3. 给 v2 文档加目标态标注。

**阶段 B · 拆解（可测可分）**
4. `studio.ts` 按 threads / review-gate / delivery / live 拆分，拆分后 `pnpm run test:workbench` 全绿。
5. `App.tsx` 的视图装配迁到 `views/` 目录，单文件不超 400 行。

**阶段 C · 深化（能力层）**
6. 知识大脑接真实向量后端（可插拔，保留本地哈希作为降级），召回结果必须带来源路径。
7. Tuner 的 Eval Gate：策略变更前后用固定回归集对比，退化自动回滚。

每阶段验收口径：`pnpm run verify`（`typecheck:frontend` + `test:hub` + `test:workbench` + `test:desktop` + `build:frontend`）通过，且真机/真实接口项单独记录，不由单测代替。

---

## 10. 与旧文档的关系

| 文档 | 定位 | 本版如何处理 |
| --- | --- | --- |
| [jws-v2-development-guide.md](jws-v2-development-guide.md) | 目标态蓝图与数据模型设想 | 保留为蓝本；能力状态以本篇第 7、8 节为准 |
| [architecture.md](architecture.md) | 三段式总控（派工/等待/验收）的图与代码对应 | 仍有效，属于本篇 §6.1 的细化 |
| [agent-runtime.md](agent-runtime.md)、[crypto-agent.md](crypto-agent.md)、[assistant-workflow.md](assistant-workflow.md) | 各域实现细节 | 仍有效，本篇只给边界 |
| [personal-ai-system-function-map.md](personal-ai-system-function-map.md) | 八方向 48 项目标能力 | 需求侧来源，不是实现状态 |
