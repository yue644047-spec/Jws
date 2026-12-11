<div align="center">

# Jws (Jarvis)

**本地优先的个人 AI 第二大脑、多 Agent 工作台与手机自动采集系统**

自动从 Android / 鸿蒙手机采集通知、短信与灵感，归档到你常开的 Windows 电脑中形成私有 Markdown 知识库，并由本地多 Agent 协同处理跟进、行情与编码任务 —— **数据 100% 留在本机，零云端绑定。**

<p>
  <a href="./README.md">English</a> ·
  <a href="./README_ZH.md"><strong>简体中文</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#文档索引">文档索引</a>
</p>

<p>
  <a href="https://github.com/yue644047-spec/Jws/actions/workflows/verify.yml">
    <img src="https://github.com/yue644047-spec/Jws/actions/workflows/verify.yml/badge.svg" alt="CI Verify" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
  </a>
  <img src="https://img.shields.io/badge/Node.js-22%2B%20%7C%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Mobile-Android%20%26%20HarmonyOS%205-0A59F7" alt="Android & HarmonyOS" />
  <img src="https://img.shields.io/badge/Privacy-100%25%20Local--First-black" alt="Local-First" />
</p>

</div>

---

<p align="center">
  <img src="./diagrams/jws-overview/architecture.png" alt="Jws 个人总控架构图" width="100%" />
</p>

## 为什么做 Jws？

市面上的个人 AI 助手大多面临两难：要么把所有聊天记录、待办和隐私交给云端厂商，要么自己拼一堆重启就断的脆弱脚本。

**Jws** 把你常开的 Windows 电脑变成一台**完全属于自己的本地 Jarvis 中枢**，与手机端深度打通：

- **无感自动采集**：安卓与鸿蒙原生客户端自动监听授权通知、新短信、验证码与剪贴板（支持离线持久化队列与幂等补发），直接推送到本机电脑。
- **私有第二大脑**：所有原始记录保留为纯文本 Markdown 与本地结构化数据（`hub/data/`），支持接入本地 **Ollama** 离线分类整理。
- **可落地的本地多 Agent 协作**：自动识别承诺、日程与待办，关联既有资料生成草稿，支持 7×24 国际新闻与行情异动预警、加密手机推送与多模型协同研发。

---

## 核心特性

| 模块 | 核心能力 | 当前状态 |
| :--- | :--- | :--- |
| **个人 AI 工作台** | 基于 React 的桌面/Web 工作台，集成项目空间、多会话线程、知识库与全局问答，与 Hub 共用同一份本地知识大脑（`hub/data/brain/local-brain.json`）。 | 可用 |
| **手机端自动采集** | 原生 **Android**（Java，API 29+）与 **纯血鸿蒙 HarmonyOS 5**（ArkTS/ArkUI + C++，API 12）双端工程；支持屏幕采集、通知监听、新短信广播、验证码识别与离线队列。 | 安卓可用 / 鸿蒙核心就绪 |
| **加密手机提醒通道** | 一次加密配对、自动重连、离线保留提醒，并追踪 `待发送 → 手机系统已发布 → 已打开` 回执；电脑与手机共用静默时段与频率额度。 | 可用 |
| **事项跟进与多 Agent 运行时** | 从自然语言中提取责任人与截止时间；一条交办自动拆解给**统筹、工作、记忆、安排、执行**五个角色，对外动作严格登记待确认，重启可断点续跑。 | 可用 |
| **行情与国际事件 Agent** | 每 60 秒监控 OKX 公开行情（`BTC`/`ETH`/`ZEC`），每 5 分钟独立扫描 BBC/DW/半岛国际快讯并追踪 BLS/FOMC 日程，结合 DeepSeek 生成每日预测、异动预警与 7/30 天复盘。 | 可用 |
| **多 Agent 分轨指挥台** | 拆图与派岗自动去全栈化，按岗位权限分为**只读规划契约轨**、**隔离 Worktree 工程开发轨**与**独立只读验收轨**，上游交付契约自动传递给下游执行节点。 | 可用 |
| **本地项目 MCP 唤醒与意图路由** | 自动索引本地项目根目录（如 `D:\app`）下的专职项目、`AGENTS.md` 与专属技能；聊天时自动识别意图（如写简历、写标书、写公文、报销、模拟面试等）并唤醒对应本地项目隔离执行，同时提供零依赖标准 stdio MCP Server（`workbench/mcp/local-agents-mcp.mjs`）。 | 可用 |
| **多模型编码总控（可选）** | 支持需求规划、DeepSeek 编码与 Codex/Antigravity 独立验收的闭环工作流，带严格的 Git 变更归属与推送闸门。 | 可选扩展 |

---

## 快速开始

### 1. 30 秒零配置体验独立 Demo

无需配置手机端、API Key 或 Ollama，两条命令即可在本地体验完整的协作工作台与事项跟进流程：

```bash
git clone https://github.com/yue644047-spec/Jws.git
cd Jws
node scripts/start-demo.mjs
```

随后在浏览器打开 **`http://127.0.0.1:7790`**（协作页 `#work`）。  
演示数据独立保存在 `artifacts/jarvis-demo/`，不会发送系统提醒或修改剪贴板；按 `Ctrl+C` 即可停止。

### 2. 启动完整个人工作台

**环境要求**：Node.js `22+`（推荐 `24.14+`）与 `pnpm`（`11+`）。

```bash
pnpm install
pnpm start          # 生产模式：启动 Hub + 工作台服务 + 前端
# 或
pnpm dev            # 开发模式：带前端热更新
```

- **个人工作台**：默认监听 `127.0.0.1` 随机端口（启动日志输出 `__JWS_WORKBENCH_URL__`，也可用 `--port` 指定）。
- **本地接收 Hub**：默认监听 `127.0.0.1:7788`（健康检查 `/api/health`），首次启动自动生成 `hub/config.json` 与接收密钥 `token`。
- **轻量模式**：若只需独立运行 Hub 接收端（无第三方依赖），可直接执行 `.\Start-Hub.ps1` 或 `cd hub && npm start`。

> **纯离线 / 无模型模式**：将 `hub/config.json` 中的 `enableAi` 设为 `false`，即便本机未启动 Ollama，依然可以正常接收、归档 Markdown、规则分类并运行多 Agent 协作流。

### 3. 通过标准 MCP 唤醒本地项目 Agent

Jws 内置零外部依赖的标准 stdio MCP Server（`workbench/mcp/local-agents-mcp.mjs`），暴露 `list_local_agents`、`inspect_local_agent`、`run_local_agent_command` 与 `invoke_local_agent` 四个工具。除 Jws 工作台内置的自动意图路由外，任何支持 MCP 的客户端（Antigravity、Codex、Cursor、Claude 等）也可通过如下配置直接安全唤醒本地专职项目：

```json
{
  "mcpServers": {
    "jws-local-agents": {
      "command": "node",
      "args": ["<Jws目录>/workbench/mcp/local-agents-mcp.mjs"],
      "env": {
        "JWS_PROJECTS_ROOT": "D:\\app"
      }
    }
  }
}
```

---

## 系统架构

<p align="center">
  <img src="./diagrams/second-brain/architecture.png" alt="Jws 第二大脑架构图" width="100%" />
</p>

### 目录结构

```text
Jws/
├── hub/            # 本地接收中枢（7788 端口）、Markdown 归档、知识大脑、多 Agent 运行时、行情与宏观引擎
├── workbench/      # 个人工作台后端服务与 React 前端界面（项目空间、会话、知识库、全局问答）
├── desktop/        # Windows 桌面端外壳、托盘菜单与工作台宿主
├── android/        # 安卓原生采集与提醒客户端（Java，Android 10 / API 29+）
├── mobile/         # 纯血鸿蒙原生采集客户端（ArkTS/ArkUI + C++，HarmonyOS 5.0 API 12）
├── diagrams/       # 可交互 HTML/SVG/PNG 系统架构图与第二大脑功能图册
├── docs/           # 工程架构方案、协议规范、路线图与各专题模块说明
└── scripts/        # 独立演示脚本、自动化检查与工程工具
```

---

## 手机端工程

两端共用 `POST /api/items` 与基于 `(device, clientId)` 的持久化幂等确认机制，支持离线落盘队列与断网补发。

| 平台 | 工程目录 | 技术栈 | 构建方式 |
| :--- | :--- | :--- | :--- |
| **Android 原生** | [`android/`](./android/README.md) | Java，兼容 Android 10 / API 29+ | Android Studio 或根目录执行 `.\Build-Android.ps1`（产物 `artifacts/android/Jws-android-debug.apk`） |
| **鸿蒙原生** | [`mobile/`](./mobile/README.md) | ArkTS / ArkUI + C++，HarmonyOS 5.0 API 12 | 使用 DevEco Studio 打开 `mobile/` 配置签名并构建 HAP |

手机端接收地址填写局域网地址（如 `http://<电脑IP>:7788`）或已配置好的公网 HTTPS 入口（**不要**在末尾附加 `/api/items`）。

---

## 隐私与安全边界

- **100% 数据私有**：所有原始记录、归档文档、Agent 记忆与行情快照均保存在本地 `hub/data/`（默认已在 `.gitignore` 中排除）。
- **最小权限与零越权**：密钥仅保存在本地配置，日志绝不打印 Token；安卓端仅监听系统授权的新短信广播与通知，**不读取历史短信数据库**。
- **人类确认闸门**：多 Agent 生成的对外动作仅登记在待确认区，未经确认绝不自动对外发送。
- **防损坏保护**：核心状态采用原子写入与实例身份校验；本地数据文件异常时保留原文件并报错，不会以空状态覆盖。

---

## 验证与测试

执行与 GitHub Actions CI 一致的完整验证流水线：

```bash
pnpm run verify
```

或按模块分别运行：

```bash
pnpm run test:hub                   # Hub 接收、协作运行时、行情与币圈 Agent 测试
pnpm run test:workbench             # 工作台服务与宿主测试
pnpm run test:desktop               # 桌面端测试
pnpm run typecheck:frontend         # 前端 TypeScript 类型检查
node scripts/check-mobile.mjs       # 鸿蒙工程与队列静态校验
node scripts/test-android-core.mjs  # 安卓持久化文件队列与故障恢复测试（需 JDK 17/21）
```

---

## 文档索引

| 主题 | 文档链接 |
| :--- | :--- |
| 电脑端工程架构方案（v0.7） | [docs/system-design-v0.7.md](./docs/system-design-v0.7.md) |
| V1.0 路线图与物联网演进 | [docs/roadmap-v1.0.md](./docs/roadmap-v1.0.md) |
| 总体架构实施计划与进度 | [docs/PLAN.md](./docs/PLAN.md) |
| 可交互架构图与功能图册 | [diagrams/system-architecture/index.html](./diagrams/system-architecture/index.html) · [diagrams/second-brain/index.html](./diagrams/second-brain/index.html) |
| 个人工作台配置与安全边界 | [workbench/README.md](./workbench/README.md) |
| 多 Agent 协作运行时说明 | [docs/agent-runtime.md](./docs/agent-runtime.md) |
| 事项跟进工作台说明 | [docs/assistant-workflow.md](./docs/assistant-workflow.md) |
| 手机自动采集与双平台协议 | [docs/automatic-collection.md](./docs/automatic-collection.md) · [docs/mobile-platforms.md](./docs/mobile-platforms.md) · [docs/harmonyos-integration.md](./docs/harmonyos-integration.md) |
| 行情感知与币圈 Agent 说明 | [docs/external-market.md](./docs/external-market.md) · [docs/crypto-agent.md](./docs/crypto-agent.md) |

---

## 参与贡献与开源协议

欢迎通过 [Issue](https://github.com/yue644047-spec/Jws/issues) 反馈问题、提出建议或提交 Pull Request。

本项目基于 [MIT License](./LICENSE) 开源。

---

<div align="center">
  <strong>如果这个本地优先的个人 AI 中枢对你有启发，欢迎点个 Star 支持一下！</strong>
</div>
