# Jws 电脑端工作台方案（v6）

版本日期：2026-12-06

这份方案只面向电脑端 Jws 工作台，当前阶段不涉及鸿蒙端和手机端。整份文档独立成篇，所有规则、数据结构、界面布局和实施步骤都在本文件里写完整，不引用任何其他文档。

## 一、目标与全貌

Jws 电脑端工作台要做成的事很明确：你提出一个项目想法（比如开发一款叫 Zombie 的丧尸游戏，或者改进工作台自己），工作台能够自动把需求整理、市场拉人、写代码、构建测试和独立验收全部跑完。你作为看客只需动嘴沟通、看流程图、拍板定案，随后直接试玩验收，还能把整个研发和演示过程搬上抖音直播。

日常操作可以通过语音唤醒「天璇（Tianxuan）」直接指挥，也可以在电脑窗口里点选完成。

```mermaid
flowchart TB
  User["你（看客 / 导演 / 主播）\n不写配置、不看代码，喊「天璇」或点图拍板并验收"]
  Voice["天璇语音总控\n离线唤醒词「天璇」 / 本地 ASR / 直控指令 / TTS 打断 / 直播双音轨"]

  subgraph Base["全局五大底座"]
    Builder["0 号员工：Agent 开发工程师\n人话访谈 / 查重 / 权限封顶 / 配装备 / 试聊 / 返修升级"]
    Market["人才市场\n通用岗位简历，不含具体项目内容"]
    Armory["工具与外部触角装备库\n联网检索 / MCP / 本地技能，按只读与外部动作分级"]
    Models["模型体检中心与算力调度\n连通与费用红绿灯 / 主备降级 / 并发排队"]
    Assets["资源中心\n通用素材 + 文档版本迭代 (v1/v2/v3)\n领用时复制为项目独立副本"]
    Repos["本地仓库管理\n目录扫描 / 引擎体检 / 隔离分支 / 一键时光机回滚"]
    Armory -->|"装配能力"| Builder
    Builder -->|"上架与升级"| Market
  end

  subgraph ProjectSpace["独立项目空间（例如 Zombie 游戏 / Jws 工作台）"]
    Lead["项目主 Agent（每项目 1 个）\n唯一对话窗口，管需求、拉人、验收、汇报"]
    Context["项目独立资料包与 L1 共享记忆\n换任何 Agent 都读同一份项目记忆"]
    Workers["驻场专职 Agent 实例\n从市场拉入并注入项目资料后开工"]
    AutoEngine["工程自动化引擎\n算力排队 / 分支开发 / 测试自修 / 独立验收 / 打包交付"]
  end

  subgraph UI["Jws 电脑端界面 · 看客指挥台 & 抖音实况台"]
    Flows["开放式多 Flow 看板\n制作流 / 游戏·业务流 / 研究流 / 自定义流"]
    Feed["主 Agent 实时动作直播流\n拉人 / 喂资料 / 跑测 / 打回 / 交付"]
    Chat["唯一对话与拍板框\n含红色一键急停按钮"]
    Live["抖音直播实况台\n弹幕 CLI + OCR 兜底 / OBS 导播 CLI / 独立字幕窗"]
  end

  User <-->|"语音操控"| Voice
  Voice <-->|"直控或转发对话"| UI
  Voice -->|"呼叫造人"| Builder
  User <-->|"看图与拍板"| UI
  UI <--> Lead
  Lead <-->|"整理定案与读写独立资料"| Context
  Assets -->|"复制独立副本进项目"| Context
  Repos <-->|"挂载目录、隔离分支与回滚"| AutoEngine
  Lead <-->|"按需拉人或呼叫 0 号"| Market
  Market -->|"缺岗时创建"| Builder
  Lead -->|"派发节点任务"| Workers
  Context -->|"上岗挂载"| Workers
  Workers <-->|"自动构建、测试与验收"| AutoEngine
  Models -->|"调度、降级与并发限流"| AutoEngine
  AutoEngine -->|"写入独立文档与试玩包"| Context
  AutoEngine -->|"推送状态与直播事件"| UI
  Lead -->|"同步舞台与采纳弹幕建议"| Live
```

## 二、文件完全独立的铁律

以后在 Jws 里新建和修改的每一份文件，包括代码文件、文档、配置、模板和项目资料，都必须保持完全独立，不与任何其他文件建立关联，也不复用任何其他文件。

在文档和项目资料上，从资源中心领用任何模板、策划参考或美术音效到某个项目时，系统直接复制一份独立文件放进该项目目录，不在文件之间保留联动绑定。资源中心里的原件日后修改或删除，项目里已经领用的副本完全不受影响。

在代码编写上，后端每个业务模块、前端每个页面组件和各自用到的类型定义，都写成独立自包含的单文件。跨文件抽取公共工具函数、共享组件或跨文档跳转引用一律禁止，保证改动或删除任意一个文件都不会牵连别的文件。

## 三、全局五大底座

工作台全局维护五个互相独立的基础设施，不绑死在任何具体项目里。

### 1. 0 号员工：Agent 开发工程师

很多人不会写提示词，也不会配置工具权限和模型参数。系统自带一名「0 号员工（Agent 开发工程师）」，专门听人话造出新的 Agent。

你说想要一个懂 2D 动作游戏的策划，它先问两三个选择题，搞清楚沟通风格、输出要求和单次费用上限。开工前它会先搜一遍人才市场，撞岗位的优先建议在已有简历上直接升级，避免市场里堆出十几个重复的策划。接着它自动盘点电脑里已有的本地技能（`.agents/skills/`）、MCP 服务和联网工具，选好合适装备并生成标准简历。新 Agent 做好后，你可以先跟它试聊两轮做岗前测试，觉得啰嗦或不合胃口就让 0 号员工当场改好再上架。

如果某个 Agent 在项目里反复被验收官打回，项目主 Agent 会攒出一条升级建议。你点同意后就交给 0 号员工帮它升级，市场更新版本后，后续各项目拉入它都会使用新版能力。平台代码里还写死了按岗位类别封顶的权限校验：比如策划类和研究类岗位禁止改代码和动 Git，就算配置里多写了权限，保存时也会被校验器直接拦下。

### 2. 人才市场

人才市场存放所有通用岗位的简历，比如游戏策划、项目经理、前端开发、后端开发、游戏程序、研究员和独立验收官。

每份简历只写清楚这个人擅长什么、工作步骤是什么、允许用哪些工具、偏好哪个模型、单次预算上限是多少，里面绝不掺杂具体项目的路径或业务内容。每份简历还会写明入职资料清单，列清上岗前至少需要项目提供什么材料（比如游戏程序需要项目简介、仓库路径、构建命令和测试命令），材料不齐就不盲目派活。

### 3. 资源中心与文档迭代

资源中心存放跨项目通用的素材、文档模板、提示词规范和版本化文档（比如通用美术图、音效、字体、Shader、GDD/PRD 模板和调研参考）。

资源中心自带完整的文档迭代管理。用户或 Agent 每次修改文档都会生成新版本（`v1`、`v2`、`v3`），记下修改者、修改说明和关联步骤，绝不悄悄覆盖旧内容。看客能随时查看人话版的版本对比（比如新版改了哪三处），不满意可以把单份文档退回到任意历史版本。项目需要用到某份文档或素材时，直接从资源中心复制成项目里的独立副本。

### 4. 本地仓库管理

本地仓库管理是电脑上所有工程目录的大管家，也是看客不用懂 Git 就能安全回退的保障。

它可以一键扫描 `D:\app` 等工作目录，自动认出每个仓库用的引擎或技术栈（比如 Godot、Unity、Node.js、Python），在页面上用红黄绿灯标出当前分支、未提交改动和磁盘占用。新建像 `Zombie` 这样的项目时，可以一键初始化独立文件夹和本地 Git 仓库并绑定进项目。

自动化开发改代码时，本地仓库管理给当前任务节点开出独立的分支或 Worktree，防止并发改乱主线。每次独立验收通过后，系统自动打下一份可回退的快照。看客觉得这一版改歪了，点一下「退回上一版」就能还原，全程不用敲一行 Git 命令。推送代码到远程前，程序仍旧检查工作区是否干净，防止把无关文件误交上去。

### 5. 模型体检中心与工具装备库

模型体检中心统一监控本机配好的模型引擎（Codex、DeepSeek、Trae、Antigravity、本地 Ollama 等），用绿黄红灯展示连通状态、当日和累计费用以及余额预警。不同岗位可以设好主备切换规则，主引擎限流或报错时自动切到备用引擎继续跑。

电脑本机算力有限，重型构建和自动化开发任务由全局队列统一限流。电脑上同时最多跑 1 到 2 个重任务，其余任务自动排队并在界面上提示「排队等算力」，预览服务端口也由平台统一分配，防止多个项目抢端口或把电脑卡死。

工具装备库把联网搜索、网页与社媒读取、本地 Skills、MCP Server 和外部插件收拢在一起，分成「只读检索类」和「带外部动作类」。研究类的岗位可以放心拿只读检索工具查资料，涉及对外发信、删改文件和推送仓库的工具必须经过人工确认闸门，统一由 0 号员工在造人时按需装配。

## 四、项目内部运转

新建或打开任意项目时，项目里的一切都围着三部分运转：一个项目主 Agent、一套独立的项目资料与共享记忆、以及自由扩展的多张流程图。

### 1. 项目主 Agent：唯一的对话窗口

每个项目只配 1 个项目主 Agent。你不需要自己去市场里翻人，也不用同时跟七八个 AI 聊天，所有事都直接找它。它固定负责四件事：

第一件事是沟通整理需求，帮你开局。新建项目时，它用 3 分钟左右的选择题帮你定好项目基调、绑定本地仓库、顺手做一次本机环境体检（检查电脑里装了 Godot、Unity、Node 还是 Python，缺工具就直说或建议浏览器直接能跑的方案），然后铺出第一版流程图骨架。日常你想改玩法或加功能，也是和它聊定后由它输出方案文档。

第二件事是从人才市场拉人推进。它看着制作流程图里每个节点要干嘛，去市场里挑最对口的专职 Agent 拉进项目，把对应项目资料喂给对方派活。要是市场里刚好缺某种岗位，它会直接问你要不要叫 0 号员工现造一个。

第三件事是组织测试与独立验收。专职 Agent 交活后，主 Agent 拉起构建和测试命令，再叫上独立的验收官 Agent 对照定稿方案核查。没通过就自己拿着报错清单打回返工，不拿半成品烦你。

第四件事是人话汇报与交付。测试和验收都过了，主 Agent 把这轮改了什么、花了多少钱、试玩入口在哪整理成外行能看懂的简报，推到界面上请你验收拍板。

为了防止长项目聊了一两百轮后上下文爆炸、开始胡言乱语，主 Agent 采用「投影式大脑」机制。每到新阶段或对话轮数超过阈值，系统底层自动换开一个清爽的新会话，把项目共享记忆、当前生效的文档摘要、流程图现状和最近几条动作重新组装进去。你体感上还是同一个人，底层不会越聊越傻。

### 2. 项目独立资料包与 L1 共享记忆

项目里的资料区分 `draft`（草稿）、`active`（当前生效）和 `archived`（已归档）三种状态。上游聊定并确认的新方案，自动把旧方案标为归档并写入新版本，主 Agent 派活时只把当前生效、且与这个节点相关的那几份材料喂给专职 Agent，既省钱又不会让新旧方案打架。

切换 Agent 后能不能读到同一份记忆？完全可以。因为记忆绑在项目身上，不绑在某个 Agent 身上。

项目内部维护一份「L1 项目共享记忆」，存放在本项目自己的 `memory.json` 里，记着已经拍板的设定（比如 Zombie 采用 2D 俯视角和昼夜循环）、项目红线和踩过的坑。不管是从策划换成程序，还是半路把旧程序换成一个新模型程序，新人一进组立刻读到同一份 L1 记忆，不用你重新讲一遍背景。跨项目之间则完全隔离。为了防止多个专职 Agent 一起往里写把记忆写脏，专职 Agent 对 L1 只有只读权和提议权，只能由项目主 Agent 合并写入，新决定会直接覆盖旧决定。前端还会把 L1 记忆直接摊开给你看，发现 AI 记错了点一下就能删改。

单次任务的中间报错和推理草稿只在当次执行里消化，结束后由主 Agent 提炼成短结论写进 L1，不把废话带到下一轮。用户自己的长期通用偏好和跨项目避坑习惯，继续放在本机 Knowledge Brain（L3 个人全局记忆）里，所有项目按需读取。

### 3. 开放式多 Flow 看板

工作台绝不写死每个项目只能有几张流程图，也不限制流程图的类型。每个项目都有一个开放的 Flow 集合，顶部用标签页自由切换和新增。

一种是「可执行推进流」，比如项目制作 Workflow、研究 Flow（确定研究问题 → 多源抓取与竞品拆解 → 证据对比 → 沉淀避坑结论）、发布验证 Flow。每个节点都挂着负责的驻场 Agent、进度灯、重试次数和产物摘要。

另一种是「产品与逻辑蓝图流」，比如 Zombie 游戏的 Game Flow（进入游戏 → 白天搜刮 → 黄昏建防 → 夜晚尸潮 → 天亮结算或阵亡重开）、数值经济流、或者软件的架构数据流。这类图用来让看客一眼看懂产品本身怎么转，想改哪个环节直接点中那个节点，就能跟主 Agent 聊修改方案。

为了不让流程图跟实际开发脱节，改图和翻绿定死两条硬规则。主 Agent 改图只能发送增删改节点的增量指令，禁止每次把整张图 JSON 重写一遍。另外任何大模型都没有权力把可执行节点标为 `completed`（已完成），只有底层的自动化状态机在拿到「构建测试通过 + 独立验收官 PASS 报告」两样硬凭据后，才能把节点翻绿。

如果看客在项目做了一半时改了上游主意，状态机会把下游受影响的已完成节点自动标黄为 `stale`（待重评估），主 Agent 先用人话告诉你这处改动会波及哪几个模块、大概要重做多久，你确认后再往下跑，不会稀里糊涂推倒重来。

## 五、工程自动化与安全底线

当你在界面上点下「拍板确认方案」之后，后面的工程推进全部交给确定性的状态机自动运转：

```mermaid
stateDiagram-v2
  [*] --> Discussing: 提出新想法或修改方案
  Discussing --> PlanFrozen: 看客拍板确认方案
  PlanFrozen --> Hiring: 主 Agent 拆解节点并从市场拉人
  Hiring --> Queued: 检查环境与本机算力队列
  Queued --> Developing: 隔离分支 + 注入生效资料后开发
  Developing --> Verifying: 自动运行构建、单测与启动检查
  Verifying --> Developing: 报错日志自动回灌自修 (最多 3 轮)
  Verifying --> Reviewing: 自动检查通过，拉独立验收官审查
  Reviewing --> Developing: 验收打回，附带差距清单
  Reviewing --> Packaging: 独立验收通过 (状态机翻绿节点)
  Packaging --> AwaitingUser: 打时光机快照 + 生成试玩包与账单简报
  AwaitingUser --> Completed: 看客试玩验收通过
  AwaitingUser --> Discussing: 看客提出修改意见
  Developing --> CircuitBroken: 重试超限或费用超预算
  Verifying --> CircuitBroken: 重试超限或费用超预算
  CircuitBroken --> AwaitingUser: 熔断暂停，输出人话卡点报告
```

整套自动化守住五条不可绕过的底线：

1. 一份数据只有一个写者，项目状态、人才市场、资源中心与知识库各自按文件夹写盘，互不覆盖。
2. 外部网页、弹幕或导入材料先原样落盘保存，再去提取摘要，不凭空编造内容。
3. 工作台服务端与预览口只监听本机 `127.0.0.1`，不对外网开放。
4. 涉及删除文件、提交推送 Git 或对外发送消息的动作，模型只能出草稿或建议，必须人在页面上点确认后由程序直接执行。
5. 开发 Agent 自己说做好了不算完成，必须跑通测试并由独立进程里的验收官核对通过，才能交给看客验收。

同时前端给看客留足三样逃生保障。页面角落常驻红色的「一键急停」按钮，点下去立刻杀掉后台正在跑的子进程和模型请求、清理半截分支。项目顶栏常驻人话费用账单，实时显示今天和本项目累计花了多少钱。项目产出的一切代码、Markdown 文档和素材都原原本本留在你自己的项目文件夹里，脱离 Jws 照样能正常打开、编译和运行，没有任何私有格式锁定。

## 六、天璇语音总控与抖音直播实况台

### 1. 天璇（Tianxuan）语音唤醒与交互

为了让你不用一直敲键盘就能指挥开发、拍板和控场直播，工作台集成名为「天璇」的语音总控。

唤醒层常驻本机低功耗运行，支持本地离线监听唤醒词「天璇」（采用 `Sherpa-ONNX KWS` 或 `openWakeWord` 等本地方案，不产生云端唤醒费用），同时配有按住说话热键和直播防误唤醒锁。说话内容优先交给本地语音识别（`Sherpa-ONNX SenseVoice / Paraformer` 或本地 `Whisper`）快速转写中文及常见英文项目词，需要时可配云端识别兜底。

识别出的指令分两条路走。确定性的操作直接秒级执行，不经过大模型等待，例如「天璇，急停」「天璇，切到 Zombie 项目」「天璇，打开游戏 Flow」「天璇，切到试玩镜头」「天璇，暂停播报」。带语义的沟通直接转发给当前项目主 Agent、0 号员工或直播导播。

语音播报支持随时打断，主播开口说话或喊停时立刻消音。针对直播场景，声音分成两条独立音轨：私密指挥音轨只推给主播耳机，用来和你私下商量费用、方案和报错；公开直播音轨才推给直播间，用来播报项目进度和回答观众提问，避免直播漏音。

### 2. 抖音直播实况台与 CLI 工具方案

结合实际调研，抖音官方没有给个人开发者提供直播推流或自动发公屏消息的命令行工具，靠逆向脚本自动发公屏或抓取官方推流码存在明显的封号风险。因此 Jws 采用「只读采弹幕 + 本地实况舞台与字幕展示 + 官方合规开播」的做法。

弹幕采集采用双模式热切换。主模式挂载开源抖音弹幕 CLI 服务（优先选用 Go 语言编写、自带断线重连和 HTTP 接口的 `jwwsjlm/douyinLive`，或支持双核采集与 WebSocket/SSE 转发的 `ymstar/dyhub`）低延迟接收弹幕和礼物事件。一旦平台改版导致开源采集器短暂失效，界面一键切回本机窗口截图加 `Umi-OCR` 识别方案兜底，绝不冷场。

画面开播推荐使用官方「抖音直播伴侣」捕获 Jws 的实况舞台窗口和独立公开字幕窗口。如果账号已开通推流权限并使用 OBS 开播，工作台通过 `pschmitt/obs-cli`（或 `obs-cmd`）连接 `obs-websocket v5`，在项目进入试玩验收阶段时自动切换游戏演示画面，也支持用天璇语音直接切镜。

直播间弹幕里的好点子经过滤后只进入「观众建议草稿箱」，必须由你口头对天璇确认采纳或手动点击确认，才会转给项目主 Agent 评估修改，绝不允许弹幕直接驱动 AI 改代码。

## 七、数据结构与本地存储目录

后端与前端各自维护独立的类型定义文件，不跨文件共用，字段全部保持各自文件自包含。

### 1. 人才市场岗位定义（`AgentManifest`）

```ts
export interface AgentContextRequirement {
  key: string;             // 例如 'project_brief' | 'repo_path' | 'test_cmd'
  label: string;           // 展示给用户的中文名称
  required: boolean;
  description: string;
}

export interface AgentManifest {
  id: string;              // 唯一标识，例如 'agent-builder' | 'game-designer'
  version: string;         // 语义化版本，例如 '1.0.0'
  name: string;            // 岗位名称，例如 '游戏策划'
  category: 'meta' | 'lead' | 'design' | 'engineering' | 'qa' | 'research' | 'ops';
  avatar?: string;
  summary: string;         // 看客可读的一句话介绍
  systemPrompt: string;    // 通用工作方法与沟通风格，不含具体项目私货
  skills: string[];        // 装配的本地 skill 名称
  tools: string[];         // 装配的装备库工具白名单（受岗位上限校验）
  runtime: {
    preferredEngine: 'codex' | 'deepseek' | 'trae' | 'antigravity' | 'ollama' | 'auto';
    fallbackEngine?: 'codex' | 'deepseek' | 'trae' | 'antigravity' | 'ollama';
    maxBudgetUsd?: number;
    maxRetries?: number;
  };
  contextContract: AgentContextRequirement[];
  deliverables: Array<{
    type: 'markdown_doc' | 'code_diff' | 'flow_graph' | 'qa_report' | 'build_artifact';
    defaultDir?: string;
    description: string;
  }>;
  createdBy: 'system' | 'agent-builder' | 'user';
  updatedAt: number;
}
```

### 2. 项目资料与共享记忆（`ProjectSpace`）

从资源中心领用的素材或文档，直接复制成项目本地文件并记录独立副本路径和摘要，不保留和源文件的绑定关系。

```ts
export interface ProjectContextItem {
  id: string;
  kind: 'brief' | 'repo' | 'doc' | 'agent_rule' | 'flow' | 'artifact' | 'copied_asset';
  status: 'draft' | 'active' | 'archived';
  title: string;
  localPath: string;       // 本项目目录内的独立文件或文件夹路径
  originNote?: string;     // 仅记录来源说明文字，不建立文件关联
  summary: string;         // 本文件自带的独立摘要
  updatedAt: number;
}

export interface ProjectMemoryEntry {
  id: string;
  section: 'decision' | 'constraint' | 'lesson';
  content: string;         // 精简的一句话结论
  supersedesId?: string;   // 被替代的旧记忆编号
  writtenBy: 'project_lead' | 'user';
  updatedAt: number;
}

export interface ProjectRosterEntry {
  agentId: string;
  agentVersion: string;
  roleInProject: 'lead' | 'specialist' | 'reviewer';
  permission: 'read_only' | 'draft_only' | 'workspace_write';
  hiredAt: number;
  status: 'idle' | 'working' | 'waiting_input';
}

export interface ProjectSpace {
  projectId: string;
  name: string;
  domainType: 'game' | 'software' | 'research' | 'content' | 'other';
  workspacePath: string;
  leadAgentId: string;
  contextPack: ProjectContextItem[];
  sharedMemory: ProjectMemoryEntry[];
  roster: ProjectRosterEntry[];
  createdAt: number;
  updatedAt: number;
}
```

### 3. 开放式多 Flow 结构（`FlowGraph`）

```ts
export type FlowKind =
  | 'production_workflow'
  | 'research_flow'
  | 'game_flow'
  | 'product_flow'
  | 'architecture_flow'
  | (string & {});

export type FlowMode = 'executable' | 'blueprint';

export type FlowNodeStatus =
  | 'pending'
  | 'queued'
  | 'discussing'
  | 'running'
  | 'verifying'
  | 'reworking'
  | 'stale'
  | 'awaiting_user'
  | 'completed'
  | 'blocked';

export interface FlowNode {
  id: string;
  title: string;
  plainSummary: string;
  status?: FlowNodeStatus;
  assignedAgentId?: string;
  retryCount?: number;
  deliverableSummary?: string; // 节点内部自带的产物摘要和路径说明
  requiresUserGate?: boolean;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  kind?: 'normal' | 'branch' | 'rework';
}

export interface FlowGraph {
  id: string;
  projectId: string;
  kind: FlowKind;
  mode: FlowMode;
  title: string;
  isPrimary?: boolean;
  version: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  updatedBy: string;
  updatedAt: number;
}
```

### 4. 主 Agent 动作直播事件（`LeadActivityEvent`）

```ts
export type LeadActivityType =
  | 'requirement_updated'
  | 'flow_updated'
  | 'agent_hired'
  | 'builder_requested'
  | 'context_mounted'
  | 'task_dispatched'
  | 'auto_verify_result'
  | 'rework_triggered'
  | 'gate_requested'
  | 'circuit_broken'
  | 'milestone_delivered';

export interface LeadActivityEvent {
  id: string;
  projectId: string;
  timestamp: number;
  type: LeadActivityType;
  headline: string;
  plainDetail: string;
  actorAgentId: string;
  targetAgentId?: string;
  workflowNodeId?: string;
  technicalLogPath?: string; // 点击「展开技术细节」时查看的本机日志路径
}
```

### 5. 本地数据落盘目录

所有数据按职能分目录存放于 `hub/data/`，每个目录各自独立读写，互不交叉写入：

```text
hub/data/
├── talent-market/                    # 全局人才市场
│   ├── registry.json                 # 岗位索引
│   └── agents/                       # 每个 Agent 一份独立 JSON 文件
│       ├── agent-builder.json        # 0 号员工
│       └── <agent-id>.json
│
├── resource-center/                  # 全局资源中心与文档版本库
│   ├── catalog.json                  # 资源目录与标签索引
│   ├── revisions/                    # 每个文档独立存放 v1/v2/v3 历史版本
│   │   └── <docId>/
│   └── blobs/                        # 通用素材与模板文件
│
├── local-repos/                      # 本地仓库管理台账
│   ├── inventory.json                # 扫描到的仓库路径、引擎与绑定项目
│   └── checkpoints/                  # 看客级时光机快照索引
│       └── <repoId>.json
│
└── projects/                         # 各个项目的独立运行空间
    └── <projectId>/
        ├── space.json                # 资料包副本索引与花名册
        ├── memory.json               # L1 项目共享记忆
        ├── flows/                    # 开放式多 Flow 文件夹，每张图一个独立文件
        │   ├── index.json
        │   └── <flowId>.json
        ├── activity.jsonl            # 主 Agent 动作直播记录
        └── runs/                     # 每次自动化运行与验收报告
            └── <runId>.json
```

## 八、前端界面布局

工作台前端只保留清晰直观的三类全局页和一页项目看客指挥台，所有技术细节收进按需展开的抽屉里，每个页面文件各自独立编写，不跨页面复用组件。

### 1. 全局底座页面

人才市场页顶部放置醒目的「呼叫 0 号员工」按钮，点开侧边抽屉就能用大白话造新 Agent 并试聊上架；下方用岗位卡片网格展示已有 Agent、版本和在岗项目，点任何卡片都能找 0 号员工提修改意见。

资源中心页按素材类型和文档类型分类展示，支持预览和查看文档从 `v1` 到最新版的变更说明与一键回退；点「领用到项目」直接复制一份独立副本放进指定项目文件夹。

本地仓库管理页列出本机扫描到的所有工程目录、红黄绿健康灯、引擎类型和绑定项目，提供「一键建新库」「查看时光机快照与回滚」「提交推送确认」和模型/工具体检入口。

### 2. 项目看客指挥台

打开 `Zombie` 或 `Jws` 等任意项目，页面固定分成三块联动区域，顶栏挂着项目名称、今日/累计人话账单、L1 共享记忆查看入口、项目资料包入口和醒目的红色「一键急停」按钮：

```text
┌──────────────────────────────────────────────────────┬───────────────────────┐
│  项目：Zombie | 花费：¥2.4 | [记忆] [资料] [🔴 急停] │                       │
├──────────────────────────────────────────────────────┤   项目主 Agent 对话区  │
│  [制作主线] [游戏Flow] [竞品研究Flow] [数值Flow] [+]  │  （唯一沟通与拍板窗） │
│                                                      │                       │
│   开放式多 Flow 画布                                  │  • 提想法 / 看选择题   │
│   • 可执行流：节点亮进度灯、挂驻场头像、显示重试次数   │  • 确认方案拍板按钮    │
│   • 蓝图流：展示游戏/业务/架构逻辑，点中节点直接提要求 │  • 试玩验收 / 提反馈   │
│   • 上游改需求时下游受影响节点自动标黄                 │                       │
│                                                      │  [语音天璇 / 文字输入] │
├──────────────────────────────────────────────────────┴───────────────────────┤
│  主 Agent 实时动作直播流                                                      │
│  10:12 🤝 从市场拉入「游戏程序 Agent」，已复制 3 份生效文档进工作上下文         │
│  10:16 🧪 自动测试发现 1 处报错，已打回自修 (1/3)                              │
│  10:20 ✅ 独立验收通过，已打下时光机快照并生成试玩包 [一键试玩] [退回上一版]     │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3. 抖音实况舞台与字幕窗

保留并升级独立实况舞台窗口和独立公开字幕窗口，方便官方抖音直播伴侣或 OBS 直接捕获：舞台窗口实时同步展示当前项目的 Flow 推进图、主 Agent 动作直播和运行中的产品/游戏预览；字幕窗口只显示直播主题、选中回答的观众问题和公开回复，草稿与费用信息绝不露在观众画面里。

## 九、现有工作台模块处理清单

对照这个方案，对现有仓库代码做一次明确的边界划分。以后所有新建模块必须写成完全独立的文件，不再复用旧文件中的辅助函数或组件。

| 处置方式 | 现有模块路径 | 说明 |
| --- | --- | --- |
| 保留底座 | `desktop/main.cjs`、`desktop/preload.cjs`、`desktop/live-capture.cjs` | 保留桌面壳、窗口捕获能力，后续接入天璇语音常驻与抖音窗口桥接 |
| 保留底座 | `workbench/server/runners.ts`、`deepseek-agent.ts`、`trae-patch.ts` | 保留多引擎执行器和独立验收能力，作为自动化状态机调用的执行底座 |
| 保留底座 | `workbench/server/traffic.ts`、`workbench/server/git.ts` | 保留费用统计熔断与 Git 安全交付校验，接入项目账单和时光机管理 |
| 保留底座 | `workbench/server/live-interaction.ts`、`dev-stage.ts`、`LiveCodeStage.tsx`、`LiveAudience.tsx`、`LiveInteractionPanel.tsx` | 保留直播舞台、独立字幕窗和 OCR 弹幕互动，后续挂接开源弹幕 CLI 与 `obs-cli` |
| 保留底座 | `hub/src/brain/`、`workbench/server/brain-client.ts` | 保留作为跨项目 L3 个人全局记忆底座 |
| 拆成独立新文件 | `workbench/server/orchestrator.ts`、`domains/index.ts`、`data/kernel-home/.agent-presets/` | 去掉固定领域外壳，在工作台新建各自独立的人才市场、0 号员工、项目主 Agent 和自动化引擎文件 |
| 拆成独立新文件 | `workbench/server/project-catalog.ts`、`project-manager.ts`、`project-work-plan.ts`、`project-work-items.ts`、`project-milestones.ts` | 拆成独立的本地仓库管理文件、项目空间文件和开放多 Flow 文件 |
| 拆成独立新文件 | `workbench/server/workspace-assets.ts`、`documents.ts`、`agent-docs.ts` | 收拢成独立的资源中心与文档版本管理文件 |
| 拆成独立新文件 | `workbench/server/agent-plugins.ts`、`dsh-plugins.ts`、`plugin-market.ts`、`agent-tools.ts` | 消除两套插件入口并行，收拢为独立的工具装备库文件 |
| 拆成独立新文件 | `ProjectManagerView.tsx`、`ThreadWorkspace.tsx`、`DiffInspector.tsx`、`ExecutionDetails.tsx` | 前端重构为独立自包含的看客指挥台、多 Flow 画布和直播流页面；代码 Diff 与执行细节折叠在按需打开的面板里 |
| 移出主导航 | `hub/src/crypto/`、`hub/src/external/okx.ts`、`CryptoView.tsx` | 移出工作台主导航栏，不再占主线位置，日后有需要可作为普通研究项目挂入 |
| 停止使用 | `hub/src/runtime/` | 旧版硬编码五角色规则运行时由项目主 Agent 和可执行 Flow 彻底替代 |
| 冻结不管 | `mobile/`、`android/`、`hub/src/mobile/`、`hub/src/assistant/`、`hub/src/clipboard.ts`、`workbench/server/legacy.ts`、`LegacyVaultView.tsx`、`workbench/server/tuner.ts` | 当前阶段不管鸿蒙和手机端，保留目录不动或冻结；历史归档视图与旧调优模块不再继续扩展 |

## 十、五阶段落地计划与验收标准

每个阶段都做成独立可用的成果，按顺序推进完成后交付整套电脑端自动开发与抖音直播工作台。

### M1 · 全局底座与导航瘦身

建设人才市场、0 号员工、资源中心（含文档版本迭代）、本地仓库管理、模型与工具装备体检五个独立后端服务文件，并在前端同步上线对应独立页面，同时把旧的冗余入口从主导航移出。

验收标准：在页面上找 0 号员工用大白话聊出一个新 Agent 并试聊上架；在资源中心新建并迭代文档到 v2 再退回 v1；在本地仓库页扫描出本机工程目录的引擎类型与健康灯；模型体检面板正常亮出绿黄红灯。

### M2 · 项目主 Agent、共享记忆与多 Flow 看板

建设独立项目空间、L1 项目共享记忆（单写者写入与前端直接删改）、开放式多 Flow 增量 Patch 引擎，以及开局 3 分钟引导和本机环境体检；上线项目看客指挥台前端。

验收标准：以 `Zombie` 项目实测，从零建库引导开局，和主 Agent 聊出玩法文档和调研计划，界面上实时长出「制作主线」「Game Flow」「竞品研究 Flow」三张独立标签图，点中任意节点能直接提修改，切换不同 Agent 时能同时读到相同的 L1 共享记忆。

### M3 · 市场自动拉人与实时动作直播

打通项目主 Agent 按可执行 Flow 节点自动挑选市场人才、校验入职资料清单、从资源中心复制独立副本并切片喂给专职 Agent 的流程；市场缺人时主 Agent 发起呼叫 0 号员工；上游修改方案时自动把下游已完成节点标黄并提示评估。

验收标准：前端主 Agent 实时动作直播流清晰播报「整理需求 → 拉人 → 喂资料 → 派发 → 评估影响」，全程无需用户手动切换专职 Agent。

### M4 · 工程自动化交付

接入算力并发队列、动态预览端口、独立分支隔离、报错自动修复（上限 3 轮与预算熔断）、独立验收官审查（唯一有权把节点翻绿）、自动打时光机快照和看客交付简报，并在页面固定红色一键急停按钮。

验收标准：在一个真实小项目上完成一次「提出想法 → 拍板确认 → 自动排队开发并跑测自修 → 独立验收通过 → 看客直接打开试玩或点退回上一版」完整实测。

### M5 · 天璇语音总控与抖音直播实况台

落地本机离线唤醒词「天璇」、本机语音识别、确定性毫秒直控与语义转发双路由、可打断中文语音播报与私密/公开双音轨隔离；同时在直播台接入 `douyinLive` / `dyhub` 弹幕 CLI（保留 `Umi-OCR` 一键兜底）和 `obs-cli` 自动切镜。

验收标准：不开键盘只靠喊「天璇」完成切项目、改需求、急停和切镜头操作；开启抖音直播伴侣或 OBS 后，实况舞台与公开字幕窗正常运行，弹幕经主播口头确认后能安全进入主 Agent 流程，私密指挥语音不会漏进直播音轨。
