# Jws 开源选型与代码改造映射

日期：2026-12-03。本文承接 [八个方向、48 项能力](personal-ai-system-function-map.md)，把产品需求落实到开源组件、现有代码和新增模块。

本文是选型与改造方案。本轮核对了现有实现和官方资料，没有安装这些新组件或改动业务代码。直接接入表示建议实施的方式；实际版本、安装可用性和运行结果须在对应任务中记录。

## 1. 选型结论

Jws 继续拥有统一的来源、记忆、事项、项目、任务、产物与运行状态。稳定的专用能力通过库、命令行或接口接入；成熟应用提供可核对的流程和数据模型参考。

### 1.1 建议直接复用的组件

| 组件 | 作用 | 建议接法 | 接入阶段 |
| --- | --- | --- | --- |
| [Ollama](https://docs.ollama.com/api/embed) | 本地模型与向量生成 | 沿用已有 HTTP 接入；向量优先适配 /api/embed，保留有明确检测的旧接口兼容；记录实际模型和维度 | 第一批修正知识链路 |
| [Umi-OCR](https://github.com/hiroi-sora/Umi-OCR) | 截图、图片、扫描文档识别 | 复用 Jws 已有本机服务和 HTTP 适配，形成通用 OCR 作业；具体 PDF 接口和当前安装版本单独验收 | 第一批资料准备，后续扩展工作记录 |
| [Mozilla Readability](https://github.com/mozilla/readability) | 从已取得的网页 HTML 提取正文 | Node 组件，配合 DOM 实现（例如 jsdom）；正文、来源时间和原始链接交给统一采集作业 | 链接与研究资料 |
| [Playwright](https://playwright.dev/docs/library) | 网页操作、下载与网页结果核验 | 作为受任务管理的浏览器执行器，使用专用上下文及运行记录；浏览器二进制单独检测 | 项目与工作执行 |
| [Pandoc](https://pandoc.org/MANUAL.html) + [LibreOffice](https://help.libreoffice.org/latest/en-US/text/shared/guide/start_parameters.html) | 文档/演示导出及 Office 文件到 PDF 转换 | 独立子进程与输出目录；按需用 Pandoc 的模板生成文档，再由可用转换器输出与核对 PDF | 成果生产 |
| [ExcelJS](https://github.com/exceljs/exceljs) | XLSX/CSV 的读取、结构与文件生成 | 文档和数据处理适配器；公式计算结果另交可用计算引擎或明确标为未计算 | 工作数据与成果生产 |
| [ts-fsrs](https://github.com/open-spaced-repetition/ts-fsrs) | 根据复习反馈安排下次复习 | 作为 Jws 学习服务的调度组件，学习目标、练习和证据由 Jws 保存 | 学习方向 |

Readability 负责正文提取，不提供搜索结果，也不执行网页操作。Playwright 负责浏览器，不能据此宣称 Windows 全部原生软件都能操作。文档转换与最终视觉验收也分别记录。

### 1.2 后续按实际场景启用的适配器

| 组件/服务 | 使用条件 | Jws 中的归属 |
| --- | --- | --- |
| [SearXNG](https://docs.searxng.org/dev/search_api.html) | 需要自托管网页搜索时配置实例并开启 JSON 格式；公共实例的 JSON 不保证可用 | research 的搜索提供方；不持有任务和记忆 |
| [Anki-Connect](https://github.com/FooSoft/anki-connect) | 需要使用 Anki 生态时，Anki Desktop 运行并启用插件；先查询实际 API 能力 | learning 的卡片适配器；每张卡片明确由 Anki 或 Jws 调度，避免重复复习计划 |
| [FlaUI](https://github.com/FlaUI/FlaUI) | 确定具体 Windows 原生软件后，验证其 UI Automation 支持 | 独立 .NET 执行器；由 Jws 调用并核对结果，首期先覆盖明确的软件与流程 |

ts-fsrs 当前文档的 v6 要求 Node >=24；Jws 的 Node 基线符合这一最低要求，但 API 适配仍需锁定版本并验证。Anki-Connect 当前推荐新集成使用 API v1，先通过 api.describe 核对能力；不能直接沿用旧版示例假设所有方法都存在。

## 2. 前面六个高星应用怎样使用

| 项目 | 在 Jws 中借鉴什么 | 本次选型方式 | 为什么这样选 |
| --- | --- | --- | --- |
| [OpenClaw](https://github.com/openclaw/openclaw) | 持久调度、真实子任务生命周期、设备能力、执行回执与恢复 | 参考流程/契约，落到 Jws 现有调度和执行路径 | Jws 已有研发总控、预算和手机协议；任务状态继续由 Jws 维护 |
| [Karakeep](https://github.com/karakeep-app/karakeep) | 链接/RSS 到原文、解析、摘要、标签、索引的后台作业 | 参考处理管线，使用 Readability、Umi-OCR 和现有解析器完成适配 | 资料进入同一个收集箱，后续事项与知识引用保持一致 |
| [Khoj](https://github.com/khoj-ai/khoj) | 指定目录同步、语义检索、引用问答、专题研究 | 参考检索体验与评估方法，增强现有 brain | 已有 global/domain/project 记忆和 Ollama，不另切换知识主库 |
| [Blinko](https://github.com/blinkospace/blinko) | 快速记录、系统分享、标签、索引健康和定时 AI 作业 | 参考交互与作业状态，不引入其完整数据库和调度栈 | 当前手机原生采集与工作台入口继续复用 |
| [Memos](https://github.com/usememos/memos) | 笔记编辑归档、可读导出、MCP 知识工具 | 参考数据操作与接口设计，增强 brain 与来源管理 | 相同资料、人工修订与任务引用由一个服务管理 |
| [Screenpipe](https://github.com/screenpipe/screenpipe) | 电脑活动记录、带时间的来源、历史检索和定时回顾 | 作为产品能力参考；首期扩展 Jws 自己的窗口/OCR 桥接 | 当前源码为 Screenpipe Commercial License；本轮未选择直接嵌入其代码或常驻采集进程 |

工程管理补充参考 [OpenProject](https://github.com/opf/openproject)：工作包、父子任务、里程碑、依赖、时间记录、问题与交付状态。Jws 自己的台账和验收继续是权威记录；只有以后明确需要连接一个既有 OpenProject 实例时，才增加外部 API 适配器。

这些应用提供能力参考，不表示计划复制其全部源代码。后续若实际引入代码或发布二进制，应固定来源版本、保留相应许可与归属信息，并核对该版本要求。

## 3. 八个方向对应的改造

以下“新增”路径是拟议落点，当前不存在；链接指向现有文件。

### D1 日常琐事：增强现有 assistant

参考 OpenClaw 的调度与恢复思路，以及 Memos 的记录修订与归档方式。

- 改 [assistant/types.ts](../hub/src/assistant/types.ts)：在现有 waiting 状态上补等待对象、等待起点、下次跟进、事项所属场景、周期规则与周期实例引用。保留旧状态和旧文件可读取。
- 改 [assistant/service.ts](../hub/src/assistant/service.ts)、[infer.ts](../hub/src/assistant/infer.ts)：同一承诺的新消息补充更新；区分本人承诺、对方承诺和候选建议；相关消息以来源 ID/人物/上下文核对后合并。
- 改 [assistant/context.ts](../hub/src/assistant/context.ts)：保留规则准备，增加带证据的知识召回和可选模型草稿；不覆盖人工编辑。
- 改 [assistant/reminders.ts](../hub/src/assistant/reminders.ts)、[state.ts](../hub/src/assistant/state.ts)：周期实例、延期、完成和重新打开与提醒一致；按来源时间处理重放消息。
- 新增 hub/src/automation/：计划与事件触发记录、补跑策略和唯一运行标识；依赖任务推进仍由现有 runtime 负责。
- 改 [HubViews.tsx](../workbench/frontend/src/components/HubViews.tsx)、[api.ts](../workbench/frontend/src/api.ts)：显示“我该做”“等别人”“待确认”“已收尾”，可打开来源和准备材料。

关联：LIF01–LIF06；旧工单 A01–A03、O04、M01–M02。完成场景：一件真实日常交办从来源进入，经过准备、提醒与跟进，明确收尾。

### D2 工程化项目管理：增加真实工作项，保留研发执行链路

参考 OpenProject 的项目管理对象与 OpenClaw 的子任务运行模型。

- 改 [shared/project-manager.ts](../workbench/shared/project-manager.ts)：增加需求版本、里程碑、工作项、依赖、预计/实际投入、变更、产物与验收引用。运行中的 Agent 计划与长期项目工作项分别保存。
- 改 [project-manager.ts](../workbench/server/project-manager.ts)：项目完成以工作项和验收为依据；把现有“转入研发”的交接记录与实际研发会话和产物绑定。
- 新增 workbench/server/project-work-items.ts：项目工作项的版本、状态、依赖和变更记录。
- 改 [orchestrator.ts](../workbench/server/orchestrator.ts)：上下游传递完整产物引用和版本；继续、取消、失败和重启都对应同一运行记录。
- 改 [domains/index.ts](../workbench/server/domains/index.ts)：将说明性 DomainPackSpec 补成实际可调用的规划、执行、验收和经验提取适配器。
- 改 [studio.ts](../workbench/server/studio.ts)、[runners.ts](../workbench/server/runners.ts)、[traffic.ts](../workbench/server/traffic.ts)：保留规划/开发/独立验收，增加父子预算归集及实际工作项回写。
- 改 [ProjectManagerView.tsx](../workbench/frontend/src/components/ProjectManagerView.tsx)、[ExecutionDetails.tsx](../workbench/frontend/src/components/ExecutionDetails.tsx)：展示里程碑、依赖、阻塞和验收证据，完成比例使用明确口径。

关联：PRJ01–PRJ06；旧工单 O01–O03、B02。完成场景：一个工程需求经执行和验收后交付，能从项目工作项回到实际改动、产物和检查记录。

### D3 研究与判断：通用研究服务复用已有专题经验

参考 Karakeep 的来源管线和 Khoj 的引用问答，保留已有币圈研究的专用数据和规则。

- 新增 hub/src/research/：专题、研究问题、来源、证据、结论版本、决策与复盘对象。
- 新增 hub/src/ingest/web.ts、feeds.ts：受限抓取、Readability 正文、RSS 游标、原文归档与重试。
- 新增 workbench/server/connectors/search.ts：统一搜索结果契约；需要自托管搜索时接 SearXNG。
- 改 [crypto/service.ts](../hub/src/crypto/service.ts)及 [sources.ts](../hub/src/crypto/sources.ts)：提取可共用的来源元数据和变化通知适配；币圈专有行情、研判和复盘继续由 crypto 拥有。
- 改 [domains/index.ts](../workbench/server/domains/index.ts)、[project-manager.ts](../workbench/server/project-manager.ts)：允许资料收集角色调用明确的研究工具，并在无工具/来源失败时返回缺口。
- 工作台增加专题视图；保留 [CryptoView.tsx](../workbench/frontend/src/components/CryptoView.tsx)的既有专题入口。

关联：RES01–RES06；旧工单 C02、K02–K04、A01–A03。完成场景：一项长期研究有证据、有变化提醒、有当时判断与事后复盘。

### D4 学习与能力积累：Jws 管学习，专用组件管复习

首选 ts-fsrs 作为复习调度库；需要 Anki 生态时才配置 Anki-Connect。

- 新增 hub/src/learning/：能力目标、知识点、练习、作答、反馈、掌握证据、复习卡与复习日志。
- 将 ts-fsrs 包装为本地调度适配器；提交真实复习反馈后才更新下一次计划。它不承担知识讲解或练习正确性判定。
- 新增 workbench/server/connectors/anki.ts（可选）：能力探测、卡片映射、来源引用、错误与同步游标；明确卡片调度归属。
- 改 [domains/index.ts](../workbench/server/domains/index.ts)、[command/router.ts](../hub/src/command/router.ts)：从当前任务提取学习问题，调用知识检索与练习验证；保留问题来源。
- 工作台新增学习视图，今日入口展示复习计划与当前项目相关的学习任务。

关联：LRN01–LRN06；旧工单 K03/K04、A01、B01。完成场景：一个实际能力缺口能经过讲解、练习、应用、复习形成可查的掌握证据。

### D5 内容与成果生产：增加产物服务和格式适配器

使用 Pandoc、LibreOffice、ExcelJS，并沿用现有文档解析组件。

- 改 [documents.ts](../workbench/server/documents.ts)：抽出可复用解析接口；需求附件的原限制与通用资料库容量分别配置；增加 XLSX 读取适配。
- 新增 workbench/server/artifacts/：产物 ID、版本、输入来源、生成器、文件路径、校验值、内容检查和渲染检查记录。
- 新增格式适配器：Pandoc 生成支持的 DOCX/PPTX 等输出；LibreOffice 负责可用格式转换；ExcelJS 处理 XLSX/CSV 结构与文件生成。
- 改 [executables.ts](../workbench/server/executables.ts)、[runners.ts](../workbench/server/runners.ts)：探测实际可执行程序、版本与能力；独立输出目录、超时和取消，不覆盖原件。
- 改 [domains/index.ts](../workbench/server/domains/index.ts)、[ThreadWorkspace.tsx](../workbench/frontend/src/components/ThreadWorkspace.tsx)、[workspace-assets.ts](../workbench/server/workspace-assets.ts)：产物预览、引用、反馈和下载。
- 视觉类图像/音视频生成另建提供方适配器，不能用“完成格式转换”代替媒体生成能力。

关联：CRT01–CRT06；旧工单 C03、O01–O02、B01–B02。完成场景：从原始资料生成可打开、经过内容与格式检查的成品，并能按反馈保留版本修订。

### D6 工作业务处理：建立工作事项与流程，复用任务和产物

参考 OpenProject 的工作项流转及 Memos 的来源记录；行业规则由 Jws 的场景模板表达。

- 新增 hub/src/work/：工作事项、联系人引用、会议、行动项、资料清单、可配置阶段与交接记录。
- 改 [assistant/service.ts](../hub/src/assistant/service.ts)：工作承诺复用同一事项 ID；有工程交付时关联项目 ID 和工作项 ID。
- 改 [domains/index.ts](../workbench/server/domains/index.ts)、[project-manager.ts](../workbench/server/project-manager.ts)：资料准备、报告、报价/合同资料和项目交接使用相应执行适配。
- 接入会议来源时分别记录录音、转写和纪要；尚无来源时可人工导入，不创建虚构会议事实。
- 工作台增加工作事项及人物关联视图，复用准备草稿、产物预览和交接入口。

关联：WRK01–WRK06；旧工单 O01/O02/O04、K03、A03。完成场景：一条沟通诉求能关联到材料、执行、交付和后续回应。

### D7 长期目标管理：在 Jws 内建立跨方向的目标模型

借鉴 OpenProject 的阶段与依赖安排；生活、工程、学习的取舍以用户确认目标为依据。

- 新增 hub/src/goals/：目标、指标、阶段、资源约束、关联项目/事项/学习任务、选择理由和复盘。
- 从 [shared/project-manager.ts](../workbench/shared/project-manager.ts)的项目目标引用上层目标；保留项目自己的验收与期限。
- 将目标引用加入事项、学习和工作对象；完成状态由对应对象的真实结果提供。
- 改 [command/router.ts](../hub/src/command/router.ts)、通用自动化与今日入口：形成周/日安排、冲突解释和阶段回顾。
- 工作台新增目标视图；图表和完成比例仅在指标与数据足够时展示。

关联：GOL01–GOL06；旧工单 A01/A03、O02/O03、B01。完成场景：一个长期目标有实际行动和项目支撑，并能依据进展调整安排、保留历史理由。

### D8 跨应用与设备操作：分开接入网页、原生软件与手机能力

网页使用 Playwright；指定 Windows 原生软件后续用 FlaUI 适配；手机保留既有原生工程和通信协议。

- 新增 workbench/server/connectors/：统一能力发现、连接状态、输入输出、范围、超时、取消、执行回执与恢复位置。
- 改 [deepseek-agent.ts](../workbench/server/deepseek-agent.ts)、[runners.ts](../workbench/server/runners.ts)：通过具名工具调用浏览器/文档/软件适配器；项目规划角色的执行边界继续独立控制。
- 改 [desktop/main.cjs](../desktop/main.cjs)、[preload.cjs](../desktop/preload.cjs)、[live-capture.cjs](../desktop/live-capture.cjs)：复用已选择窗口的采集能力，扩展工作记录和实际设备状态。
- 改 [CollectorSettings.java](../android/app/src/main/java/com/jws/collector/CollectorSettings.java)、[NotificationCollectorService.java](../android/app/src/main/java/com/jws/collector/NotificationCollectorService.java)、[MainActivity.java](../android/app/src/main/java/com/jws/collector/MainActivity.java)：应用级过滤、暂停及授权/连接/上报状态分别展示。
- 改 [mobile/service.ts](../hub/src/mobile/service.ts)、[PhoneNoticeActivity.java](../android/app/src/main/java/com/jws/collector/PhoneNoticeActivity.java)：任务引用、最新结果和待处理动作；保留原有加密、限额与 displayed/opened 语义。
- 鸿蒙入口 [Index.ets](../mobile/entry/src/main/ets/pages/Index.ets)和 [CollectorService.ets](../mobile/entry/src/main/ets/platform/CollectorService.ets)按目标 SDK/真机支持接入，不把 Android 能力标成鸿蒙已支持。

关联：DEV01–DEV06；旧工单 O02/O03、M01–M03、L01、B03。完成场景：一次跨应用/跨端操作有可回查结果，中断后能续接且不会重复已经完成的动作。

## 4. 所有方向先共用的知识与来源改造

这些改造按场景逐步交付，不取代第一优先级的日常事务。

| 现有位置 | 实际问题/改造点 | 参考或复用 |
| --- | --- | --- |
| [brain/rag.ts](../hub/src/brain/rag.ts) | 当前使用 /api/embeddings 与单向量返回；增加 /api/embed、输入批次、全量数值校验、接口能力检测和明确降级结果 | Ollama 官方 API |
| [brain/types.ts](../hub/src/brain/types.ts)、[service.ts](../hub/src/brain/service.ts)、[schema.sql](../hub/src/brain/schema.sql) | 切片记录向量空间身份与版本；查询不能只按维度比较；增加来源定位、索引与迁移状态 | Karakeep 的模型兼容性要求，Khoj 的来源检索体验 |
| [brain/backfill.ts](../hub/src/brain/backfill.ts) | 消除仅取前段带来的信息缺失，使用持续入脑作业、来源策略和可恢复游标 | Karakeep 的处理管线 |
| [brain/local-store.ts](../hub/src/brain/local-store.ts)、[mysql-store.ts](../hub/src/brain/mysql-store.ts) | 历史候选覆盖、按范围检索、版本修订、重建与恢复；保持后端状态真实 | 保留 Jws 存储抽象 |
| [KnowledgeGraphView.tsx](../workbench/frontend/src/components/KnowledgeGraphView.tsx) | 召回使用用户选中的范围；返回证据和原文入口；随后加入受证据约束的回答 | Khoj；Memos 的可读记录体验 |
| [processor.ts](../hub/src/processor.ts)、[server.ts](../hub/src/server.ts)、[config.ts](../hub/src/config.ts) | 原件接收、分类、解析、入脑拆成可恢复作业；来源事件连接事项与各领域 | Karakeep；Blinko 的处理状态 |
| [package.json](../package.json)、[workbench/package.json](../workbench/package.json)、[hub/package.json](../hub/package.json)、[desktop/package.json](../desktop/package.json)、pnpm-lock.yaml | 只在真正使用组件的包声明依赖；可选执行器与基础接收服务分离；当前文档解析依赖位置也要一并理顺 | 新组件按职责接入并固定版本 |

## 5. 建议形成的 12 组实施工单

表中依赖为工程先后关系；同一组应继续拆成适合独立验证的小改动。

| 编号 | 交付组 | 主要改动 | 开源依据 | 依赖 | 对应旧任务 |
| --- | --- | --- | --- | --- | --- |
| INT01 | 日常事项、等待与周期事务 | assistant 类型、迁移、服务、提醒、事项页 | OpenClaw 调度、Memos 修订方式 | 无 | A01、O04、M02 |
| INT02 | 知识召回正确性 | 向量身份、降级、范围、历史覆盖和原文证据 | Ollama、Khoj、Karakeep | 无 | K01–K04 |
| INT03 | 来源与通用入脑作业 | 接收、解析、OCR、网页正文、索引作业 | Readability、Umi-OCR；Karakeep 管线 | 无 | C01–C04、K02 |
| INT04 | 项目工作项与里程碑 | 长期工作项、依赖、变更和实际交付关联 | OpenProject | 无 | O01、O02 |
| INT05 | 领域实际执行与产物交接 | DomainPack 执行器、完整产物、取消恢复、父子预算 | OpenClaw；既有 Studio | INT04 | O01–O03 |
| INT06 | 通用专题与研究证据 | 搜索/订阅、证据、情景、变化和复盘 | Khoj、Karakeep；SearXNG 可选 | INT02、INT03 | C02、A01–A03 |
| INT07 | 学习与复习 | 目标、练习、证据、复习日志；Anki 可选 | ts-fsrs、Anki-Connect | INT02 | A01、B01 |
| INT08 | 可验证成果生产 | 产物版本、文档/表格适配、转换与渲染核对 | Pandoc、LibreOffice、ExcelJS | INT03、INT05 | C03、O01–O02 |
| INT09 | 工作事项与交接 | 人物/会议/阶段、沟通承诺、资料准备、交接包 | OpenProject；既有 assistant | INT01、INT04 | O04、A03 |
| INT10 | 跨方向目标与回顾 | 目标、阶段、资源、项目/事项/学习引用 | OpenProject 的规划对象；Jws 自己的目标模型 | INT01、INT04 | A03、O03、B01 |
| INT11 | 工具与设备执行 | 能力登记、Playwright、可选 FlaUI、手机引用与操作结果 | Playwright、FlaUI；OpenClaw 设备契约 | INT05 | M01–M03、L01 |
| INT12 | 记忆维护与恢复 | 修订归档、产物/事项引用、导出恢复和知识工具 | Memos；既有存储后端 | INT02、INT03 | B01–B03 |

第一优先级从 INT01 开始做日常场景，同时推进该场景实际需要的 INT02/INT03 子项。第二优先级是 INT04/INT05 的工程项目交付。其余组仍保留在范围内，按实际依赖和用户最常发生的场景细分，避免等待所有共用组件完成后才有可用功能。目标服务可以先关联事项和项目，INT07 完成后再接入学习对象。

## 6. 第一批应该具体改哪些

2026-12-03 实施进度：INT01 已交付首个可用增量，后端与新版工作台“事项”页已接通，构建已同步到 `workbench/dist`。新增 `assistant/recurrence.ts` 与 `hub/test/assistant-workflows.test.ts`；完整操作语义、API 和限制见 [事项跟进说明](assistant-workflow.md)。全量 Hub 146 项、工作台 69 项通过，类型检查和前端构建通过；独立数据的浏览器操作已验证。

已实现：显式等待对象、等待内容、下次跟进，完成停止提醒，按天/周/月及间隔重复，本次完成/跳过、停止未来重复、本次改期、月末与时区、漏期接续、修订冲突、重启恢复。日常周期沿用 assistant 的持久状态和提醒调度器；尚未接入另一套 automation 触发。称呼关联仍是候选资料匹配，同名人物身份消歧、修改整个系列及场景归属字段继续保留在 INT01 后续范围内。INT01 全组尚未完成。

### 第一张：等待与跟进

修改 assistant/types.ts、state.ts、service.ts、reminders.ts 与 HubViews.tsx，补等待对象、下次检查、改期和收尾。验收包含：新消息匹配、同名人物冲突、重复消息、完成停止提醒、重启恢复。复用现有词语匹配与提醒即可先交付，不等待模型能力全部扩建。

### 第二张：周期事项

在第一张的数据迁移基础上增加重复规则与实例，接入 automation 的持久触发记录。验收包含：只完成本次、修改后续周期、错过执行、静默、离线恢复及不重复创建。

### 第三张：准备资料与引用

修改 brain/rag.ts、types.ts、service.ts、backfill.ts、assistant/context.ts、KnowledgeGraphView.tsx；把正确范围的召回、真实来源和可编辑草稿接到日常事项。验收包含：同维不同模型、模型离线、长文尾部、500 条以外旧资料、人工草稿保留。

2026-12-03 已交付第二个增量：修复模型身份与协议隔离、实际模型记录、片段最相关引用、全文导入、旧资料分页召回、不同来源误合并和来源更新；事项页可整理引用、查看原文并保留人工草稿，知识页可选择项目/领域。新增 `KnowledgeReferences.tsx` 和 `brain-recall.test.ts`。13 项新增场景通过，最新 Hub 159 项、工作台 69 项通过；类型检查、生产构建和独立数据的浏览器流程通过。

本增量仅使用既有 Node/React 与 HTTP 接口，没有新增依赖、接管外部开源应用或部署模型/数据库。向量协议使用本机模拟服务验证，浏览器使用本地存储与本地检索。INT02/INT03 后续仍需覆盖统一连接器、通用附件解析、全库索引重建与模型草稿；具体运行限制见 [资料引用说明](assistant-workflow.md#新版工作台准备资料与来源引用)。

### 第四张：项目工作项与实际交付

修改 shared/project-manager.ts、project-manager.ts、orchestrator.ts、domains/index.ts、ProjectManagerView.tsx；增加持久工作项及与研发会话/产物/验收的关联。验收包含：需求变更、依赖、返工、取消、重启续接和已完成上游不重做。

2026-12-03 已交付第三个增量：新增 `server/project-work-items.ts`、`ProjectWorkItemsPanel.tsx` 和 14 项场景测试，接通单项规划产物→持久工作项→实际 Studio 研发→交付副本→逐条人工验收。已有 `studio.ts` 承担研发执行与失败恢复，本次未扩建通用 `orchestrator.ts` 或 DomainPack 执行器，也未接管 OpenProject 部署。

本批已实现需求版本、同项目依赖及循环检查、里程碑分组、目标日期/优先级、人工预计及实际投入、返工/取消/重开、历史会话与证据、修订冲突、重启续接，以及按有效验收计算项目/里程碑进度。需求或上游验收变化撤回下游交付；模型 PASS 不直接计算为工作项完成。下游续改已验收但未提交 Git 的文件时核对输入指纹，未知任务前改动及未发生续改的继承文件不计入交付；相同或嵌套工作目录的并发研发受保护。

INT04/INT05 已交付工程项目首个闭环，完整操作、存储/API 和边界见 [项目管理说明](project-management-agent.md#工作项与交付验收)。INT04 的独立里程碑计划由第六张继续交付，显式投入计时由第七张补充；甘特图、活动自动识别和负责人/资源安排仍待补充。INT05 仍缺面向各领域的通用执行器、父子预算及跨领域交接。本批继续使用既有 Node/React 和研发适配，无新增依赖。隔离项目界面验证与本地模拟模型通过，不代表已经运行真实模型或完成真实项目交付。

第三批检查：Hub 159 项、工作台 83 项、桌面 5 项共 247 项通过，前后端类型检查与生产构建通过，构建已同步至 `workbench/dist`。

### 第五张：拆解计划预览与批量导入

2026-12-03 已交付第四个增量：新增 `project-work-plan.ts`、`ProjectWorkPlanImporter.tsx` 和 11 项场景测试。项目拆解角色请求结构化计划，页面展示可核对、可调整的需求、依赖、验收标准和安排；校验通过后，将 1–50 个工作项及导入回执在同一台账中一次保存，接入既有研发与人工验收流程。重复导入复用原批次，不覆盖后续需求版本与验收；旧文字产物可手工修正，已导入回执可独立于浏览器草稿恢复。

计划内容与来源变化需重新校验；循环或悬空依赖、非法字段及超限内容拒绝整批导入。依赖只指向本批计划编号，跨批关联可在导入后编辑。导入只建立待研发工作项，不自动实施、提交 Git 或部署。实现继续复用既有 Node/React，未新增依赖或部署外部项目；独立里程碑见下一张，资源计划及 INT05 的跨领域执行继续保留。操作与接口见[批量导入说明](project-management-agent.md#拆解计划批量导入)。

第四批检查：Hub 159 项、工作台 94 项、桌面 5 项共 258 项通过，前后端类型检查、生产构建和隔离项目界面全流程通过，前端已同步至 `workbench/dist`。模型全部为本地模拟，Windows 工作台测试文件串行运行，具体命令见项目管理说明。

### 第六张：独立里程碑计划与阶段验收

2026-12-03 已实现第五个增量：新增 `project-milestones.ts`、`ProjectMilestonesPanel.tsx` 和 13 项场景测试。独立计划保存阶段目标、开始/目标日期、1–12 条标准、最多 200 个显式成员及 20 个上游阶段，并接入项目结项门禁。工作项原有的同名里程碑分组保持兼容，不自动迁移或绑定；阶段依赖只约束阶段验收，工作项继续按自身依赖推进研发。

名称、目标、标准、成员或依赖变化需原因并形成完整范围版本；日期只调整安排，旧验收日期快照保留。全部成员和上游有效验收后，才能逐条人工确认阶段通过。验收同时核对当前 revision 与 acceptanceFingerprint；成员交付或上游验收变化返回 409 并要求重新核对，旧阶段与下游阶段相应失效。空阶段不能验收，取消成员不从分母移除；取消阶段退出统计范围，全部阶段取消时比例为空，工作项原有完成门禁仍有效。新建或变更使完成条件失效时重开已完成项目。

范围历史、验收快照与操作保存在独立 `project-milestones.json`，备份需连同工作项、证据和会话/产物台账一起保留；坏数据保留原文件。截止日期按上海日期判断，当天不逾期。详细操作、接口和边界见[独立里程碑说明](project-management-agent.md#独立里程碑计划与阶段验收)。本批继续使用既有 Node/React，无新增依赖或外部项目部署；显式投入计时见下一张，甘特图、活动自动识别、负责人/资源计划及通用跨领域执行仍在后续范围。

第五批检查：Hub 159 项、工作台 107 项、桌面 5 项共 271 项通过，前后端类型检查与生产构建通过。前端已同步至 `workbench/dist`，index/JS/CSS 的 SHA-256 校验一致；真实服务与隔离目录的界面流程验证阶段进度 0%→50%→100%、上游范围变更导致下游需重验、空阶段、取消/重开、历史及刷新恢复，无控制台错误。模型为本地模拟，功能验证不等于真实项目已验收交付。演示服务已停止，正式工作台需从托盘退出后重新打开以加载后端新接口。

### 第七张：项目投入计时与核对台账

2026-12-04 第六个增量接通 `project-time.ts`、共享上海日期转换和 `ProjectTimePanel.tsx`：用户明确启动全局个人计时器，可暂停、继续、结束或放弃；结束形成待核对明细，人工确认后才进入项目、工作项及日期汇总。手工补记同样先待核对，单条不超过 24 小时且结束不晚于当前时间。已确认明细跨项目检查半开区间重叠，避免个人投入重复计入；相邻区间可以衔接。

后台每 15 秒保存检查点。重启、检查点间隔超过 120 秒、时钟倒退或累计计时超过 12 小时，会保留至最后检查点并转待恢复，之后的间隔不自动补算。计时器暂停或待恢复时仍占用全局位置，结束/放弃后才能新开；旧开始请求不能在结束后复活计时，重复结束复用原草稿。原工作项 `actualMinutes` 单列保留，不与新明细相加，也不被计时结果覆盖。

明细支持带原因更正、作废与恢复；已确认明细更正后回到待核对，时间和操作历史保留。上海日期采用 IANA 规则及历史夏令时，跨午夜按对应日期分配；重复或不存在的本地时间不能直接保存。暂停/完成项目与取消工作项限制新开或续接计时，已发生历史可继续收尾；项目暂停前需暂停/结束计时，结项前需结束/放弃。独立 `project-time.json` 保存明细、检查点、历史与幂等回执，备份需连同项目和工作项台账保留，坏数据不覆盖原件。

这条链路不检测电脑活动，不判断人是否在工作，不用 AI 运行耗时推算人类工时。用户仍需核对实际投入，忘记暂停时更正记录。实现复用既有 Node/React，无新增依赖；甘特图、人员/资源排期、活动自动识别及通用跨领域执行仍待补充。操作与接口见[投入计时说明](project-management-agent.md#项目投入与计时)。

第六批检查：新增 20 项工时场景，Hub 159 项、工作台 127 项、桌面 5 项共 291 项通过，前后端类型检查与生产构建通过。构建已同步至 `workbench/dist` 并核对资源指纹。真实服务与隔离数据的界面验证计时/暂停/续接、补记、更正重核、跨项目占位、上海分日、重启恢复、作废/恢复和历史，未调用模型。模拟服务已停止，正式工作台需从托盘退出后重开。

## 7. 实施时要固定的边界与验证

- 每个连接器写清实际输入输出和可用性。搜索、正文提取、OCR、转写、生成、转换、执行与最终验收分别记录。
- Pandoc 直接生成 PDF 需要实际可用的 PDF 引擎；若使用 LibreOffice 路径，检测转换器并独立核对版式和字体。
- Readability 的 DOM 环境不启用网页脚本或自动加载资源；对外显示提取的 HTML 前使用合适的净化处理，纯文字索引用提取文本。
- 学习复习算法只负责日期安排；掌握判定依赖练习或实际应用证据。没有足够反馈时保持默认参数并清楚记录。
- Playwright/FlaUI 执行器使用独立运行记录、超时和停止机制。代码生成或点击成功不单独等于业务完成。
- 旧数据迁移保留原文件与版本。原采集接口、手机队列、提醒限额和加密协议保持兼容；新能力按当前任务的既有授权执行。
- 真正增加依赖时更新对应 package 清单与锁文件；可选组件不存在时返回清楚的能力状态，基础采集与记事继续运行。
- 代码实施后按模块运行 hub/test、workbench/test、desktop/test、前端检查及相应 Android/鸿蒙编译与真机验收。此轮文档检查不替代这些运行验证。

## 8. 本轮外部核实依据

- Ollama：[生成向量 API](https://docs.ollama.com/api/embed)，支持文本或文本数组，返回 embeddings 数组。
- Readability：[Node/DOM 用法及输出处理说明](https://github.com/mozilla/readability#readability).
- Umi-OCR：[项目功能与外部调用](https://github.com/hiroi-sora/Umi-OCR)，当前已有 CLI/HTTP 与图片/PDF 能力；具体部署版本单独检测。
- Playwright：[Library](https://playwright.dev/docs/library)，库与浏览器安装为不同步骤。
- OpenProject：[项目及功能列表](https://github.com/opf/openproject)，包括项目安排、任务、发布规划、时间记录与问题跟踪；本文作为工作流参考。
- ts-fsrs：[当前工具包与用法](https://github.com/open-spaced-repetition/ts-fsrs)，复习调度与参数优化是不同包，本次只选调度能力。
- Anki-Connect：[API v1](https://github.com/FooSoft/anki-connect/blob/master/API_V1.md)，要求 Anki Desktop 运行并查询实际能力。
- Pandoc：[格式与 PDF 引擎说明](https://pandoc.org/MANUAL.html)；LibreOffice：[命令行转换参数](https://help.libreoffice.org/latest/en-US/text/shared/guide/start_parameters.html)。
- ExcelJS：[工作簿组件](https://github.com/exceljs/exceljs)，具体公式与读写边界实施前核对选定版本。
- SearXNG：[Search API](https://docs.searxng.org/dev/search_api.html)，未开启的输出格式会返回 403。
- FlaUI：[Windows UI Automation 用法与后端差异](https://github.com/FlaUI/FlaUI)，目标软件兼容性逐项验证。
- OpenClaw：[持久自动化](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs.md)；Karakeep：[模型与向量兼容](https://docs.karakeep.com/configuration/different-ai-providers/)；Khoj：[自动化邮件配置](https://docs.khoj.dev/features/automations/)。
- Screenpipe：[当前 LICENSE](https://github.com/screenpipe/screenpipe/blob/main/LICENSE.md)；原六个项目的其他依据继续见[前轮核实清单](open-source-feature-gap-plan.md)。
