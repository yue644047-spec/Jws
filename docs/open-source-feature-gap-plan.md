# Jws 功能对照与补充实施清单

> 2026-12-03 选型落点：[开源选型与代码改造映射](open-source-integration-and-change-map.md)已明确具体组件、现有文件与新增模块。本清单的任务编号继续沿用。

> 2026-12-03：整体需求见[八个方向的详细功能方案](personal-ai-system-function-map.md)。本清单保留 22 项工程任务及其依赖，作为完整范围的一部分；业务交付优先级按功能方案 S1–S5 推进，不将本清单视为 Jws 的全部能力边界。

核对日期：2026-12-02。对照对象：Khoj、Blinko、OpenClaw、Screenpipe、Karakeep、Memos。

本文补充 [v2 完整架构与开发文档](jws-v2-development-guide.md)。v2 文档描述目标设计；本文保留 2026-12-02 源码核对时的增量任务基线。该次核对未重跑产品功能测试，也没有把外部项目全部安装后实测。后续逐批交付与运行验证记录在[改造映射的实施进度](open-source-integration-and-change-map.md#6-第一批应该具体改哪些)：日常等待/周期、知识引用及工程工作项已交付部分能力；这里的整组任务不因此视为全部完成。

## 1. 核对口径

- **已有实现**：已定位到实际处理代码；部署、长期运行、手机系统限制仍按原验收状态说明。
- **局部实现**：已有入口或底座，缺少数据流、质量控制、业务执行或产品闭环。
- **待接入**：当前范围未找到完整调用链，列为新增任务。
- **待实机验收**：代码存在，仍需在目标电脑、手机和实际网络中验证。
- 外部项目只作为具体能力的参考。这里不引入第二套主库、通知服务或 Agent 总控，不改变已建立的数据归属。
- 当前源码含大量既有未提交变动，以本轮工作区为核对基线。本文的任务状态不代表这些变动已合并或发布。

## 2. 六个项目分别补什么

| 参考项目 | 已核实的外部能力 | Jws 当前对应实现 | 本轮拆出的补充任务 |
| --- | --- | --- | --- |
| [Khoj](https://github.com/khoj-ai/khoj) | 文件目录同步、语义检索、资料问答、自定义角色、定时研究；自托管自动化邮件需要额外配置 | 已有分域知识大脑、切片、Ollama 向量入口与图谱召回；知识页当前展示召回文本，资料导入主要依赖回溯 | K01–K03、C01、A01–A03：检索质量、完整资料与引用、持续入脑、研究简报 |
| [Blinko](https://github.com/blinkospace/blinko) | 安卓系统分享、快速笔记、RAG、模型与向量配置、持久定时 AI 作业；笔记存数据库 | 已有手机采集、收集箱、桌面热键；缺少统一文件导入任务与可见的索引状态 | C01、C03、C04、K01、B01：统一采集、文件解析、快捷收集、索引健康和记忆修订 |
| [OpenClaw](https://github.com/openclaw/openclaw) | Markdown 记忆、真实子 Agent、持久调度、安卓通知转发；短信能力区分安装构建 | 已有研发子会话、独立验收、返工、流量预算、安卓新短信采集、加密手机提醒与回执 | O01–O03、A01–A03、M01–M03：领域执行、产物交接、预算归集、设备能力与手机操作 |
| [Screenpipe](https://github.com/screenpipe/screenpipe) | 电脑屏幕与音频历史、检索、MCP、按计划运行的 AI 工作流；当前版本为商业许可证 | 已有直播窗口局部截图和本机 Umi-OCR，尚未成为通用电脑工作历史 | L01：从用户选择的工作窗口开始建立活动记忆，并复用 Jws 原有资料与调度链路 |
| [Karakeep](https://github.com/karakeep-app/karakeep) | 链接正文与网页归档、RSS、图片/PDF、OCR、标签摘要与语义搜索、手机离线阅读 | 已保存原始文本/截图并可分类；当前 Processor 处理链接时没有网页正文抓取管线 | C01–C03：链接与订阅采集、解析/OCR、可重试后台作业 |
| [Memos](https://github.com/usememos/memos) | Markdown 笔记、标签、清单、条件检索、导出、内置 MCP 笔记工具；通知中心主要是协作活动 | 已有原文 Markdown 归档、知识条目、事项与过程记录；编辑记忆、版本修订和统一恢复能力需补齐 | B01–B03：记忆管理、导出恢复和对外知识工具 |

参考依据：
- Khoj：[搜索](https://docs.khoj.dev/features/search/)、[自动化](https://docs.khoj.dev/features/automations/)、[桌面同步](https://docs.khoj.dev/clients/desktop/)。
- Blinko：[安卓分享](https://docs.blinko.space/en/android/share)、[模型配置](https://docs.blinko.space/en/how-to-use/ai/ai-setting)、[定时 AI 任务实现](https://github.com/blinkospace/blinko/blob/main/server/jobs/aiScheduledTaskJob.ts)。
- OpenClaw：[记忆](https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory.md)、[子 Agent](https://github.com/openclaw/openclaw/blob/main/docs/tools/subagents.md)、[调度](https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs.md)、[安卓能力](https://docs.openclaw.ai/platforms/android)。短信查询需要核对 [thirdParty 实现](https://github.com/openclaw/openclaw/blob/main/apps/android/app/src/thirdParty/java/ai/openclaw/app/node/SmsManager.kt)；[Play 实现](https://github.com/openclaw/openclaw/blob/main/apps/android/app/src/play/java/ai/openclaw/app/node/SmsManager.kt)返回不可用，不能合并描述。
- Screenpipe：[架构](https://docs.screenpipe.com/architecture)、[定时任务](https://docs.screenpipe.com/scheduled-tasks)、[当前许可证](https://github.com/screenpipe/screenpipe/blob/main/LICENSE.md)。本文只借鉴能力和流程；若后续引入具体代码，先固定版本并核对该版本许可。
- Karakeep：[功能](https://docs.karakeep.com/)、[模型配置](https://docs.karakeep.com/configuration/different-ai-providers/)、[OCR 配置](https://docs.karakeep.com/configuration/environment-variables/#ocr-configs)。
- Memos：[使用功能](https://usememos.com/docs/usage)、[MCP](https://usememos.com/docs/integrations/mcp)、[导出导入](https://usememos.com/docs/usage/export-import)、[通知中心](https://usememos.com/docs/usage/inbox)。

## 3. Jws 当前实现基线

| 能力 | 当前状态与已读证据 | 需要补的部分 |
| --- | --- | --- |
| 手机通知、新短信采集 | 安卓已有监听与新短信广播、持久队列；见 [通知采集](../android/app/src/main/java/com/jws/collector/NotificationCollectorService.java)、[短信采集](../android/app/src/main/java/com/jws/collector/SmsReceiver.java) | 应用级过滤、采集策略管理和目标手机长期验收；不新增历史短信读取 |
| 手机提醒与回执 | 已有加密配对、重连、离线待发、系统发布/打开回执；见 [电脑服务](../hub/src/mobile/service.ts)、[手机回执账本](../android/app/src/main/java/com/jws/collector/core/NoticeLedger.java) | 复用现有通道承接进度、深链和待处理操作；系统常驻与公网送达待实机验收 |
| 鸿蒙 | 已有独立工程及采集方案；[平台说明](mobile-platforms.md)、[自动收集说明](automatic-collection.md)明确自动通知/短信未实现 | SDK、签名、真机能力单独验收；网页入口不能替代原生采集验收 |
| 原文与收集箱 | [Store](../hub/src/store.ts)保存原始资料与 Markdown，按来源标识接收；[Processor](../hub/src/processor.ts)做分类和图片描述 | 链接正文、文件解析、统一入脑作业和后台质量状态 |
| 分域记忆 | [知识大脑](../hub/src/brain/service.ts)已有 global/domain/project 隔离、切片、召回、图谱与升格；本地存储和 MySQL 适配器都存在 | 当前实际后端与降级状态要可见；不能仅凭适配器文件认定 MySQL 部署已验收 |
| 向量检索 | [rag.ts](../hub/src/brain/rag.ts)可调用 Ollama；未配置或失败时返回 local-hash-128 | 哈希分词向量不等于模型语义向量；需显式降级、空间兼容校验与重建 |
| 检索覆盖 | recall 每个作用域最多读取 500 条候选，向量比较只检查维度长度；[service.ts](../hub/src/brain/service.ts) | 历史数据覆盖、同维不同模型隔离、固定质量样例及性能基线 |
| 历史入脑 | [backfill.ts](../hub/src/brain/backfill.ts)已有文件哈希游标与幂等回溯 | 多类来源仅取前 1200/1500/2400 字；需保留全文与定位，统一敏感来源过滤 |
| 知识页 | [KnowledgeGraphView](../workbench/frontend/src/components/KnowledgeGraphView.tsx)已有分域浏览、召回、手动增加与升格 | handleRecall 当前固定 projectId=Jws、domainId=code；应使用当前所选范围，并展示原文证据 |
| 事项跟进 | [context.ts](../hub/src/assistant/context.ts)已有材料关联与草稿；[事项说明](assistant-workflow.md)列出提醒、延期和完成链路 | 关联仍基于词语与人名/项目匹配，草稿为规则模板；增加可选知识召回与模型草稿 |
| 研发总控 | [studio.ts](../workbench/server/studio.ts)已有规划、开发、独立验收、返工、停滞与恢复；相关测试用例存在 | 保留既有职责，增强子任务预算归集、产物交接和手机状态 |
| 领域包 | [domains/index.ts](../workbench/server/domains/index.ts)实际为角色说明、关键词路由和验收清单 | 目标文档中的 plan/execute/verify/distill 完整契约尚需落实为可调用适配器 |
| 跨领域执行 | [orchestrator.ts](../workbench/server/orchestrator.ts)已有顺序推进、持久记录和子会话；上游传递以截断摘要为主 | 结构化产物、明确依赖、继续/取消与重启恢复；需逐条对照实际状态机实现 |
| 项目管理 Agent | [项目管理说明](project-management-agent.md)与 [实现](../workbench/server/project-manager.ts)已有项目隔离、角色规划、依赖、续接和转研发草稿 | 当前不做实时网页检索，不直接修改目标项目；补资料来源与产物交接 |
| 桌面采集 | [main.cjs](../desktop/main.cjs)已有 Alt+Space；[直播采集](../desktop/live-capture.cjs)与 [直播说明](live-interaction.md)已有指定窗口截图和 Umi-OCR | 将局部能力扩展为用户可选择的工作记录，补音频转录作为独立后续任务 |
| 通用定时自动化 | 已有事项提醒、行情扫描、币圈任务和运行时重试；[runtime/scheduler.ts](../hub/src/runtime/scheduler.ts)负责依赖任务推进 | 尚未定位到统一的用户自定义定时/订阅事件任务产品入口 |
| 工具抽取 | 目标文档与 README 引用了 toolbox，但本轮检出的根目录没有该目录 | 先补实际工具清单和独立性校验；文档解析以现存 [documents.ts](../workbench/server/documents.ts)为起点 |

## 4. 任务拆解

优先级含义：P0 为下一轮首先处理的正确性和数据链路；P1 为直接扩展日常使用场景；P2 为在前置能力可用后增加的接入方式。表中的依赖是工程依赖，不代表未经用户确认就启动所有任务。

### 4.1 知识检索与证据

| ID | 优先级 | 补充任务 | 依赖 | 改动位置 | 验收条件 |
| --- | --- | --- | --- | --- | --- |
| K01 | P0 | 向量模型身份、降级状态和索引重建 | 无 | hub/src/brain/rag.ts、types.ts、service.ts；知识页与配置 | 查询与文档按 provider/model/维度/索引版本匹配；同维不同模型不能混算；模型离线明确进入关键词/可用降级路径；坏向量拒绝写入；重建可续接，切换前保留旧索引 |
| K02 | P0 | 全文、来源定位与召回覆盖 | C01 | hub/src/brain/backfill.ts、types.ts、local-store.ts、mysql-store.ts、service.ts | 文末超过第 2400 字的独有内容可召回；超过 500 条的旧资料仍可命中；切片能定位原文件行、PDF 页或图片区域；重复导入不生成副本；人工条目不被回溯覆盖 |
| K03 | P0 | 按所选范围检索及带引用问答 | K01、K02 | KnowledgeGraphView.tsx、hub/src/brain/、Hub API；拟增知识问答服务 | 搜索使用所选项目/领域；回答列出实际检索证据并能打开原文；无证据明确报告；跨项目仅在用户选定时发生；模型故障仍可查看资料命中 |
| K04 | P1 | 索引健康与质量基线 | K01、K02、K03 | 知识页、Hub 状态接口；拟增脱敏检索评估样例 | 展示已入库/已索引/待处理/失败/降级数量；固定中文同义表达、日期/路径精确命中、旧资料、跨项目隔离和无答案场景可重复核对；延迟与规模先实测再定指标 |

K01 的验收不能只检查数组长度或“存在 embedding 字段”。local-hash-128 可以作为明确标记的词语相关性备选，不能沿用“语义检索已启用”的展示。

K02 应先实现有界分页或存储侧候选查询，再根据真实规模选择全文索引或近邻索引。MySQL 的表结构存在不表示当前召回已经实际使用 FULLTEXT。

### 4.2 统一资料采集与整理

| ID | 优先级 | 补充任务 | 依赖 | 改动位置 | 验收条件 |
| --- | --- | --- | --- | --- | --- |
| C01 | P0 | 统一入脑作业与来源策略 | 无 | hub/src/processor.ts、server.ts、brain/backfill.ts；拟增 ingest 模块 | 手机、手动、文件、网页与回溯使用同一来源描述；原件落盘后异步处理；按来源标识和内容版本幂等；失败可重试；重启续接；验证码等敏感来源按原策略排除自动入脑，旧数据仅产出核对报告 |
| C02 | P1 | 链接正文、网页快照与 RSS | C01 | 拟增 hub/src/ingest/web.ts、feeds.ts；收集箱配置 | 保存网址、抓取时间、正文与快照关联；失败保留原链接；RSS 持久游标且重复项合并；只处理用户配置的订阅；抓取有体积/时间限制与重定向目标校验；站点要求登录时显示缺口 |
| C03 | P1 | 文件解析、中文 OCR 和索引 | C01、K02 | workbench/server/documents.ts、hub/src/processor.ts；复用现有 Umi-OCR 接口 | MD/TXT/DOCX/PDF 分类验证；扫描 PDF/图片进入 OCR；正文按页/段保存；中文结果有真实样例；损坏、加密和超限文件报告原因；解析原件保留；大文件不阻塞手机接收 |
| C04 | P1 | 快捷收集与指定目录增量同步 | C01、C03 | desktop/main.cjs、android 分享入口、工作台；拟增目录同步器 | 复用 Alt+Space 与现有分享入口；用户选定目录后按内容变化增量处理；新增/改名/删除有明确状态；删除源文件先标失效而不抹掉归档；快速笔记能补项目、标签与来源 |

C03 将需求附件解析能力整理成可复用组件；现存 500 KB 上传限制和 100 页 PDF 限制不能直接当作通用资料库的容量方案。文件处理过程与研发会话附件仍保留各自可见的范围。

### 4.3 通用自动化与每日回顾

| ID | 优先级 | 补充任务 | 依赖 | 改动位置 | 验收条件 |
| --- | --- | --- | --- | --- | --- |
| A01 | P1 | 持久自动化任务与触发记录 | 无 | 拟增 hub/src/automation/；复用 lifecycle 与原子存储 | 支持一次性、重复时间计划及明确时区；任务和每次触发分别持久化；重启/休眠后的补跑规则明确；同次触发有唯一标识；运行中修改计划可追溯；取消会传播到执行层 |
| A02 | P1 | 事件触发、限额与交付适配 | A01、C01 | automation、workbench/server/traffic.ts、hub/src/mobile/service.ts、assistant/reminders.ts | 可订阅资料完成、事项变化、研发完成等已有事件；同事件不重复启动；调度共享模型预算；结果复用原通知额度和回执；静默期按既有提醒规则处理，资料处理继续进行 |
| A03 | P1 | 每日回顾与专题研究简报 | A01、A02、K03 | 复用事项、项目、研究领域与 Markdown 输出 | 一份简报含今日资料、未完成承诺、等待项、项目进展和证据；仅写自动维护区或独立文件；无新增数据/来源失败有明确状态；发送重试沿用同一交付标识；完成事项不再次催办 |

A01 是用户自定义的触发调度。现有 runtime Scheduler 仍处理一次交办内部的依赖与重试；两个模块通过任务调用契约连接，不互相复制状态。币圈既有快讯扫描与提醒规则继续由其领域服务拥有。

### 4.4 Agent 执行与事项推进

| ID | 优先级 | 补充任务 | 依赖 | 改动位置 | 验收条件 |
| --- | --- | --- | --- | --- | --- |
| O01 | P1 | 领域包的实际执行与验收适配 | C03、K03 | workbench/server/domains/index.ts、orchestrator.ts、studio.ts；复用 assistant/crypto | 将角色说明升级为可调用的 plan/execute/verify/distill；docs 调用解析与产物校验，ops 调用真实事项服务，research 保留证据要求；成功判定来自各领域验收结果；模型文字不能冒充已执行动作 |
| O02 | P1 | 依赖任务与结构化产物交接 | O01 | workbench/server/orchestrator.ts、project-manager.ts、types.ts、studio.ts | 上下游传递产物 ID、路径、版本、来源和验收记录；完整产物不靠 320 字摘要替代；支持继续/取消、子任务失败、服务重启；已完成上游不重复执行；无依赖任务的并发必须有上限 |
| O03 | P1 | 子任务预算归集与进度回传 | O02、A02 | traffic.ts、studio.ts、runners.ts、手机提醒适配 | 父任务能看到子任务耗时、调用数与用量；子任务实际用量计入总预算；取消和超预算传播到在途调用；通知只在完成、失败、需要操作等有意义状态发生 |
| O04 | P1 | 事项的知识关联与可编辑模型草稿 | K03、O01 | hub/src/assistant/context.ts、service.ts、types.ts；事项页 | 原词语匹配作为可用基础；增加带来源的知识召回与可选模型草稿；模型失败仍保留规则草稿；人工修改不被新资料覆盖；答应、拟定和已发送分别记录；完成/改期后提醒状态一致 |

现有研发流程、项目管理产物协作和规则型 runtime 是三条不同的执行路径。O01/O02 先定义共用的任务、产物、取消和状态契约，再逐条接入；原有已通过的职责边界继续有效。

### 4.5 手机端与电脑活动记忆

| ID | 优先级 | 补充任务 | 依赖 | 改动位置 | 验收条件 |
| --- | --- | --- | --- | --- | --- |
| M01 | P1 | 设备能力与采集过滤 | 无 | android CollectorSettings、NotificationCollectorService、MainActivity；平台状态 API | 按应用允许/忽略、内容过滤和暂停采集；采集开关与提醒静默分别设置；界面区分已授权、服务连接、成功采集和成功上报；保留新短信与文件队列语义；不得用状态常量冒充鸿蒙能力 |
| M02 | P1 | 手机查看任务状态与结果深链 | O03 | hub/src/mobile/、Android PhoneNoticeActivity 与工作台路由 | 提醒能打开指定事项/任务及其最新状态；过期或被撤销设备不可读取；结果只返回该设备获准的内容；保留 displayed/opened 回执含义，打开不等于任务完成 |
| M03 | P2 | 手机响应待处理请求 | M02、O02 | 待处理动作服务、手机加密通道与客户端 | 请求包含操作对象、结果范围、有效期和单次标识；仅响应当前任务实际需要的确认；重复点击、重连、过期、取消和其他端已处理均幂等；设备端不得直接执行目标电脑命令 |
| L01 | P2 | 指定电脑窗口的工作活动记忆 | C01、C03、A01 | desktop/live-capture.cjs、现有 Umi-OCR 桥接；拟增活动归档与浏览视图 | 用户选择窗口和采集范围；可暂停并看清运行状态；只保存选择范围且做变化去重；记录应用/时间/来源定位；历史可搜索并形成日回顾；与直播临时队列分开；音频另列能力并单独授权验收 |

手机送达与电脑活动记忆的真机验收，应记录目标设备/系统版本、局域网/公网、锁屏、后台、断网恢复、服务重启与原始回执。未完成这些验收时继续显示待验收，不把单元测试结果替代实际送达。

鸿蒙后续任务先完成 SDK 编译、签名和真机支持核实，再选择可交付入口；不承诺系统未提供的通知/短信权限，也不把 Android 实现复制过去标为已完成。

### 4.6 记忆维护、恢复与外部接入

| ID | 优先级 | 补充任务 | 依赖 | 改动位置 | 验收条件 |
| --- | --- | --- | --- | --- | --- |
| B01 | P1 | 记忆修订、归档、冲突与来源失效 | K01、K02 | brain/service.ts、存储后端、知识页、tuner.ts | 编辑保留修订记录和来源；修订触发重索引；同一事实不同版本显示冲突和时效；归档后不再自动召回；自动升格和人工修订可撤回；原始资料与人工修订分别保留 |
| B02 | P1 | 全量导出与可验证恢复 | C01、B01、A01 | Store、brain、assistant、runtime、studio、mobile 各自存储；拟增恢复工具 | 导出包括原文、附件、知识状态、任务、调度、产物与清单校验值；在独立目录恢复并核对引用；恢复不自动重发旧提醒、重做外部动作或覆盖原目录；任务停在明确的恢复状态 |
| B03 | P2 | 面向外部 AI 的知识工具 | K03、B01 | 拟增薄 MCP/工具适配层，复用现有 Hub API | 先提供按范围 search/get；write 为独立能力且带来源与幂等标识；不得绕过项目隔离或索引策略；修改后由同一知识服务持久化；工具缺失有明确错误，不依赖当前不存在的 toolbox 目录 |

## 5. 建议执行顺序与交付批次

| 批次 | 任务 | 本批实际交付 |
| --- | --- | --- |
| 1：知识链路正确性 | K01、C01、K02、K03 | 选对范围、全文可找、向量不混算、证据可点开、敏感来源策略一致 |
| 2：资料日常收集 | C02、C03、C04、K04 | 保存链接/文件并持续整理；过程、失败与索引状态可见 |
| 3：自动回顾与推进 | A01、A02、A03、O01、O02、O03、O04 | 定时/事件工作、领域实际执行、完整产物交接、事项准备和结果交付 |
| 4：手机与数据维护 | M01、M02、B01、B02 | 设备状态可信、任务深链、记忆可改、独立目录可恢复 |
| 5：扩大接入范围 | M03、L01、B03 | 手机处理待决请求、电脑窗口工作记忆、外部 AI 知识接口 |

批次用于安排用户可见的交付，工程开始前仍以各任务的具体依赖为准。例如 C03 可以先整理解析组件，完成全文入脑依赖后再交付整个任务。

第一批可直接分成四张工单：

1. **K01：向量空间与降级可见性**。交付模型身份、兼容校验、健康状态和可恢复重建；验证同维不同模型、服务离线、非法向量和重建中断。
2. **C01：统一入脑作业**。交付持久作业、来源策略、幂等和重启恢复；验证重复来源、敏感来源、模型不可用、写盘失败及手机接收不被阻塞。
3. **K02：全文与定位**。交付全文切片、来源定位与超过 500 条的历史覆盖；验证长文尾部、旧资料、变更/删除和人工修订保留。
4. **K03：范围正确的引用问答**。交付所选范围请求、证据列表与原文入口，随后增加基于证据的回答；验证项目隔离、无答案、来源失效和模型错误。

## 6. 验证与完成判定

- 按模块运行相应检查：知识/采集/调度使用 hub/test；编排与文档处理使用 workbench/test；桌面桥接使用 desktop/test；改动前端再运行前端类型检查和构建。
- 手机队列、回执和过滤除已有 Java 核心检查外，还需 Android 构建和目标真机记录。
- 存储改动需验证旧数据迁移、重启、损坏文件保留以及独立目录恢复；不在正式资料目录做破坏性试验。
- 检索质量样例使用合成或经用户选定的资料；真假模型调用与实际来源分别记录。
- 每项任务的完成记录应包含改动位置、验证命令/样例、结果、剩余平台限制和版本；“已生成方案”“后台返回成功”不作为产品能力交付完成。
- 本轮只完成代码对照与实施清单，未执行上述待实施任务，也未把现有用例标为本轮通过。
