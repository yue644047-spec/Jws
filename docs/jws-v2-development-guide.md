# Jws v2 完整架构与开发文档

> **文档定位（目标态蓝本）**：本篇保留为 v2 目标态设计蓝本（其中 MySQL 向量主库、GraphRAG 多跳、Domain Packs 完整体系、Tuner Eval Gate、语音唤醒等条目仍属目标或部分实现）。**当前运行态架构与真实能力清单请以 [系统总体架构 v4](system-design-v4.md) 与 [系统总体架构 v3](system-design-v3.md) 为准。**

> 开源组件与代码改动位置见[选型与改造映射](open-source-integration-and-change-map.md)，包含日常事项、项目管理及其余六个方向的实施落点。

> 2026-12-03 工程交付增量：[工作项与交付验收](project-management-agent.md#工作项与交付验收)已接通需求版本、依赖、实际 Studio 研发、交付副本与逐条人工验收。工程进度来自有效验收；研发模型 PASS 后仍需用户确认。通用领域执行器及其余目标能力继续按实施清单推进。

> 2026-12-03 批量计划增量：[拆解计划预览与导入](project-management-agent.md#拆解计划批量导入)已接通可调整的任务清单、依赖映射、整批原子保存及导入回执。导入不会开始研发，重复导入不会重置现有工作项。

> 2026-12-03 独立阶段增量：[里程碑计划与阶段验收](project-management-agent.md#独立里程碑计划与阶段验收)已支持目标、成员、日期、上游阶段、范围版本和逐条人工验收。验收绑定成员交付与上游阶段的版本；变化后需重新核对。甘特图、资源排期与自动计时仍待补充。

> 2026-12-04 投入台账增量：[项目投入与计时](project-management-agent.md#项目投入与计时)已支持显式开始/暂停/续接、检查点恢复、人工补记及核对、全局重叠检查和上海分日。计时不检测活动、不推算人类工作状态；旧累计填报与新明细分开。甘特图、资源排期和活动自动识别仍待补充。

> 2026-12-03 范围扩展：[个人智能系统八个方向的详细功能方案](personal-ai-system-function-map.md)细化日常琐事、工程项目、研究判断、学习积累、内容生产、工作业务、长期目标与跨端操作，共 48 项目标能力。日常琐事与工程项目优先，全部方向均纳入范围；功能图描述需求，具体实现状态仍按代码对照与验收记录核实。

> 2026-12-02 补充：[功能对照与补充实施清单](open-source-feature-gap-plan.md)已按当前代码核对 Khoj、Blinko、OpenClaw、Screenpipe、Karakeep、Memos，列出已实现能力、局部实现、缺口、任务依赖与验收条件。本篇为目标架构，涉及“新增”和“已保留”的状态请结合该清单核对，不能据此认定已部署或已完成真机验收。

本文档定义 Jws 下一阶段（v2）的完整系统架构、核心模块设计、数据模型、接口契约与分阶段开发验收标准。目标是在**完整保留原 Jws 多端采集、个人工作台、事项提醒与行情研究等既有功能**的基础上，将其升级为一套具备**自动推进、流量监控、分域知识大脑、在线自我微调与多端指令唤醒**的个人智能操作系统。

---

## 1. 设计目标与核心原则

### 1.1 五大核心目标
1. **Harness 自动推进与全局流量监控**：任务从规划、执行、校验到独立验收自动闭环推进直到完成（`PASS`）；全程计量并管控 Token、速率（RPM/TPM）、耗时与预算，防死循环、防限流打爆、防失控消耗。
2. **生产过程在线自我微调**：根据积累的领域知识与用户显式/隐式偏好持续微调上下文、模板、策略与权重，并通过效果回归门禁（Eval Gate）择优保留、退化回滚。
3. **可细分、可插拔的功能层（Domain Packs）**：不把任何单一业务（如币圈）写死在核心层；所有需求（代码、文档、事务、情报研究、数据自动化及未来新需求）统一按领域包标准接入，自动继承推进、流控、记忆与微调能力。
4. **分域且有共同记忆的知识大脑**：把已有历史数据全量回溯入脑；按「共同记忆（`global`） / 功能领域（`domain`） / 项目专属（`project`）」三层隔离存储，同时支持把单次项目开发中的通用教训自动升格（Promote）为跨项目共同记忆。
5. **保留原 Jws 能力与多端共存**：完整保留 Windows 桌面端、Web 工作台、Android、HarmonyOS 四端体系，新增语音与动作/热键等指令式唤醒入口，持续收集底层信息、处理个人事项并沉淀记忆。

### 1.2 工程底线
- **原始事实只读溯源**：历史归档（`hub/data/raw/`、`items/`、`crypto/`、`studio/`、`data/kernel-home/`）只读不覆盖，知识大脑中每条记录必须保留原始来源路径与时间戳。
- **不中断现有运行**：新模块采用增量接入，现有 `Start-Hub.ps1`、`Start-Workbench.ps1`、手机配对与采集协议保持向后兼容。
- **高风险动作人工门禁**：涉及 Git 推送、对外发送消息/邮件、删除用户文件、超预算继续执行等动作，默认挂起并推送桌面与手机确认。

### 1.3 已确认的部署约束

2026-12-03 用户确认：常开的 Windows 电脑承担个人服务端职责，手机可以接收信息，不扩展云端运行环境。后续借鉴 dot 的持续交办、记忆与任务协作方式，均在此部署边界内实施。

- **电脑是运行与存储中心**：总控、任务调度、工具执行、状态恢复、知识记忆与成果文件均保存在并运行于这台电脑；不新增云服务器、云端 Agent 或云端任务执行环境。模型提供方沿用现有配置，本条不要求更换现有模型调用方式。
- **手机是采集与接收端**：继续保留已有原生采集入口，接收任务进展、重要变化、事项提醒、成果摘要及对应详情入口。手机端查看、补充和响应当前任务继续按既有功能范围逐项建设。
- **跨网络连接电脑**：同一局域网内直接连接电脑，外网访问复用用户配置的 HTTPS 入口及既有配对、加密和鉴权协议。公网入口只承载连接与转发，不承担任务执行或记忆存储；电脑工作台继续只监听本机。
- **断线与恢复有明确状态**：手机离线时，电脑继续已授权任务并保存待发送记录；重连后补发并核对回执。电脑停止或离线时，本机任务等待恢复，从已保存状态继续；未知结果先核验，不盲目重复执行。界面分别展示电脑可达、通道连接、系统通知发布与用户打开状态。
- **按目标能力验收**：已有安卓提醒链路仅覆盖其文档明确的币圈与事项场景。通用任务进展、成果接收、跨网络连接、锁屏送达及鸿蒙接收均按各自实现和真机结果记录，不能因确定本部署方案就标为已完成。

---

## 2. 总体架构与目录规划

### 2.1 分层架构图

```mermaid
flowchart TB
  subgraph L1["1. 多端入口与指令唤醒层 (多端共存)"]
    Desk["Windows 桌面端 (desktop/)<br/>全局热键 / 悬浮球 / 语音 / 托盘"]
    Web["Web 个人工作台 (workbench/frontend/)<br/>项目总控 / 流量看板 / 知识大脑 / 偏好管理"]
    Android["Android 端 (android/)<br/>语音指令 / 手势 / 通知短信剪贴板屏幕采集 / 加密提醒回执"]
    Harmony["HarmonyOS 端 (mobile/)<br/>屏幕采集 / 快捷指令与分享入口"]
  end

  subgraph L2["2. 统一指令总线与跨领域总控 (Meta-Orchestrator)"]
    Ingress["统一入口网关 (hub/src/server.ts)<br/>POST /api/command + 原有 POST /api/items"]
    Router["意图路由与跨领域编排器 (workbench/server/orchestrator.ts)<br/>复合指令拆解为子任务 DAG，按域派发"]
  end

  subgraph L3["3. 可细分、可插拔功能层 (Domain Packs)"]
    D_Code["domain-code<br/>多仓研发/测试/独立验收/Git"]
    D_Doc["domain-docs<br/>Word/Excel/PDF/方案/标书/审校"]
    D_Ops["domain-ops<br/>个人事项/待办/冲突检查/草稿/提醒"]
    D_Res["domain-research<br/>币圈(放宽周期)/宏观/行业/科研复盘"]
    D_Data["domain-data<br/>表格清洗/账目统计/工单/定时巡检"]
    D_Custom["domain-custom/*<br/>未来新领域热插拔槽位"]
  end

  subgraph L4["4. Harness 自动推进与流量监控引擎"]
    AutoLoop["自动推进引擎 (workbench/server/studio.ts)<br/>规划 -> 执行 -> 领域验收 -> 自动返工直到 PASS"]
    Traffic["流量与预算监控 (workbench/server/traffic.ts)<br/>Token/RPM/耗时/429退避/停滞与预算熔断"]
  end

  subgraph L5["5. 分域知识大脑与在线自我微调底座"]
    Brain["分域知识大脑 (hub/src/brain/)<br/>MySQL 关系与图谱存储 + RAG 向量检索 + GraphRAG 多跳召回"]
    Tuner["在线微调引擎 (workbench/server/tuner.ts)<br/>反馈采集 -> 知识/偏好蒸馏 -> 升格 -> Eval Gate 回归"]
  end

  L1 --> Ingress --> Router
  Router --> L3
  L3 <--> L4
  Ingress --> Brain
  L3 <--> Brain
  L4 --> Tuner
  L3 --> Tuner
  Tuner --> Brain
```

### 2.2 仓库目录与改造映射

| 目录 / 文件 | 状态 | 职责说明 |
| :--- | :--- | :--- |
| `hub/src/brain/` | **新增** | 分域知识大脑：MySQL 持久化、文档切片与 RAG 向量检索、知识图谱（GraphRAG）、历史回溯、教训升格与 Markdown 镜像 |
| `hub/src/runtime/memory.ts` | **升级** | 兼容旧 `MemoryStore` API，底层委派给 `hub/src/brain/`，支持 `global/domain/project` 作用域 |
| `hub/src/crypto/` | **升级** | 放宽预测与复盘周期（3/7/30 天）、拉宽新闻事件窗口、节流扫描、多周期复盘接入知识大脑 |
| `hub/src/command/` | **新增** | 统一指令网关：处理语音/热键/手势唤醒输入，做意图分类并路由至事项引擎或工作台总控 |
| `hub/src/assistant/` | **保留并增强** | 个人事项提取、草稿与提醒；接入知识大脑与偏好微调，将用户修改草稿行为上报微调器 |
| `hub/src/mobile/` & `android/` & `mobile/` | **保留并增强** | 保留原通知/短信/剪贴板/屏幕采集与加密提醒通道；Android 新增语音/快捷指令上报端点 |
| `workbench/server/traffic.ts` | **新增** | 全局流量、Token、RPM/TPM、预算熔断、令牌桶限流与通道容灾监控器 |
| `workbench/server/tuner.ts` | **新增** | 生产过程在线自我微调器：反馈采集、规则与偏好蒸馏、项目教训升格、Eval Gate 指标回归与回滚 |
| `workbench/server/domains/` | **新增** | `DomainPack` 契约与五大标准领域包实现（`code`、`docs`、`ops`、`research`、`data`） |
| `workbench/server/orchestrator.ts` | **新增** | 跨领域复合任务编排器（DAG 拆解、依赖推进、汇总交付） |
| `workbench/server/studio.ts` | **升级** | 接入自动返工闭环（`autoAdvance`）、停滞检测、`DomainPack` 验收调用、流量与微调钩子 |
| `workbench/server/runners.ts` | **升级** | 所有 DeepSeek / Codex / Antigravity / Ollama 调用统一经过 `TrafficGuard` 计量与限流 |
| `workbench/frontend/src/` | **升级** | 新增「流量与预算看板」「知识大脑（按共同/领域/项目分域浏览与编辑）」「自动推进配置」视图 |
| `desktop/` | **保留并增强** | 新增全局快捷键（默认 `Alt+Space`）、悬浮指令框、按住说话语音输入 |
| `toolbox/` | **保留并复用** | Word/Excel 解析、文本压缩、工单流转等零依赖工具，由 `domain-docs` 与 `domain-data` 直接调用 |

---

## 3. 模块一：分域与共同记忆知识大脑（`hub/src/brain/`）

### 3.1 三层作用域模型

| 层级 | `scopeType` | `scopeId` 示例 | 存储内容 | 可见性与覆盖规则 |
| :--- | :--- | :--- | :--- | :--- |
| **共同记忆** | `global` | `global` | 跨项目开发教训、全局用户偏好、个人底色与联系人 | 全系统可读；作为默认常识向下注入 |
| **功能领域域** | `domain` | `code`、`docs`、`ops`、`research.crypto`、`data` | 同类任务的通用规范、模板、审校清单、复盘方法论 | 同领域共享，跨领域隔离 |
| **项目专属域** | `project` | `Jws`、`deepseek-harness`、`AI标书` | 单项目架构、接口、本地路径、历史需求与返工记录 | 严格按项目隔离，不跨项目串台；除非用户显式引用 |

**冲突覆盖优先级**：召回时按 **`project > domain > global`** 就近覆盖。例如某老项目有特殊写法要求，项目域规则优先于全局规则。

### 3.2 核心架构：MySQL + RAG + 知识图谱（GraphRAG）

知识大脑采用 **MySQL 8+（结构化存储 + 事务 + 图谱三元组） + RAG 向量索引（语义切片检索） + GraphRAG 多跳扩展** 的混合架构，并继续同步导出人类可读的 Markdown 镜像至 `hub/data/brain/mirror/{global,domains,projects}/`。

```mermaid
flowchart LR
  Raw["7 大数据源 + 实时产生物"] --> Chunk["文档切片 (Chunking)<br/>保留 sourcePath 与行/段落定位"]
  Raw --> KGExtract["实体与关系抽取<br/>(Entity / Relation / Event)"]
  Chunk --> Embed["Embedding 向量化<br/>(本地 Ollama / 兼容 OpenAI API)"]
  Chunk --> MySQL["MySQL 8+ 主库<br/>brain_entries / brain_chunks<br/>kg_entities / kg_relations<br/>traffic_ledger / tuner_policies"]
  KGExtract --> MySQL
  Embed --> Vec["RAG 向量索引层<br/>(MySQL 9 VECTOR 或本地 HNSW/Qdrant)"]

  Query["任务/提问 Query"] --> Hybrid["三路混合召回 (GraphRAG)"]
  MySQL -->|"路1: MySQL FULLTEXT + 结构化过滤"| Hybrid
  Vec -->|"路2: 分域向量语义检索 (RAG)"| Hybrid
  MySQL -->|"路3: 种子实体 1~2 跳图谱扩展"| Hybrid
  Hybrid --> Rerank["RRF 融合重排 + 置信度/时间衰减<br/>按 project > domain > global 拼装上下文"]
```

#### MySQL 核心表结构设计

统一数据库名默认 `jws_brain`（字符集 `utf8mb4_0900_ai_ci`，通过 `mysql2/promise` 连接池访问）：

1. **`brain_entries`（知识、记忆、教训与偏好主表）**
   - 字段：`id (CHAR(36) PK)`、`scope_type (ENUM('global','domain','project'))`、`scope_id (VARCHAR(128))`、`kind (ENUM('fact','lesson','preference','knowledge','episode','entity'))`、`title (VARCHAR(255))`、`content (LONGTEXT)`、`tags_json (JSON)`、`confidence (DECIMAL(4,3))`、`hit_count (INT)`、`origin_scope (VARCHAR(128))`、`source_refs_json (JSON)`、`status (ENUM('active','superseded','archived'))`、`created_at`、`updated_at`、`last_used_at`。
   - 索引：`idx_scope_kind (scope_type, scope_id, kind, status, updated_at)` + `FULLTEXT INDEX ft_title_content (title, content) WITH PARSER ngram`（原生支持中文全文检索）。

2. **`brain_chunks`（RAG 文本切片表）**
   - 字段：`id (CHAR(36) PK)`、`entry_id (CHAR(36) FK)`、`scope_type`、`scope_id`、`chunk_index (INT)`、`chunk_text (TEXT)`、`token_count (INT)`、`content_hash (CHAR(64))`、`embedding_model (VARCHAR(64))`、`embedding_dim (INT)`、`embedding_blob (LONGBLOB / VECTOR)`、`created_at`。
   - 索引：`idx_chunk_scope (scope_type, scope_id)`、`uk_entry_chunk (entry_id, chunk_index)`、`FULLTEXT INDEX ft_chunk (chunk_text) WITH PARSER ngram`。
   - 说明：在 MySQL 9.x 环境可直接使用原生 `VECTOR` 列；在 MySQL 8.0 环境由 `brain_chunks` 持久化向量并在服务启动时加载至轻量本地向量索引（HNSW 内存/磁盘索引或可插拔 Qdrant），兼顾低延迟与跨版本兼容。

3. **`kg_entities`（知识图谱节点表）**
   - 字段：`id (CHAR(36) PK)`、`scope_type`、`scope_id`、`entity_type (ENUM('project','module','person','document','asset','event','concept','error_pattern'))`、`name (VARCHAR(191))`、`aliases_json (JSON)`、`summary (TEXT)`、`properties_json (JSON)`、`weight (FLOAT)`、`created_at`、`updated_at`。
   - 索引：`uk_scope_entity (scope_type, scope_id, entity_type, name)`。

4. **`kg_relations`（知识图谱有向边表）**
   - 字段：`id (CHAR(36) PK)`、`scope_type`、`scope_id`、`from_entity_id (CHAR(36))`、`to_entity_id (CHAR(36))`、`relation_type (VARCHAR(64))`（如 `depends_on`、`caused_by`、`fixed_by`、`owned_by`、`impacts`、`derived_from`、`promoted_to`、`belongs_to`）、`evidence_entry_id (CHAR(36))`、`weight (FLOAT)`、`valid_from`、`valid_to`、`created_at`。
   - 索引：`idx_from (from_entity_id, relation_type)`、`idx_to (to_entity_id, relation_type)`、`idx_rel_scope (scope_type, scope_id)`。

5. **`brain_ingest_cursors`（幂等入脑游标表）**
   - 字段：`source_path (VARCHAR(512) PK)`、`source_type (VARCHAR(32))`、`file_hash (CHAR(64))`、`last_mtime (BIGINT)`、`processed_at (BIGINT)`。

6. **统一复用的运维表（同库事务管理）**
   - `traffic_ledger`（流量与 Token 账本，替代纯文本日志便于多维聚合查询）；
   - `tuner_policies` & `tuner_eval_runs`（微调策略版本与回归指标记录）。

#### TypeScript 核心条目接口

```ts
export type BrainScopeType = 'global' | 'domain' | 'project';

export type BrainEntryKind =
  | 'fact'        // 客观事实与归档摘要
  | 'lesson'      // 踩坑与开发/执行教训（可升格）
  | 'preference'  // 用户显式/隐式偏好
  | 'knowledge'   // 结构化领域知识/规范/模板
  | 'episode'     // 重要任务或会话的阶段性总结
  | 'entity';     // 人物 / 项目 / 标的 / 事件档案

export interface BrainEntry {
  id: string;
  scopeType: BrainScopeType;
  scopeId: string;               // global | domain:<id> | project:<name>
  kind: BrainEntryKind;
  title: string;
  content: string;
  tags: string[];
  entities: string[];            // 关联图谱实体名称
  confidence: number;            // 0.0 ~ 1.0，随验证/采纳升降
  hitCount: number;              // 被召回并有效使用的次数
  originScope?: string;          // 若由项目升格而来，记录来源如 "project:Jws"
  sourceRefs: Array<{
    sourceType: 'item' | 'assistant' | 'crypto' | 'studio' | 'kernel' | 'note' | 'manual';
    path: string;                // 原始文件相对或绝对路径
    recordId?: string;
    at: number;
  }>;
  status: 'active' | 'superseded' | 'archived';
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}
```

### 3.3 存量历史数据自动回溯与归域（Backfill）

新增一次性且可重复执行的同步管线 `hub/src/brain/backfill.ts`，扫描以下 7 个已有数据源并自动归域：

| 已有数据源目录 | 解析内容 | 默认归属作用域 |
| :--- | :--- | :--- |
| `hub/data/studio/` | 历史项目线程、计划书、验收报告、返工意见 | 按 `thread.cwd` 文件夹名归入 `project:<name>`；返工意见同步触发教训初筛 |
| `data/kernel-home/` | 历史会话摘要、`todo-board/board.json`、`storages/schedule.json` | 命中项目目录的归入 `project:<name>`，其余归入 `domain:ops` / `global` |
| `hub/data/crypto/` | `daily/`、`reports/`、`intelligence/`、`news/`、`learning/` | 归入 `domain:research.crypto`（按币种与事件主题打标签） |
| `hub/data/assistant/` | `state.json`、`tasks/*.md`、已确认事项与草稿 | 命中项目名的归入 `project:<name>`，其余归入 `domain:ops` |
| `hub/data/items/` & `raw/` | 手机通知、短信、剪贴板、截屏文本归档 | 去噪后按实体归入对应 `project:<name>` 或 `domain:ops`，人物关系入 `global` |
| `hub/data/runtime/memory.json` | 原有 `fact / person / project` 记忆 | 完整迁移保留，`person` 入 `global`，`project` 入对应 `project:<name>` |
| `notes/` & `docs/` | 方案笔记与设计文档 | 归入 `project:Jws` 及对应 `domain:*` |

### 3.4 分域 GraphRAG 混合召回协议（Scoped Recall）

```ts
export interface RecallRequest {
  query: string;
  projectId?: string;            // 当前项目（如 'Jws'）
  domainId?: string;             // 当前领域（如 'code' | 'docs'）
  crossProjects?: string[];      // 仅用户显式提及其他项目时传入
  timeRange?: { from?: number; to?: number };
  graphHops?: 0 | 1 | 2;         // 图谱扩展跳数，默认 1 跳（复杂研判/架构分析可用 2 跳）
  tokenBudget?: number;          // 默认 2400 tokens，防止撑爆模型上下文
}
```

**三路召回与融合流程**：
1. **路 1 · RAG 语义向量召回**：将 `query` 向量化，在 `scope_type + scope_id` 过滤范围内检索 Top-K 相关切片（`brain_chunks`）；
2. **路 2 · MySQL 精确/全文召回**：利用 `FULLTEXT (ngram)` 与结构化条件精确命中错误码、文件路径、人名、日期与标的；
3. **路 3 · 知识图谱多跳扩展（1~2 hop）**：从前两路命中的种子实体出发，沿 `kg_relations` 拉取直接关联的上下游节点与证据条目（例如命中某模块时，自动带出关联的 `caused_by` 历史返工教训、`depends_on` 接口约束与 `owned_by` 负责人；同时允许跨越 `promoted_to` 边连接到共同记忆节点）；
4. **RRF 重排与分层配额拼装**：综合倒数排名融合（RRF）、条目 `confidence` 与时间衰减打分，按固定配额返回三段结构化上下文：
   - **共同记忆与偏好（`global`）**：占预算 25%（高置信通用教训 + 核心偏好）；
   - **当前领域知识（`domain:<id>`）**：占预算 30%（领域规范、模板、图谱脉络与复盘）；
   - **当前项目上下文（`project:<id>`）**：占预算 45%（项目架构、关联实体子图、近期决策与未解问题）。

### 3.5 项目教训升格机制（Promotion Pipeline）
- 某次任务出现返工或踩坑时，先写入当前 `project:<A>` 的 `lesson` 条目（初始 `confidence = 0.6`）。
- 触发升格检查的条件（满足其一）：
  1. 蒸馏器判断该教训**脱离项目私有代码后仍成立**（如系统环境坑、框架特性、模型常见失误、用户通用规范）；
  2. 同类错误签名在 **≥ 2 个不同项目**中出现。
- 升格动作：剥离私有路径与专有业务名，生成通用描述写入 `domain:<id>` 或 `global`，保留 `originScope = "project:<A>"` 与原文溯源链接，并在 Markdown 镜像中标注，支持人工一键撤回或固化。

---

## 4. 模块二：可插拔功能层与领域包细分（`workbench/server/domains/`）

### 4.1 统一领域契约（`DomainPack`）

所有具体业务能力均实现同一套 TypeScript 接口，注册到 `DomainRegistry`：

```ts
export interface VerifyResult {
  decision: 'PASS' | 'REWORK' | 'NEED_HUMAN';
  score?: number;                // 0~100，用于微调引擎对比效果
  summary: string;
  issues: Array<{ severity: 'blocker' | 'major' | 'minor'; detail: string; location?: string }>;
  errorSignature?: string;       // 用于停滞检测（相同签名连续出现即判定空转）
}

export interface DomainPack {
  id: string;                    // 'code' | 'docs' | 'ops' | 'research.crypto' | 'data'
  name: string;
  description: string;
  matchKeywords: string[];
  defaultBudgetTokens: number;
  defaultMaxAutoRounds: number;
  plan(ctx: DomainRunContext): Promise<DomainPlan>;
  execute(step: DomainStep, ctx: DomainRunContext): Promise<DomainStepOutput>;
  verify(output: DomainStepOutput, ctx: DomainRunContext): Promise<VerifyResult>;
  distill(trace: DomainRunTrace): Promise<BrainDraftEntry[]>;
}
```

### 4.2 五大标准领域细分

1. **`domain-code`（代码与工程域）**
   - **覆盖**：多仓库需求开发、Bug 修复、重构、脚本工具、联调与 Git 交付。
   - **执行**：复用 `workbench/server/runners.ts`（Codex 规划 / DeepSeek 落盘 / 本地命令运行）。
   - **验收**：自动执行项目检验命令（`typecheck` / `test` / `build`）+ Antigravity（重大变更叠加 Codex）独立 Review。
   - **微调维度**：仓库规范、依赖选型偏好、常见编译/测试报错避坑。

2. **`domain-docs`（文档与知识生产域）**
   - **覆盖**：Word/Excel/PDF 资料读取、技术方案、项目标书、周报/总结、长文改写与排版校对。
   - **执行**：复用 `toolbox/` 文档读写与压缩工具 + 模板生成。
   - **验收**：结构完整性检查 + 模板/格式校验 + 事实引用核对（对照知识大脑原始来源，拒绝无依据编造）+ 审校角色给出 `PASS/REWORK`。
   - **微调维度**：写作口吻、术语表、段落长度、固定标题结构与排版偏好。

3. **`domain-ops`（个人事务与日程域）**
   - **覆盖**：从多端底层信息提取待办/承诺/会议/取件、日程冲突检查、跟进草稿、跨端分级提醒。
   - **执行**：封装现有 `hub/src/assistant/` 与 `hub/src/runtime/`。
   - **验收**：责任人/时间明确 + 日程无冲突 + 敏感外发动作转 `NEED_HUMAN` 待确认。
   - **微调维度**：静默时段、提醒提前量、常用联系人称呼、免打扰过滤规则、草稿风格。

4. **`domain-research`（情报与研究域，含币圈放宽改造）**
   - **覆盖**：币圈趋势研判、宏观经济、股票/行业动态、科研文献追踪（采用子专题插件结构，如 `research.crypto`、`research.macro`、`research.paper`）。
   - **执行**：定时采集 + 证据归档 + 多视角研判 + 反向复核 + 到期自动复盘。
   - **验收**：每条结论必须绑定有效 `evidenceIds` + 反向复核无逻辑自相矛盾 + 历史相似事件已对照。
   - **微调维度**：信源权重、多周期因子校准、预警阈值、推送频次。

5. **`domain-data`（数据与自动化域）**
   - **覆盖**：Excel/CSV 清洗统计、报销与账目核对、跨系统工单流转、定时巡检。
   - **执行**：复用 `toolbox/` 与 `hub/src/runtime/scheduler.ts`。
   - **验收**：行数/金额校验和一致 + 幂等性检查 + 异常行显式列出。
   - **微调维度**：分类口径、字段映射表、汇总报表格式。

6. **`domain-custom/*`（可扩展槽位）**
   - 后续新增设计生图、音视频剪辑、个人财务、学习辅导等需求，只需按 `DomainPack` 新增一个目录并注册，即可自动获得总控编排、自动推进、流量管控与知识大脑支持。

### 4.3 跨领域复合任务编排（`workbench/server/orchestrator.ts`）
- 接收来自任意端的一条复合指令后，由 Meta-Orchestrator 拆解为带依赖关系的子任务 DAG（例如：`docs` 产出方案 → `code` 按方案改代码并验收 → `ops` 建跟进提醒）。
- 同一 DAG 共享 `rootTaskId`、总流量预算与上下文传递通道，上游产物路径自动注入下游输入。

### 4.4 专项改造：币圈子专题时间放宽方案

针对 `hub/src/crypto/` 进行如下配置化放宽（保留原有配置项兼容，所有周期均改为 `hub/config.json` 可调参数）：

| 改造文件 | 当前硬编码限制 | 放宽后的默认配置 |
| :--- | :--- | :--- |
| [analysis.ts](file:///d:/app/Jws/hub/src/crypto/analysis.ts#L9) | `HORIZONS = [{ days: 1, flatBand: 1 }]` | `HORIZONS = [{ days: 3, flatBand: 2.5 }, { days: 7, flatBand: 5 }, { days: 30, flatBand: 10 }]`（1 天降级为可选开关 `enableDailyHorizon: false`） |
| [weights.ts](file:///d:/app/Jws/hub/src/crypto/weights.ts#L4-L9) | 重大事件 `24h`、普通新闻 `72h`、衰减半衰期 `24h` | 分层窗口：快讯 `7 天`（半衰期 `72h`）、宏观/政策/监管周期事件 `30 天`（半衰期 `7 天`），并从知识大脑拉取跨月事件演化链 |
| [intelligence.ts](file:///d:/app/Jws/hub/src/crypto/intelligence.ts#L9) | 快讯扫描固定 `5 分钟`（`300000ms`） | 常规模式放宽至 `30 分钟`（`1800000ms`）；仅在官方日程（FOMC/CPI/非农）前后 6 小时或 OKX 触发大幅波动阈值时自动切回 `5 分钟` 加密监控 |
| [learning.ts](file:///d:/app/Jws/hub/src/crypto/learning.ts#L48-L62) | 仅结算 1 日主预测 | 按 `3d / 7d / 30d` 分别建桶结算；复盘完成后除更新因子权重外，将“失误归因与有效逻辑”写入 `domain:research.crypto` 知识大脑 |
| [daily-export.ts](file:///d:/app/Jws/hub/src/crypto/daily-export.ts) | 仅导出每日 1 天预测 | 支持输出多周期研判报告与周/月复盘摘要，自动同步至知识大脑索引 |

---

## 5. 模块三：Harness 自动推进引擎与全局流量监控

### 5.1 自动推进状态机（改造 `workbench/server/studio.ts`）

在 `PipelineThread` 中新增推进配置与运行态字段：

```ts
export interface AutoAdvanceConfig {
  enabled: boolean;              // 默认 true（chat 模式为 false）
  maxAutoRounds: number;         // 默认 5 轮
  maxStagnantRounds: number;     // 默认 2 轮（连续无进展即触发熔断/升级策略）
  tokenBudget: number;           // 单线程 Token 上限，默认按 DomainPack 设定
  autoEscalateOnStagnation: boolean; // 停滞时是否自动切换高阶模型重做规划
}
```

**自动推进流程**：
1. 任务启动前，先向知识大脑发起 `recall({ query, projectId, domainId })` 注入三层上下文。
2. 执行 `plan` → `execute` → `verify`：
   - `verify.decision === 'PASS'`：标记 `completed`，触发知识蒸馏与微调记录；若勾选推送则进入人工确认/推送门禁。
   - `verify.decision === 'NEED_HUMAN'`：挂起为 `waiting_human`，通过桌面弹窗与 Android 提醒通道推送待决事项，用户确认后从断点继续。
   - `verify.decision === 'REWORK'`：
     - 检查 `round < maxAutoRounds`、预算未超限、未触发停滞检测；
     - 全部通过时，**自动拼装本轮验收意见 + 报错日志 + 改动 diff，立即推进 `round + 1`**，无需人工点击返工；
     - 若检测到连续 `maxStagnantRounds` 轮出现相同 `errorSignature` 或零有效 diff：若开启 `autoEscalateOnStagnation` 则触发一次重规划（重新走 `plan`）；仍停滞则挂起为 `waiting_human` 并附带诊断报告。

### 5.2 全局流量与预算监控器（新增 `workbench/server/traffic.ts`）

所有模型 API（DeepSeek、Ollama）和 CLI Runner（Codex、Antigravity）调用统一通过 `TrafficGuard.wrap()` 执行：

```ts
export interface TrafficLedgerEntry {
  id: string;
  at: number;
  provider: 'deepseek' | 'codex' | 'antigravity' | 'ollama';
  model: string;
  domainId: string;
  projectId?: string;
  threadId?: string;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  status: 'ok' | 'rate_limited' | 'timeout' | 'error';
  estimatedCostCny?: number;
}
```

**四大核心保护机制**：
1. **实时计量与持久化**：按分钟/小时/天聚合记录写入 MySQL `traffic_ledger` 表（并保留本地断网/降级缓冲快照），前端工作台展示实时流量曲线、各领域/项目占比与今日预算进度条。
2. **令牌桶限流与 429 自动退避**：针对每个 Provider 维护 RPM / TPM 滑动窗口；临近阈值自动排队，遇到 429 或网络抖动自动执行带抖动的指数退避（Exponential Backoff），不直接宣告任务失败。
3. **分领域配额与预算熔断**：
   - 支持设置「每日全局上限」「单任务上限」「后台域（如研究/巡检）占比上限（如不超过全天 30%）」，防止后台定时任务吃光白天干活的配额。
   - 预算达 **80%** 发桌面/手机预警；达 **100%** 立即保存断点并挂起推进，等待用户临时提额或次日恢复。
4. **通道容灾**：主通道连续失败达到阈值时，按策略降级（例如普通分类/摘要任务自动切到本地 Ollama，核心编码/验收任务暂停并通知），故障恢复后自动切回。

---

## 6. 模块四：生产过程在线自我微调引擎（`workbench/server/tuner.ts`）

自我微调不改大模型参数，而是对**上下文注入规则、领域 Prompt 模板、拆解/工具策略与业务权重**做受控在线优化。

### 6.1 四步微调闭环

1. **信号采集（Observe）**：
   - **显式信号**：用户在对话/返工框输入的纠正指令、对生成文档/草稿的手动修改 diff、在知识大脑界面的勾选/删除。
   - **隐式信号**：一次验收通过率（First-Pass Rate）、平均返工轮次、单任务平均 Token 消耗、事项草稿采纳率、研究域多周期复盘命中率。
2. **蒸馏与提议（Distill）**：
   - 任务结束或用户提交修改后，异步运行轻量蒸馏任务，产出三类候选更新：
     - `preference` 更新（写入 `global` 或对应 `domain`）；
     - `lesson` 写入（先入 `project`，满足条件升格至 `domain` / `global`）；
     - 领域策略参数调整（如拆解粒度、审校清单项、研究因子权重）。
3. **版本化生效（Apply）**：
   - 策略与 Prompt 模板采用不可变版本号（`policyVersion`）存放在 `hub/data/tuner/policies/`，每次变更记录变更原因与基线指标。
4. **效果回归门禁（Eval Gate）**：
   - 对新版本策略在接下来 $N$ 次任务窗口（默认 $N = 10$）内持续跟踪核心指标：
     - 代码域：一次通过率、平均返工轮次；
     - 文档域：审校通过率、用户二次修改比例；
     - 事务域：草稿采纳率、误报提醒率；
     - 研究域：3/7/30 天预测命中率与证据完整率。
   - 若核心指标显著退化且无人工锁定标记，**自动回滚到上一稳定版本**，并将失败调整记入黑名单避免重复试错。

---

## 7. 模块五：多端共存与指令式唤醒

### 7.1 统一指令入口（`hub/src/command/`）

新增 `POST /api/command`（桌面本机免密、移动端沿用现有加密配对 Token），所有端以统一结构提交指令：

```ts
export interface CommandRequest {
  clientId: string;
  device: 'desktop' | 'web' | 'android' | 'harmonyos';
  modality: 'voice' | 'gesture' | 'hotkey' | 'text';
  text?: string;                 // 文本或已完成转写的语音文本
  audioBase64?: string;          // 可选：原始短语音，由本机转写服务处理
  activeContext?: {
    projectId?: string;          // 当前打开的项目或窗口
    clipboard?: string;          // 唤醒时的剪贴板摘录
    recentItemIds?: string[];    // 刚采集到的手机通知/截图 ID
  };
}
```

**路由逻辑**：
- 明确指向单域任务 → 直接派发对应 `DomainPack`；
- 涉及多域联动 → 交由 `Meta-Orchestrator` 拆为 DAG 并行/串行推进；
- 属于信息检索/进度查询 → 直接调用知识大脑 `recall` 组织简明答复，并同步回传给发起端（桌面播报/弹窗或手机提醒卡片）。

### 7.2 各端具体能力规划

| 终端 | 保留的原有能力 | v2 新增能力 |
| :--- | :--- | :--- |
| **Windows 桌面端 (`desktop/`)** | 独立内核启动、托盘面板、系统提醒、剪贴板监听 | 全局唤醒热键（默认 `Alt+Space`）、浮动指令条、按住说话语音输入（本地 Whisper / Windows 语音识别） |
| **Web 工作台 (`workbench/frontend/`)** | 项目空间、流水线详情、收集箱、币圈页、手机配对 | 「流量与预算看板」「知识大脑分域管理（共同/领域/项目）」「自动推进与微调策略开关」 |
| **Android (`android/`)** | 通知监听、新短信广播、剪贴板、屏幕采集、离线队列、加密常驻提醒通道 | 桌面快捷方式/小组件一键语音下发指令、手机端直接点击「批准/放行/暂缓」响应 `waiting_human` 门禁 |
| **HarmonyOS (`mobile/`)** | 屏幕采集、离线持久化队列、手动入口 | 文本分享直达 `/api/command`、快捷指令卡片 |

---

## 8. 新增与扩展 API 契约汇总

| 接口 | 方法 | 所属服务 | 说明 |
| :--- | :--- | :--- | :--- |
| `/api/command` | `POST` | `hub` (7788 / 7787) | 多端语音/动作/文本统一指令入口 |
| `/api/brain/recall` | `POST` | `hub` | 按 `project + domain + global` 执行 MySQL + RAG + 图谱多跳混合召回 |
| `/api/brain/graph` | `GET` | `hub` | 按作用域/中心实体查询知识图谱子图（节点、边与证据溯源），供前端可视化 |
| `/api/brain/entries` | `GET / POST / PATCH / DELETE` | `hub` | 查看、手工编辑、置顶或撤回知识/教训/偏好条目 |
| `/api/brain/backfill` | `POST` | `hub` | 触发或查看已有 7 个历史数据目录的回溯导入进度 |
| `/api/brain/promote` | `POST` | `hub` | 手动或自动将项目域教训升格至领域/共同记忆 |
| `/api/traffic/summary` | `GET` | `workbench/server` | 获取实时流量、Token 消耗、RPM、预算进度与通道健康状态 |
| `/api/traffic/budget` | `PUT` | `workbench/server` | 更新全局/分领域/单任务预算与限流配置 |
| `/api/threads/:id/resume` | `POST` | `workbench/server` | 人工审批/提额后恢复 `waiting_human` 线程继续自动推进 |
| `/api/tuner/policies` | `GET / POST` | `workbench/server` | 查看微调策略历史版本、效果指标与一键回滚 |

---

## 9. 分阶段开发计划与验收标准

### Phase 1：MySQL + RAG + 知识图谱大脑 + 存量入脑 + 币圈时间放宽
- **核心任务**：
  1. 实现 `hub/src/brain/`：MySQL 8+ 连接池与自动化迁移脚本（`brain_entries`、`brain_chunks`、`kg_entities`、`kg_relations`、`brain_ingest_cursors`）、文档切片与 Embedding 向量索引、GraphRAG 三路混合召回、三层作用域隔离与就近覆盖、Markdown 镜像导出。
  2. 实现 `hub/src/brain/backfill.ts`，完成 7 个已有数据目录的幂等导入、自动归域、初始切片向量化与实体关系建图。
  3. 改造 `hub/src/runtime/memory.ts` 平滑对接知识大脑，保留原单测全部通过。
  4. 改造 `hub/src/crypto/`：放宽 `HORIZONS` 至 `3/7/30` 天、事件窗口至 `7/30` 天、常规扫描至 `30` 分钟，并将多周期复盘教训与宏观事件关系写入 `domain:research.crypto` 知识图谱。
- **验收标准（DoD）**：
  - `pnpm run test:hub` 全绿，新增 `hub/test/brain.test.ts` 覆盖：三层隔离不串台、就近覆盖、RAG 语义召回与图谱 1~2 跳关联、教训升格、幂等回溯、币圈多周期复盘。
  - 跑完一次真实回溯后，MySQL `jws_brain` 库内实体/关系/切片完整落库，且 `hub/data/brain/mirror/` 能清晰看到 `global/`、`domains/`、`projects/` 三层可读沉淀。

### Phase 2：Harness 自动推进 + 全局流量监控 + `DomainPack` 底座
- **核心任务**：
  1. 实现 `workbench/server/traffic.ts`（计量账本、令牌桶限流、429 退避、预算预警与熔断），接入 `runners.ts`。
  2. 改造 `workbench/server/studio.ts`：打通 `REWORK` 自动返工推进、停滞检测、`waiting_human` 断点挂起与恢复。
  3. 定义 `workbench/server/domains/` 统一 `DomainPack` 契约，将现有代码研发流水线封装为 `domain-code`，同步补齐 `domain-docs`（接 `toolbox/`）、`domain-ops`（接 `hub/src/assistant/`）、`domain-research`、`domain-data`。
  4. 在 `workbench/frontend/` 上线流量监控条、自动推进轮次展示与 `waiting_human` 放行按钮。
- **验收标准（DoD）**：
  - `pnpm run test:workbench` 与 `pnpm run typecheck:frontend` 全绿；
  - 模拟用例验证：首轮 `REWORK` 自动进入第 2 轮并 `PASS`；连续相同报错触发停滞挂起；超预算立即熔断并可恢复。

### Phase 3：跨领域编排 + 在线自我微调引擎
- **核心任务**：
  1. 实现 `workbench/server/orchestrator.ts`，支持复合需求拆解为跨领域子任务 DAG 并传递产物。
  2. 实现 `workbench/server/tuner.ts`：任务后自动蒸馏知识与用户偏好、项目教训自动升格判断、策略版本化与 Eval Gate 退化自动回滚。
  3. 前端新增「知识大脑分域管理」与「微调版本与指标」页面。
- **验收标准（DoD）**：
  - 端到端用例验证：一条复合任务串联 `docs -> code -> ops` 全部自动完成；在项目 A 踩坑后提炼的通用教训，能在项目 B 启动时被自动召回；模拟策略指标退化时自动回滚。

### Phase 4：多端指令式唤醒联动
- **核心任务**：
  1. 实现 `hub/src/command/` 统一指令网关与意图路由器。
  2. `desktop/` 接入全局快捷键、悬浮指令框与语音转文本输入。
  3. `android/` 新增快捷语音指令入口与移动端审批卡片（直接响应 `waiting_human`）；`mobile/` 补齐文本分享直达指令接口。
- **验收标准（DoD）**：
  - 桌面热键/语音与 Android 快捷指令均可直接触发跨领域任务并收到进度与完成回执；原有采集与离线补发测试全部通过。

---

## 10. 安全与运维约束

1. **网络与鉴权**：`workbench/server` 与面板继续仅监听 `127.0.0.1`；手机端统一走已配对加密通道与 Token 校验；MySQL 仅绑定本机 `127.0.0.1`（连接串与密码通过本机未入库配置文件 `hub/config.json` 或环境变量 `JWS_MYSQL_URL` 注入），日志严禁打印数据库密码、密钥与 API Key。
2. **数据隔离与降级**：工作台独立内核仍保留在 `D:\app\Jws\data\kernel-home`，不回写 `%USERPROFILE%\.dsh`；当本地 Embedding 服务临时不可用时，RAG 自动降级为 MySQL `FULLTEXT (ngram)` + 图谱检索，保证核心功能不中断。
3. **可控性与可审计**：知识大脑所有自动蒸馏、教训升格、策略微调与流量扣减均保留可追溯日志与 Markdown 视图，用户拥有最终删改、锁定与回滚权。
4. **验证命令基线**：每个阶段完成后须通过 Jws 根目录验证：
   ```powershell
   pnpm run test:hub
   pnpm run test:workbench
   pnpm run test:desktop
   pnpm run typecheck:frontend
   ```
