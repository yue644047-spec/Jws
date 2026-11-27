# JWS 个人总控目标架构

打开 [架构图](architecture.html)，或查看 [PNG](architecture.png) 和 [SVG](architecture.svg)。图沿用 JWS 桌面工作台的配色，展示期望的任务分流和文档交接方式。

- **简单任务**：JWS 识别目标，交给 DeepSeek，通过 JWS 已接入的工具完成；例如安排提醒后要核对实际创建结果。
- **复杂开发任务**：Antigravity 拆解并派工，DeepSeek 在工作台编码，Codex 独立审查和测试；不通过时以文档反馈给 DeepSeek，验收通过后推送到项目已有的 GitHub 上游。
- **重大开发任务**：相同的执行链路，加上 Codex 和 Antigravity 两个独立会话的验收。两份报告都应针对同一代码快照；任一不通过时返工，代码变更后重新验收。

JWS 是统一入口与状态管理者，项目目录、资料、事项跟进、币圈研究和手机提醒继续作为工作区。需求、派工、执行结果、返工意见和验收报告以文档交接；选择 Word 或 PDF 时当前保存的是提取文字，并非原文件的完整排版或图片。扫描版 PDF 需要先转换为文本。

**当前状态**：JWS 已有项目入口、需求文档读取、DeepSeek 工作台桥接、单总控与单份验收的推送约束。Antigravity CLI 已安装到本项目的 `artifacts/antigravity-cli`，真实短请求和流式协议已通过；完整模型协作尚未用真实项目验证。图中的自动分级、Antigravity 拆解后交给 Codex 验收的完整自动链路、双验收闸门，以及简单任务直接创建提醒的链路，仍是待实现和验证的目标。

`build.mjs` 手工设置图中位置，生成 HTML、SVG 和 2 倍分辨率 PNG；截图使用本机 Chrome 和现有 DeepSeek Harness 的 Playwright。已有工作区和用户数据不会因打开图而改变。
