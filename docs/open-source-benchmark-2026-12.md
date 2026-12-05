# Jws 与高星开源项目对比：前后端设计与能力差距

核对日期：2026-12。本文是 [功能对照与补充实施清单](open-source-feature-gap-plan.md) 的横向补充，聚焦**架构与工程设计**，不重复该清单已列的业务任务编号。

## 1. 核对口径

- 星标、许可、最新版本来自 GitHub REST API 实际返回，为核对时点快照，会随时间变化。
- 外部项目**未安装、未运行**，对比依据是其 README、仓库目录结构与公开文档，不声称读过其全部源码。
- Jws 侧结论均来自本轮实际读取的源码，行数与常量为实测值。
- 本轮已运行基线验证（见第 6 节），结果真实。

## 2. 对照项目与星标

| 项目 | Stars | 语言 | 许可 | 与 Jws 的重叠面 |
| --- | --- | --- | --- | --- |
| openclaw/openclaw | 395,644 | TS | MIT | Agent 运行时、技能/插件、调度、安卓采集 |
| n8n-io/n8n | 213,116 | TS | 自定义 | 工作流编排、节点注册、可视化 |
| microsoft/markitdown | 199,803 | Python | MIT | 文档转 Markdown |
| langgenius/dify | 162,430 | Python | 自定义 | 知识库、RAG、Agent 编排、前端体系 |
| browser-use/browser-use | 122,761 | Python | MIT | 浏览器自动化 |
| lobehub/lobehub | 86,437 | TS | 自定义 | 前端架构、路由、i18n、插件 |
| mem0ai/mem0 | 70,064 | Python | Apache-2.0 | 记忆抽取与更新 |
| usememos/memos | 64,882 | TS | MIT | 轻量笔记、MCP、导出 |
| FlowiseAI/Flowise | 55,599 | TS | 自定义 | 可视化编排 |
| hiroi-sora/Umi-OCR | 49,225 | Python | MIT | OCR（Jws 已接入） |
| siyuan-note/siyuan | 47,531 | TS | AGPL-3.0 | 本地优先笔记、块引用 |
| logseq/logseq | 45,790 | Clojure | AGPL-3.0 | 大纲笔记、双向链接 |
| khoj-ai/khoj | 38,345 | Python | AGPL-3.0 | 语义检索、自动化、桌面同步 |
| karakeep-app/karakeep | 31,038 | TS | AGPL-3.0 | 链接归档、RSS、OCR、全文搜索 |
| activepieces/activepieces | 25,876 | TS | 自定义 | 触发器/动作、集成生态 |
| screenpipe/screenpipe | 22,657 | Rust | 商业许可 | 屏幕/音频历史、MCP |
| danielmiessler/LifeOS | 20,755 | TS | MIT | 个人 AI 系统方法论 |
| refactoringhq/tolaria | 20,666 | TS | AGPL-3.0 | 知识库组织 |
| opf/openproject | 17,988 | Ruby | GPL-3.0 | 项目/工作项管理 |
| blinkospace/blinko | 11,277 | TS | GPL-3.0 | 快速笔记、RAG、定时 AI 作业 |

**许可提示**：siyuan、logseq、khoj、karakeep、tolaria 为 AGPL-3.0，screenpipe 为商业许可。只借鉴设计思路，不直接复制代码，可规避许可传染。

## 3. 前端设计对比

### 3.1 现状（实测）

| 维度 | Jws 现状 | 证据 |
| --- | --- | --- |
| 框架 | React 18 + Vite 6 + TS 6 | `workbench/frontend/package.json` |
| 依赖 | 仅 `react` / `react-dom` | 同上，无路由、无状态库、无 UI 库、无 CSS 框架 |
| 路由 | **无**。`useState<NavView>` + `localStorage('jws-nav-view-v3')` | `App.tsx` |
| 视图 | 11 个，分 4 组，手写内联 SVG 图标 | `AppNavigation.tsx` |
| 样式 | 单文件 `studio.css` 1870 行，CSS 变量双主题 | `:root` / `[data-theme="dark"]` |
| 字体 | 自托管 OpenAI Sans，3 个 woff2 约 156 KB | `frontend/public` |
| 构建 | 单包 `index-*.js` 451.47 KB（gzip 130.09 KB）、CSS 64.69 KB | 本轮 `build:frontend` 实测 |
| 代码分割 | **无**，53 个模块打进一个 chunk | 同上 |
| 实时 | `/api/events` SSE，20 秒心跳 | `handler.ts` |
| 大组件 | `DiffInspector.tsx` 1227 行、`HubViews.tsx` 1214 行、`CryptoView.tsx` 1180 行、`ThreadWorkspace.tsx` 756 行、`App.tsx` 732 行 | 实测行数 |

### 3.2 差距与建议

| 差距 | 对照项目做法 | 建议 | 优先级 |
| --- | --- | --- | --- |
| 无 URL 路由，无法深链、无法前进后退、刷新丢上下文 | lobehub、dify 均为完整路由体系 | 引入轻量路由（`react-router` 或自写 hash 路由），视图与 `projectId`/`threadId` 进 URL | 高 |
| 451 KB 单包，首屏全量加载 | dify、lobehub 按路由懒加载 | `React.lazy` + 按视图分包，目标首屏 < 200 KB | 高 |
| 无 schema 校验，前后端契约靠手写 `typeof` | dify 用 OpenAPI + zod | 共享 `workbench/shared` 定义 zod schema，前后端共用 | 高 |
| 1870 行手写 CSS，无设计令牌层 | lobehub 用 CSS-in-JS + 主题令牌 | 抽出 design token 层（间距/字号/色板），组件级样式拆分 | 中 |
| 无 i18n | lobehub 多语言 | 当前单用户中文场景，可暂缓；若开源再补 | 低 |
| 大组件 1200+ 行 | 通用做法是容器/展示分离 | 按 Tab 或子域拆分 `DiffInspector`、`HubViews` | 中 |
| 无错误边界 | 主流项目均有 | 加 `ErrorBoundary` 包裹视图，避免单视图崩溃白屏 | 中 |

## 4. 后端设计对比

### 4.1 现状（实测）

| 维度 | Jws 现状 | 证据 |
| --- | --- | --- |
| HTTP | Node 原生 `http`，手写路由分发 | `workbench/server/handler.ts` 757 行 |
| 端点 | 工作台约 33 个 `/api/studio/*`；Hub 约 30 个 `/api/*` | 实测路由提取 |
| 请求体 | `readJsonBody` 上限 4 MB，强制 `application/json` | `handler.ts` |
| 鉴权 | Hub Bearer token；预览令牌 `timingSafeEqual` | `server.ts`、`handler.ts` |
| 分层 | `studio.ts`(2500) 编排 → `runners.ts`(372) 调模型 → `traffic.ts`(359) 预算限流 → `domains/index.ts`(161) 领域路由 → `tuner.ts`(280) 策略版本化 → `orchestrator.ts`(251) 多域编排 | 实测行数 |
| 领域路由 | **关键词 `lower.includes(kw)` 打分**，5 个内置域 | `domains/index.ts` `route()` |
| 模型工具 | DeepSeek 仅 5 个：`list_dir`/`read_file`/`write_file`/`edit_file`/`run_command` | `deepseek-agent.ts` |
| 工具安全 | `confinePath` 防越界，输出截断 16,000 字符，`maxSteps` 默认 36（上限 64） | 同上 |
| 知识检索 | Ollama `/api/embed`，失败降级 `local-hash-128`（128 维 TF 哈希，非语义） | `brain/rag.ts` |
| 资料处理 | `processor.ts` 仅 59 行：分类 + 图片描述，**无链接正文抓取、无 RSS、无文件解析入脑** | `hub/src/processor.ts` |
| 文档解析 | 限 500 KB、PDF 限 100 页 / 10 万字，仅 md/txt/json/csv/docx/pdf，**无 xlsx、无 OCR 接入** | `workbench/server/documents.ts` |
| 事项准备 | `context.ts` 37 行，关键词匹配 + **硬编码草稿模板**，未调模型 | `hub/src/assistant/context.ts` |
| 协作运行时 | `handlers.ts` 规则型，**无模型调用**；工具仅 6 个 | `hub/src/runtime/` |
| 对外接口 | **无 MCP** | 全仓检索无 MCP server |
| CI | **无** `.github/workflows` | 实测 |
| 提交历史 | 仅 1 个提交 `0ec3332`，工作区大量未提交改动 | `git log` |

### 4.2 差距与建议

| 差距 | 对照项目做法 | 建议 | 优先级 |
| --- | --- | --- | --- |
| 无 schema 校验层 | dify/n8n 用 zod/OpenAPI 校验入参 | 在 `handler.ts` 前加 zod 校验中间层，端点契约集中定义 | 高 |
| 领域路由靠关键词 | dify 用模型/向量分类 | 保留关键词作快速路径，命中不足时降级到模型分类；记录路由准确率 | 高 |
| 链接正文抓取缺失 | karakeep 有完整抓取 + 归档管线 | 在 `processor.ts` 补链接抓取（正文提取 + 失败重试 + 状态可见） | 高 |
| 文档解析窄 | markitdown 覆盖极广 | 补 xlsx；接入已有 Umi-OCR 处理扫描件；放宽 500 KB 限制并改流式 | 高 |
| 事项草稿是模板 | khoj 用模型生成 | `context.ts` 接入知识召回 + 模型生成，保留模板作降级 | 高 |
| 检索降级为哈希向量 | khoj/dify 用真实 embedding | 降级状态显式可见；同维不同模型隔离；提供重建入口 | 高 |
| 工具集过窄（5 个） | OpenClaw 有 Skills/Plugins 体系 | 补 `grep`/`glob`/`fetch`/`run_tests` 等；建立工具注册表 | 中 |
| 无 MCP 对外接口 | memos、karakeep、screenpipe 均有 | 评估暴露只读 MCP（知识检索 + 事项查询） | 中 |
| 无 CI | 主流项目标配 | GitHub Actions 跑 `test` + `typecheck:frontend` + `build:frontend` | 高 |
| 无统一用户自定义定时/事件入口 | n8n/activepieces 触发器体系 | 在 `runtime/scheduler.ts` 之上加用户可配置触发器 | 中 |
| 单提交历史、大量未提交改动 | — | 先分批提交建立可回溯基线，再开新分支做改造 | 高 |

## 5. 值得借鉴但不建议照搬

| 项目 | 值得借鉴 | 不建议照搬的原因 |
| --- | --- | --- |
| OpenClaw | 技能/插件注册、子 Agent 契约、持久调度 | 体量巨大，引入会破坏 Jws 现有单一数据归属 |
| dify | 知识库流水线、前端路由与懒加载 | Python 技术栈，与 Jws 的 TS 全栈不一致 |
| n8n | 节点注册与触发器抽象 | 可视化编排对单用户场景过重 |
| karakeep | 链接抓取与归档管线 | AGPL-3.0，只借鉴流程不复制代码 |
| screenpipe | 屏幕历史与 MCP | 商业许可，且 Jws 已有定向窗口截图 |
| mem0 | 记忆抽取与冲突消解 | 引入第二套记忆存储会与知识大脑冲突 |

## 6. 本轮基线验证结果（实测）

| 命令 | 结果 |
| --- | --- |
| `pnpm run test:hub` | 159 用例，pass 159，fail 0，耗时 5686 ms |
| `pnpm run test:workbench` | 134 用例，pass 134，fail 0，耗时 28233 ms |
| `pnpm run test:desktop` | 5 用例，pass 5，fail 0，耗时 862 ms |
| `pnpm run typecheck:frontend` | 通过，无输出错误 |
| `pnpm run build:frontend` | 成功，53 模块，JS 451.47 KB / CSS 64.69 KB |

合计 **298 个用例全部通过**。这是当前工作区（含未提交改动）的基线，不代表已发布版本。

## 7. 建议推进顺序

1. **建立可回溯基线**：分批提交当前改动，补 `.github/workflows` 跑 test + typecheck + build。
2. **前端路由与分包**：引入路由、视图懒加载，首屏体积降到 200 KB 以内。
3. **契约层**：`workbench/shared` 定义 zod schema，前后端共用，替换手写 `typeof` 校验。
4. **资料管线**：`processor.ts` 补链接抓取与 RSS；`documents.ts` 补 xlsx 与 OCR 接入。
5. **事项与检索质量**：`context.ts` 接模型与知识召回；检索降级状态可见化。
6. **工具与对外接口**：扩充 DeepSeek 工具集，评估只读 MCP。

前 3 项是工程地基，改动风险低、收益确定；第 4–6 项涉及产品能力，需逐条验证后再定稿。
