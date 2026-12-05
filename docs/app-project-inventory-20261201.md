# app 文件夹开发项目盘点

盘点日期：2026 年 12 月 1 日。范围：`D:\app` 的 62 个一级目录（59 个实体目录、3 个跨盘链接），以及其中的重要子工程。

这批项目已经形成 Agent 工作台、知识与文档、行业产品、媒体语音、游戏和研究几条主线。最需要统一的是权威代码目录、开发阶段和验收口径：同名副本、历史说明和当前实现存在多处差异。

目录数量包含上游源码、运行环境、研究资料与归档，因此不能直接作为独立产品数量。下面的阶段来自当前文件和关键代码；README 中的测试通过记录属于各项目原有记录，本次没有统一启动这些系统或复跑其测试。

## 总体分类

| 主线 | 一级目录数 |
| --- | ---: |
| Agent 平台与公共底座 | 10 |
| 知识与企业文档 | 12 |
| 行业与个人产品 | 7 |
| 媒体与语音创作 | 7 |
| 游戏与规则引擎 | 4 |
| 研究与方案资料 | 14 |
| 运行环境与素材 | 8 |

按形态分为：**工程类记录 36 条**（代码工程 24、公共组件 8、集成部署 4），**研究、方案和知识资料 14 条**，其余 **12 条**为上游副本、归档、环境、素材、配置空壳与实验残留。工程类记录包含原型和同源分支，不代表 36 个已完成的独立产品。

## 关键关系与口径

1. **个人总控与运行时分开管理。** [Jws](<D:/app/Jws/workbench/README.md>) 已有自有前后端和直接模型调用；[luyou](<D:/app/luyou/README.md>) 提供任务派发与验收桥。DSH 是上游源码，两份 DSH 目录当前跟踪 HEAD 同为 **841f76d3c5**。
2. **装备目录需要指定权威树。** 中文 [装备Harness](<D:/app/装备Harness/README-装备Harness.md>) 明确为通用底座基线；[Equipment-harness](<D:/app/Equipment-harness/AGENTS.md>) 含后续自研图库和离线适配；当前 [dify](<D:/app/dify/prototype/README.md>) 主要保留静态原型。部分说明仍使用旧的 Dify 路径。
3. **图数据库的实际能力已超过根说明。** Graph 已有 [DiskEngine](<D:/app/Graph/crates/graph-storage/src/disk/engine.rs>) 和 WAL；Equipment-harness 的产品服务会定位 Graph 可执行文件。GLLM、novel 和知识宇宙各有自己的图存储约定，应分别登记实际依赖。
4. **标书有明确演进关系。** [bidcompliance 的说明](<D:/app/bidcompliance/README.md>) 将 AI标书定义为组件来源及演进前身；两份代码仍在。AI标书默认 Mock，应分别记录模拟演示和真实模型的结果。
5. **语音平台存在多份工程。** `AWS/voiceprint-asr-platform-main`、`work/voiceprint-asr-platform-main`、`work/new/voiceprint-asr-platform-main`、`work/录音转文本` 均包含同名声纹/转写平台；它们的 README 指纹不同，不能直接认定完全相同。需要先指定主开发树和各平台交付树。这里的 AWS 指炎黄盈动 AWS PaaS。
6. **研究关联单独标记。** Vestra 与 3D-diffusion 涉及人体/服饰资产化；GLLM、Clora、knowledge-galaxy、conflict-engine 涉及知识图谱与认知/争议分析。主题相关可以提供复用线索，代码依赖仍需逐项确认。

## 需要同步的项目说明

| 目录 | 发现的差异 |
| --- | --- |
| 企业智能Harness | AGENTS 仍称空壳；README 和代码已经有 v0.3.0 引擎。 |
| Graph | README 仍称 M1 纯内存；源码有磁盘存储、WAL 和 checkpoint。 |
| pmx-workbench | v1 已放入独立归档；当前 pyproject 与 src/pmx 属于 v2，旧开发计划不能直接代表当前状态。 |
| bsq | README 是 Vite 模板；PRD 和源码是实时变声器，并已有 Python RVC 服务。 |
| sjz | 旧架构文档写 Supabase；当前 Prisma 的 provider 是 MySQL。 |
| Clora | 根说明仍强调定题阶段；已有干预、快照与实验实现。机制的科学结论仍需按协议验证。 |
| zhjygl | 根说明列运行缺项；ext 文档已有外部组件调用案例，需要同步当前部署入口。 |

## 全部目录清单

### Agent 平台与公共底座

| 目录与来源 | 定位 | 技术或形态 | 阶段与下一步 |
| --- | --- | --- | --- |
| [Jws](<D:/app/Jws/README.md>) | 个人工作台与多项目总控，包含 Agent 协作、知识、事项、行情和手机提醒 | TypeScript、React、Electron、Node.js | **已有自有前后端，多项目管理刚接入**。下一步：用真实项目验证总控计划、上下文隔离和产物验收，完善项目台账。 |
| [luyou](<D:/app/luyou/README.md>) | 外部总控向工作台提交任务、等待结果、独立审查及交付的桥接 CLI | Node.js、Git | **已有 CLI、任务状态和验收机制**。下一步：对齐 Jws 当前独立服务与旧 DSH 桥接两种入口的说明和接入测试。 |
| [deepseek-harness](<D:/app/deepseek-harness/README.zh.md>) | DeepSeek Harness 官方插件化 Agent 运行时源码 | TypeScript、Cordis、pnpm | **上游开发预览版源码，本次跟踪文件无改动**。下一步：作为上游依赖与兼容性基线单独管理版本。 |
| [dsh-official-check](<D:/app/dsh-official-check/README.zh.md>) | 与 DSH 主目录同源、同 HEAD 的校验副本 | TypeScript、Cordis | **与 deepseek-harness 同为 841f76d3c5；校验用途按目录名和代码状态判断**。下一步：明确校验职责和保留周期，避免作为第二套自研产品登记。 |
| [企业智能Harness](<D:/app/企业智能Harness/README.md>) | 可私有部署的模型网关、Agent 运行时、技能、沙箱、身份与审计中台 | Python、FastAPI、SQLite、httpx | **README 为 v0.3.0，已有引擎与测试；业务技能待补**。下一步：同步仍写空壳的 AGENTS，选择一个业务技能完成真实闭环。 |
| [kit](<D:/app/kit/README.md>) | 跨项目复用的模型网关、RAG、Agent、队列、设置、权限和数据处理库 | Python、pypdf、openpyxl 可选 | **已有模块源码和测试目录**。下一步：明确已接入的调用方与稳定接口，减少业务项目内的重复实现。 |
| [dsh-aws-bridge](<D:/app/dsh-aws-bridge/README.md>) | 将 DSH 任务封装成异步 HTTP 队列，供炎黄盈动 AWS 的 ASLP 调用 | Node.js、HTTP、DSH CLI | **已有提交、轮询和健康接口**。下一步：验证目标 AWS 平台的提交、超时、失败取回及认证流程。 |
| [aws-plugin-scaffold](<D:/app/aws-plugin-scaffold/README.md>) | 把外部会议纪要系统嵌入 AWS PaaS 表单和审批流程 | Java、AWS PaaS、PowerShell 打包 | **已有插件源码、打包脚本与应用包**。下一步：指定目标平台版本，复验安装、表单嵌入和外部数据访问。 |
| [aws-model-browser](<D:/app/aws-model-browser/manifest.xml>) | 只读浏览 AWS PaaS 数据表模型和字段定义的开发工具 | Java、ASLP、AWS PaaS | **已有模型列表、详情服务和应用包**。下一步：补项目 README，验证平台模型 API 兼容性与只读权限。 |
| [workbench-parked-retired](<D:/app/workbench-parked-retired/packages/coordination/README.md>) | 退役个人工作台的协调、知识和其他扩展源码与说明 | 旧工作台扩展、TypeScript 组件资料 | **目录及总说明均标为退役保留**。下一步：记录可复用模块与 Jws 的对应关系，保持历史快照身份。 |

### 知识与企业文档

| 目录与来源 | 定位 | 技术或形态 | 阶段与下一步 |
| --- | --- | --- | --- |
| [Equipment-harness](<D:/app/Equipment-harness/README.md>) | 装备技术资料问答、数据治理、评价、标注与迭代闭环的完整产品树 | Python、Web 前端、Rust 图库接入、离线部署 | **有产品服务与部署包，AGENTS 记载后续自研图库和离线适配**。下一步：明确当前权威交付树，按目标机和真实语料核对验收项。 |
| [装备Harness](<D:/app/装备Harness/README-装备Harness.md>) | 从装备治理 v2.0 复制演进的通用装备智能底座 | Python、Web 前端、知识检索与编排 | **README 明确为 2.1.0-dev 基线副本，仍有完整产品源码**。下一步：划清通用底座与具体交付线，登记与英文目录的差异。 |
| [dify](<D:/app/dify/prototype/README.md>) | 装备数据治理平台的高保真静态交互原型 | HTML、JavaScript、静态路由 | **当前主要实现位于 prototype，platform 下仅见 data**。下一步：同步原型与完整产品入口说明，区分演示动作和真实服务。 |
| [Graph](<D:/app/Graph/README.md>) | 自研 Rust 图数据库，提供 Cypher、HTTP、Bolt 与自然语言查询相关模块 | Rust、Cypher、HTTP、WAL | **源码已有 DiskEngine、WAL 和 checkpoint；README 的 M1 纯内存说明滞后**。下一步：先同步存储与接口现状，再核对持久化恢复及调用方的验收基线。 |
| [GLLM](<D:/app/GLLM/README.md>) | 学术文献知识图谱、Graph RAG 问答、论文管理与争议分析 | Python、FastAPI、Neo4j、pywebview | **文献知识库版有服务和桌面入口；README 区分公开版与私有认知组件**。下一步：固定实际交付版本及依赖，复验论文导入到可追溯回答的闭环。 |
| [knowledge-galaxy](<D:/app/knowledge-galaxy/README.md>) | 以 Markdown 星球、星系和关系构成的个人知识宇宙及治理脚本 | Markdown、PowerShell、Python、图库导出 | **已有知识内容、结构规则、导出和展示脚本**。下一步：核对实际知识库与图存储的主从关系，推进去重、来源和生命周期治理。 |
| [AI标书](<D:/app/AI标书/bid-agent-platform/README.md>) | 多 Agent 标书生成：解析、规划、撰写、评审、优化和 DOCX 导出 | Python、FastAPI、RAG、python-docx | **子工程已有全流程 Web 实现；README 明确默认 Mock**。下一步：与 bidcompliance 统一维护归属，并分开记录真实模型和 Mock 的验收结果。 |
| [bidcompliance](<D:/app/bidcompliance/README.md>) | 面向标书、合同与合规文档的条款引用、版本过滤、裁决与评测 | Python、FastAPI、引用与版本台账 | **有后端和模块源码，README 将其定义为 AI标书的演进分支**。下一步：核对来源、版本、裁决和人工复核是否形成完整业务闭环。 |
| [AI2Write](<D:/app/AI2Write/README.md>) | 一个文种一个插件的公文规则、校验、版面与命令行骨架 | C++20、CMake、插件体系 | **已有文种插件和 CLI；README 说明 Word/PDF 导出未做**。下一步：确定产品入口，补文档导出并核对格式结果。 |
| [baoxiao](<D:/app/baoxiao/智能报销技术方案v3离线私有化版.md>) | 智能报销的多通道票据识别、规则复核和私有化技术方案 | Markdown、Word 技术方案 | **当前可见成果以 v2/v3 方案为主，未见业务代码入口**。下一步：确定首期票种、规则与验收样本，再拆最小实施任务。 |
| [work-online](<D:/app/work-online/README.md>) | 外协人员管理、工位、任务、现场客户端和 AI 办公平台 | Java 17、Spring Boot、React、FastAPI、PostgreSQL、Redis | **已有主服务、双前端、AI 服务及现场客户端**。下一步：在目标环境核对角色权限、离线补报、任务与报表闭环。 |
| [zhjygl](<D:/app/zhjygl/README.md>) | 普元 EOS 业务系统的本地运行与外部 Java/Python/C 集成 | EOS 7、Java、Tomcat、Python/C 桥接 | **根 README 仍列缺项，ext 文档已有接入与调用实例；业务源码另在桌面 workspace**。下一步：统一当前运行树、数据库和扩展组件部署说明。 |

### 行业与个人产品

| 目录与来源 | 定位 | 技术或形态 | 阶段与下一步 |
| --- | --- | --- | --- |
| [Vestra](<D:/app/Vestra/README.md>) | Lolita 优先的三坑服饰 AI 3D 搭配、量体、资产与服装仿真平台 | Next.js、React Three Fiber、FastAPI、GPU Worker | **有较大产品与算法实现；README 明确整衣静定和部分推荐接线仍未完成**。下一步：聚焦整衣静定、接触质量与推荐主链的可核对验收。 |
| [pmx-workbench](<D:/app/pmx-workbench/pyproject.toml>) | 本地单人定量药理工作台，连接项目、资料、算法、分析和报告 | Python、FastAPI、SQLite、NumPy、SciPy | **当前为 v2，src/pmx 含多种计算模块；v1 独立归档**。下一步：为现有计算模块建立基准和复现记录，补当前版本入口说明。 |
| [resume](<D:/app/resume/README.md>) | 本地求职工作台：项目素材、岗位、简历改写、出稿评分和投递跟踪 | Python、本地 Web、DOCX 生成与评分 | **已有多模块产品和项目库扫描器，工作区有未提交改动**。下一步：核对项目素材证据、评分对应稿件与当前用户流程。 |
| [Kairos](<D:/app/Kairos/README.md>) | 知时 Android 日程应用，按到达时间倒推闹钟并辅助处理时间冲突 | Kotlin、Jetpack Compose、Python 转写服务 | **已有 Android 工程及服务端；非标准作息仍列为缺口**。下一步：核对真机闹钟可靠性与日程冲突闭环，明确下一期作息范围。 |
| [learn](<D:/app/learn/README.md>) | 学生、家长、教师三端的 K12 做题、知识追踪与错题学习系统 | Python、FastAPI、SQLAlchemy、Web 前端 | **已有三端与学习模块；README 中拍照 OCR 仍为模拟**。下一步：验证做题到作业批阅的真实链路，并落实 OCR 入口。 |
| [idea](<D:/app/idea/README.md>) | 日常对话采集、灵感保留、记忆树和主动召回的产品设计 | 设计文档、SQL 表结构草案 | **README 明确处于阶段 0 抽取质量验证**。下一步：用样本验证抽取与召回价值，明确与 Jws 记忆能力的产品分工。 |
| [sjz](<D:/app/sjz/.trae/documents/PRD.md>) | 川野电竞/三角洲游戏服务的用户、服务人员、管理端与小程序 | React、Express、Prisma、MySQL、微信小程序 | **已有前后端及支付接入材料；旧架构文档写 Supabase，现 Prisma 为 MySQL**。下一步：同步数据库架构，核对支付、订单、结算和角色权限闭环。 |

### 媒体与语音创作

| 目录与来源 | 定位 | 技术或形态 | 阶段与下一步 |
| --- | --- | --- | --- |
| [comfyui](<D:/app/comfyui/pyproject.toml>) | ComfyUI 上游引擎及自有脚本到视频导演台、分镜和资产工作流 | Python、PyTorch、ComfyUI、本地 Web | **上游环境与自有 web 导演台并存，存在定制改动**。下一步：分离上游升级基线与自有业务模块，验证一条完整导演台流程。 |
| [cut](<D:/app/cut/README.md>) | Delta Cut Studio，面向三角洲陪玩店录屏的自动剪辑和宣传短视频工作台 | Next.js、FastAPI、FFmpeg、ASR、ComfyUI 可选 | **已有前后端、部署脚本；根与前后端均未见 Git 元数据**。下一步：建立版本基线，用真实素材核对高光选择、复核和成片质量。 |
| [shortvideo](<D:/app/shortvideo/README.md>) | 选题到分镜再到 MP4 的代码画面短视频工坊 | Node.js、Express、Playwright、FFmpeg | **已有分镜生成、逐帧渲染和成片链路；画面由代码排版**。下一步：验收一个平台格式的完整成片与失败恢复。 |
| [bsq](<D:/app/bsq/.trae/documents/PRD.md>) | VOICEX 实时变声器，包含 DSP 音频处理与 RVC 推理接入 | React、TypeScript、Web Audio、Python、RVC | **有前端和 RVC 服务；根 README 仍是 Vite 模板，设计与现有后端需对齐**。下一步：明确实际推理路径，验证音频延迟与模型加载，并补产品说明。 |
| [novel](<D:/app/novel/README.md>) | 多 Agent 与知识图谱驱动的中文长篇小说创作工作室 | Python、FastAPI、Neo4j、MySQL 相关实现 | **已有创作、审校、事实回写等模块；目录链接到 E 盘**。下一步：核对当前工作室版本和事实回写、连续性审校闭环。 |
| [work](<D:/app/work/README-nodocker.md>) | 语音识别与声纹平台的 NVIDIA/昇腾适配和多种离线部署资料 | Python、FunASR、PyTorch、Ascend、Bash | **内含录音转文本、声纹平台及 new 下的多份工程**。下一步：确定主开发与交付目录，建立各平台适配和部署矩阵。 |
| [AWS](<D:/app/AWS/voiceprint-asr-platform-main/README.md>) | AWS PaaS 安装与部署集合，同时混放一份声纹/转写平台工程 | AWS PaaS、Java 平台包、Python、React | **包含安装包、部署应用、voiceprint 工程及无关软件目录**。下一步：分清低代码平台环境与声纹业务工程，并指定各自主目录。 |

### 游戏与规则引擎

| 目录与来源 | 定位 | 技术或形态 | 阶段与下一步 |
| --- | --- | --- | --- |
| [game](<D:/app/game/2DPrototype/README.md>) | 裂谷/拆站相关 2D、UE 白盒关卡和 Web3D 多套游戏原型 | Unreal Engine、C++、Web3D、JavaScript | **多条原型线和 2D 转向策划并存，策划仍有待定项**。下一步：指定当前主玩法与主工程，按单一可玩闭环安排开发。 |
| [xiuxian](<D:/app/xiuxian/README.md>) | 修仙挂机游戏，确定性数值结算与角色、地图、生产和战斗系统 | C++17、Vue、Three.js、Python | **有引擎、服务和客户端源码，包含较完整玩法说明**。下一步：核对存档恢复、数值一致性和主要玩法的真实可玩闭环。 |
| [Zombie_Infection](<D:/app/Zombie_Infection/deadzone/README.md>) | 感染禁区 DEADZONE，探索、基地经营、队伍战斗和人物 AI 游戏 | Unity、C#、Node.js 人物网关 | **主工程在 deadzone，已有 Git 和 Windows 构建；README 为阶段版本说明**。下一步：按当前阶段构建核对可玩路径、存档兼容和人物网关边界。 |
| [Destiny](<D:/app/Destiny/README.md>) | 紫微排盘、规则计分、可追溯解读与 OCR 输入的命理规则引擎 | Python、标准库 HTTP、OCR 可选 | **已有 CLI、HTTP、规则包及测试结构；历法输入范围有明确约束**。下一步：按现有规则口径核对输入、盘面与解释链，保持规则计算和模型解读职责清晰。 |

### 研究与方案资料

| 目录与来源 | 定位 | 技术或形态 | 阶段与下一步 |
| --- | --- | --- | --- |
| [3D-diffusion](<D:/app/3D-diffusion/notes/算法设计-02-形式化规格.md>) | 单/多照片的人体、服饰资产化与三维补全算法研究 | 算法规格、Python、GLB 渲染与推理脚本 | **已有形式化方案和少量研究脚本；旧会话摘录的空目录说法已过时**。下一步：完成最小样本的可重放实验，明确与 Vestra 的研究关联和实现接口。 |
| [Clora](<D:/app/Clora/README.md>) | 大脑模型、知识图谱记忆和可证伪的因果干预研究 | Python、PyTorch、实验协议、快照/干预模块 | **旧 v1 已归档；新线已有实验/干预代码，机制结论与评测仍需区分**。下一步：按当前协议建立对照与结果台账，同步仍写定题阶段的 README。 |
| [diffusion-LLM](<D:/app/diffusion-LLM/THEORY.md>) | 离散扩散解码顺序、掩码补全与多跳知识图谱问答研究 | 理论文档、实验协议、Python 分析 | **有修订理论、数据集分析和实验计划**。下一步：按最新协议完成受控对照，并保存可核对的结果。 |
| [AI-process](<D:/app/AI-process/notes/AI工艺-虚拟自动工厂-agent设计.md>) | 多智能体驱动的虚拟工厂、排产、运输、装配和质检设计 | Agent 架构、数字产线仿真设计 | **当前可见成果为两份架构/设计文档**。下一步：定义最小 PlantAdapter 和可回放场景，再进入实现。 |
| [内网大模型](<D:/app/内网大模型/notes/公司内网大模型部署方案-20261016.md>) | 公司内网模型、国产算力、推理引擎和 DSH 接入的部署方案 | 部署选型文档、国产算力方案 | **有调研方案；价格、性能和环境就绪均不能由文档直接认定**。下一步：核实实际硬件约束和部署目标，再制定实机压测计划。 |
| [roundtable](<D:/app/roundtable/notes/多大脑空间-架构编排-2026-10-18.md>) | 圆桌、多大脑空间和主管/流水线/辩论等多 Agent 编排设计 | 编排设计、研究笔记 | **该目录主要为设计和认知机制资料，未见独立应用入口**。下一步：将设计能力映射到实际运行时，明确需要落地的一种编排模式。 |
| [conflict-engine](<D:/app/conflict-engine/README.md>) | 跨文献断言归一、矛盾挖掘与证据裁决的独立引擎 | Python、零依赖核心设计 | **README 为 P1 骨架和 CLI，P2 后核心能力未开始**。下一步：先确认断言模型与验收样本，再实现首个可测试判定模块。 |
| [kmerge](<D:/app/kmerge/BRIEF.md>) | DSH 历史升级冲突处理、gitignore 合并与构建探针实验 | Git、Node.js、TypeScript | **主要为实验和历史任务简报，简报引用的旧 worktree 已不在 app 下**。下一步：整理可复用合并经验与探针，将旧执行任务保留为历史记录。 |
| [UsrfulTry](<D:/app/UsrfulTry/notes/低代码平台耦合-研究记录.md>) | AWS/EOS 低代码平台耦合、外部组件封装与部署验证研究 | Java 平台集成研究、探针和反编译资料 | **有研究记录及平台样例/探针目录**。下一步：把可复用接入结论同步到 zhjygl、企业 Harness 或 AWS 插件的正式说明。 |
| [interview](<D:/app/interview/README.md>) | 岗位分类、项目讲法、面试追问与笔试备考材料 | Markdown 资料 | **资料包，不是独立应用；与 resume 素材有关联**。下一步：跟随真实项目和简历更新证据与讲法。 |
| [fuxi](<D:/app/fuxi/软考中级-信息系统管理工程师/README.md>) | 软考信息系统管理工程师复习资料与练习资源 | Markdown、Anki/练习资料 | **现有内容是历史备考资料包**。下一步：明确复用范围，按实际需要更新资料版本。 |
| [提示词](<D:/app/提示词/快慢统一空间_共同进化提示词.md>) | 快慢统一空间与共同进化协议提示词 | Markdown 提示词 | **提示词和概念设计资产，未见独立执行程序**。下一步：为适用任务定义可观察的效果评估。 |
| [科研](<D:/app/科研>) | 科研工作区与技能配置占位 | Git、.agents/skills | **可见内容为项目/技能配置，未见独立业务资料或代码**。下一步：明确研究问题、项目入口和预期产物。 |
| [idea-archive](<D:/app/idea-archive>) | 按月份保存的旧点子与研究材料 | Markdown 归档 | **历史资料目录**。下一步：建立主题索引和与现有项目的关联。 |

### 运行环境与素材

| 目录与来源 | 定位 | 技术或形态 | 阶段与下一步 |
| --- | --- | --- | --- |
| [blender](<D:/app/blender>) | Blender 软件安装目录 | Blender 安装包 | **第三方运行环境**。下一步：作为三维相关工程的工具依赖记录版本。 |
| [neo4j](<D:/app/neo4j/notes/Neo4j工具-一项目一实例绑定表.md>) | 各项目 Neo4j 实例的启停工具与端口绑定总账 | Neo4j、启动脚本 | **基础设施工具和说明，不是新的业务产品**。下一步：维护实例到项目的绑定和当前图存储选型。 |
| [tool](<D:/app/tool>) | MySQL 8 等本机工具的安装与启停目录 | MySQL、批处理脚本 | **软件环境**。下一步：登记对应业务工程与实例配置入口。 |
| [Files](<D:/app/Files/ruoyi4.8.1/README.md>) | 便携 RuoYi/文件预览栈、WiFiDrop 和桌面右键菜单等工具集合 | Java、MySQL、Redis、Nginx、Python/Windows 工具 | **多个子工具混放，其中既有运行栈也有自有代码**。下一步：按子工具拆登记，记录启动入口与对应用途。 |
| [outputs](<D:/app/outputs>) | 三维头模、四视图与渲染等一次性输出 | GLB、PNG、JSON 产物 | **可见内容为 stylized-head-cc0 输出目录**。下一步：挂接来源工程、用途和产物版本。 |
| [wallpaper-themes](<D:/app/wallpaper-themes/README.md>) | DSH 壁纸与主题皮肤的集中索引库 | 壁纸、CSS 皮肤、JSON 索引 | **素材库，目录链接到 E 盘**。下一步：保持资源索引与使用方的对应关系。 |
| [plugin](<D:/app/plugin>) | 历史插件/typert 调试日志与探针输出 | 日志、文本探针 | **当前仅见三个日志/探针文件**。下一步：核对是否仍有诊断价值，再由用户决定归档处置。 |
| [新建文件夹](<D:/app/新建文件夹>) | 空目录 | 配置空壳 | **本次读取为空**。下一步：有明确用途时再登记项目。 |

## 项目管理 Agent 的使用方式

先将工程、研究、资料和环境按形态分别登记。每个工程维护主目录、目标、阶段、阻塞、下一步、验收条件与依赖；同源副本挂在对应项目下，保留交付版本身份。

| Agent | 优先处理的工作 |
| --- | --- |
| 资料收集 | 补齐各工程当前 README、启动入口、验收记录与来源。 |
| 信息分析 | 核对同源副本差异、文档与实现不一致处，以及跨项目复用关系。 |
| 算法撰写 | 根据具体任务进入 Graph、Vestra、pmx-workbench、Clora 或 diffusion-LLM，并绑定该项目的验证口径。 |
| 项目拆解 | 将每个产品的下一步拆成少量有依赖、有产物和验收条件的任务。 |

目录盘点已接入工作台「项目管理」：36 个开发工程和 14 个研究与资料项目可纳管，12 项环境与归档保留为参考。点击「同步项目盘点」补齐空目标和下一步；已有项目 ID、会话与人工安排保持原值，新项目为待安排。未按目录名自动生成完成率或工时。

## 数据与复查入口

- [机器可读项目目录](<D:/app/Jws/docs/app-project-catalog-20261201.json>)：62 项的分类、技术栈、阶段、下一步、来源和 Git 元数据。
- [原始结构与文档摘要快照](<D:/app/Jws/artifacts/project-inventory/20261201/inventory.json>)：基础扫描深度为项目内 3 层，排除依赖、模型、业务数据、缓存和构建产物，并对差异工程做了额外定向读取。
- `Clora`、`novel`、`wallpaper-themes` 分别链接到 `E:\fromD\app\` 下的同名目录，本次均可读取。
- 多个 Git 仓库在 2026-11-27 集中导入或同步，提交日期不能直接作为实际开发活跃度。Git 修改数量只覆盖跟踪文件。
- 此次没有执行其他项目的启动、部署、测试、清理或写入操作。
