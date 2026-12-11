# Jws 总体架构实施计划与量化进度（Plan）

> 架构基准：[电脑端工作台工程架构方案（v0.7）](system-design-v0.7.md) ｜ 大版本路线图：[V1.0 路线图与物联网演进](roadmap-v1.0.md)
>
> **状态约定**：`[x]` 已完成且有测试/实测证据（计 100%）｜ `[~]` 部分落地/骨架已通但有缺口（计 50%）｜ `[ ]` 未开始（计 0%）｜ `[!]` 阻塞（计 0%）。  
> **量化刷新**：修改任务状态后运行 `pnpm run plan:sync` 自动重算下方总览表；每次新会话运行 `pnpm run plan` 即可一眼掌握全局进度。

<!-- PLAN-SUMMARY:START -->
## 总体架构量化总览（更新于 2026-12-11）

- **V1.0 总进度**：`█████████████████░░░` **82.6%**（加权 54.5 / 66；任务数：完成 26 / 部分 4 / 待办 4 / 阻塞 0，共 34 项）
- **仓库快照**：版本 `v0.7.0` ｜ 分支 `master` ｜ 未提交变更文件 `5` 个

| 阶段 / 验收模块 | 任务完成数 | 加权进度 | 完成率 |
| --- | --- | --- | --- |
| 阶段一 · v0.7 工程内核基线（Phase 1） | 6/6 | 13.0 / 13 | `██████████` **100.0%** |
| 阶段二 · v0.8 可靠性与安全加固（Phase 2） | 6/8 (+2部分) | 15.5 / 18 | `█████████░` **86.1%** |
| 阶段三 · v0.9 多 Agent、资产体系与工作台收编（Phase 3） | 6/6 | 15.0 / 15 | `██████████` **100.0%** |
| 阶段四 · V1.0 增强包、契约冻结与正式发布（Phase 4） | 2/6 | 4.0 / 12 | `███░░░░░░░` **33.3%** |
| 强制异常场景验收清单（V1.0 退出门槛） | 6/8 (+2部分) | 7.0 / 8 | `█████████░` **87.5%** |
| 远期规划 · v1.x 物联网演进（V1.0 封版后启动，不计入 V1.0 进度） *(远期)* | 0/2 | 0.0 / 6 | `░░░░░░░░░░` **0.0%** |
<!-- PLAN-SUMMARY:END -->

---

## 当前聚焦与下一步（Next Up）

1. **`P2-07` 与 `P2-08` 执行沙箱与网络/凭据加固**：补齐默认拒绝型 OS/容器沙箱、安装与测试阶段网络分离及 Windows 凭据存储，收口 Phase 2 安全护栏。
2. **`P4-03` 与 `P4-04` 天璇语音/直播真实引擎对接**：接入本地离线 KWS/ASR Worker 及合规核查后的弹幕采集通道。
3. **`P4-05` 与 `P4-06` 物联网契约冻结与 V1.0 封版**：冻结 Hub `/api/iot/*` 边界、补齐 `A-02` / `A-08` 异常验收并升版至 `1.0.0`。

---

## 阶段一 · v0.7 工程内核基线（Phase 1）

- [x] `P1-01` (w:3) SQLite 事务状态机与追加事件流 — `workbench/server/director-db.ts`、`workbench/shared/director.ts`
- [x] `P1-02` (w:3) 单节点纵向端到端主线（冻结→隔离→测试→只读验收→交付→急停恢复） — `workbench/server/director-engine.ts`、`workbench/test/director.test.ts`
- [x] `P1-03` (w:2) 受保护测试防篡改与最小工具网关（路径边界、日志脱敏、三灯分级、哈希校验） — `workbench/server/tool-gateway.ts`、`workbench/test/director.test.ts`
- [x] `P1-04` (w:2) 项目看客指挥台前端与实时动作流 — `workbench/frontend/src/components/DirectorView.tsx`
- [x] `P1-05` (w:2) Hub 独立硬件音频分片同步底座 — `hub/src/audio/`、`hub/test/audio.test.ts`、`scripts/audio-bridge/`
- [x] `P1-06` (w:1) 归档 `v0.7.0` 基线提交与版本 Tag（消除当前工作区未提交堆积） — `docs/PLAN.md`、`docs/roadmap-v1.0.md`

---

## 阶段二 · v0.8 可靠性与安全加固（Phase 2）

- [x] `P2-01` (w:3) 多节点 DAG 拓扑合并、增量回归测试与 `merge_conflict` 闸门 — `workbench/server/director-engine.ts`、`workbench/test/director-phase2.test.ts`
- [x] `P2-02` (w:2) 持久 Git 引用快照（`refs/jws/checkpoints/*`）、脏工作区安全回滚与 `accepted` 门控主干合并 — `workbench/server/director-git.ts`、`workbench/test/director-phase2.test.ts`
- [x] `P2-03` (w:2) SQLite 完整性启动校验、运行前/滚动热备份与防空库覆盖 — `workbench/server/director-db.ts`、`workbench/test/director-phase2.test.ts`
- [x] `P2-04` (w:2) 模型能力矩阵与兼容性降级校验 — `workbench/server/model-adapter.ts`、`workbench/test/director-phase2.test.ts`
- [x] `P2-05` (w:2) L1 历史追加记忆（`supersedesId` / 运行时注入）与 L3 跨项目默认隔离/显式授权 — `workbench/server/director-db.ts`、`workbench/test/director-phase2.test.ts`
- [x] `P2-06` (w:2) Flow 乐观锁（`baseVersion` + `opId`）、DAG 环检测、崩溃恢复与预算原子预占熔断 — `workbench/server/director-db.ts`、`workbench/test/director.test.ts`
- [~] `P2-07` (w:3) 默认拒绝式执行沙箱（低权限 OS/容器、进程与资源限额）与安装/测试阶段网络分离 — 当前仅落地岗位 `permissionCap` 策略与路径守卫（`workbench/server/tool-gateway.ts`），待补 OS/容器级隔离
- [~] `P2-08` (w:2) 系统凭据存储（Windows DPAPI / 凭据管理器）与超时未知副作用（`unknown_after_timeout`）外部状态核对重放 — 当前已落地密钥日志脱敏与超时状态标记，待补系统凭据库与外部核对重放器

---

## 阶段三 · v0.9 多 Agent、资产体系与工作台收编（Phase 3）

- [x] `P3-01` (w:3) 人才市场与 0 号员工（查重、代码级权限封顶、三步 Skill 补齐、试聊、升级） — `workbench/server/director-assets.ts`、`workbench/test/director-phase3.test.ts`
- [x] `P3-02` (w:2) 专业开发岗位 Skill 装备与执行期 `SKILL.md` 摘录注入 — `workbench/server/director-db.ts`、`workbench/test/director-phase3.test.ts`
- [x] `P3-03` (w:2) 资源中心版本化管理（`v1/v2/v3` 对比、回退）与实体复制哈希/许可证追溯 — `workbench/server/director-assets.ts`、`workbench/frontend/src/components/AssetHubView.tsx`
- [x] `P3-04` (w:2) 本地仓库全量扫描体检、引擎识别、旧项目接管与交付闭环归档 — `workbench/server/director-assets.ts`、`workbench/test/director-phase3.test.ts`
- [x] `P3-05` (w:3) 开放式多 Flow 看板画布与跨 Flow 上游变更 `stale` 级联评估 — `workbench/frontend/src/components/FlowCanvas.tsx`、`workbench/server/flow-planner.ts`、`workbench/test/director-phase3.test.ts`
- [x] `P3-06` (w:3) 前端主导航收编（收敛为核心工作台 + 增强与系统 6 项，移出币圈/旧收集/旧五角色协作/手机连接等 7 个旧硬编码入口并停用启动轮询） — `workbench/frontend/src/components/AppNavigation.tsx`、`workbench/frontend/src/App.tsx`

---

## 阶段四 · V1.0 增强包、契约冻结与正式发布（Phase 4）

- [x] `P4-01` (w:2) 天璇语音直控路由、防误唤醒锁、可打断双音轨播报队列与管理面板 — `workbench/server/voice-live-addon.ts`、`workbench/frontend/src/components/VoiceLiveAddonView.tsx`、`workbench/test/voice-live-addon.test.ts`
- [x] `P4-02` (w:2) 抖音实况台解耦底座（公网广播脱敏、弹幕建议草稿箱防注入、`obs-cli` 场景切换） — `workbench/server/voice-live-addon.ts`、`workbench/test/voice-live-addon.test.ts`
- [ ] `P4-03` (w:3) 真实离线唤醒词引擎（Sherpa-ONNX KWS / openWakeWord）与本地 ASR Worker（SenseVoice / faster-whisper）接入 — `workbench/server/voice-live-addon.ts`、`hub/src/audio/`
- [ ] `P4-04` (w:2) 抖音弹幕采集 CLI（`douyinLive` / `dyhub`）与 `Umi-OCR` 备用通道合规核查与接入 — `workbench/server/voice-live-addon.ts`
- [ ] `P4-05` (w:2) 物联网底层接入边界冻结（Hub `/api/iot/*` 预留接口、三灯审批物理控制映射文档化） — `hub/src/server.ts`、`docs/roadmap-v1.0.md`
- [ ] `P4-06` (w:1) 主仓与子包版本统一升级至 `1.0.0` 并通过全仓 `pnpm run verify` 正式封版 — `package.json`、`workbench/package.json`

---

## 强制异常场景验收清单（V1.0 退出门槛）

- [x] `A-01` (w:1) 进程崩溃恢复：覆盖非终态记录与 `unknown_after_timeout` 识别并保留 Worktree 续跑 — `workbench/test/director.test.ts`
- [~] `A-02` (w:1) 模型超时与重复回调：幂等去重已覆盖，待补超时未知副作用外部核对重放专项实测 — `workbench/test/director.test.ts`
- [x] `A-03` (w:1) 并发预算预占与熔断：超限拦截并转入 `needs_intervention` — `workbench/test/director.test.ts`
- [x] `A-04` (w:1) 脏工作区回滚保护：展示影响清单并写入 `refs/jws/safety/*` 保护未提交改动 — `workbench/test/director-phase2.test.ts`
- [x] `A-05` (w:1) 恶意文档提示词注入拦截与白名单脱敏 — `workbench/test/director-phase2.test.ts`、`workbench/test/voice-live-addon.test.ts`
- [x] `A-06` (w:1) 测试完整性保护与 `test_change` 审批闸门 — `workbench/test/director.test.ts`
- [x] `A-07` (w:1) 红色一键急停 2 秒内中止并完整保留现场 — `workbench/test/director.test.ts`
- [~] `A-08` (w:1) 资源、冲突与端口异常：`merge_conflict` 闸门已实测，待补预览端口占用自动改配与磁盘空间不足专项实测 — `workbench/test/director-phase2.test.ts`

---

## 远期规划 · v1.x 物联网演进（V1.0 封版后启动，不计入 V1.0 进度）

- [ ] `IOT-01` (w:3) 随身/桌面语音与感知硬件（树莓派 Zero 2 W 蓝牙拾音网关 / ESP32-S3 录音吊坠）
- [ ] `IOT-02` (w:3) 智能家居与环境联动（Home Assistant + MQTT Bridge + 情景自动化与红灯物理审批）

---

## 会话交接记录（Session Handoff Log）

| 日期 | 会话主题 | 推进项 | 验证口径 | 遗留风险 / 下步提示 |
| --- | --- | --- | --- | --- |
| 2026-12-07 | 建立总体架构量化 Plan 体系 | 盘点 v0.7~V1.0 代码现状，新建 `docs/PLAN.md` 与 `scripts/plan-status.mjs`，接入 `agent.md/Jws.md` 规则 | 见当次 `pnpm run verify` 与 `pnpm run plan:sync` 输出 | 工作区存在大量未提交改动，建议优先执行 `P1-06` 归档基线提交，再推进 `P3-06` 与 `P2-07` |
| 2026-12-09 | 归档 `v0.7.0` 基线提交（`P1-06`） | 将已验证的 Phase 1~4 底座、音频同步、架构文档与 Plan 体系归档提交并打 `v0.7.0` 标签；`.oil-ui/` 纳入 `.gitignore` | `pnpm run verify` 全绿通过、`pnpm run plan:sync` 零缺失路径 | 下一步推进 `P3-06`（主导航收编）与 `P2-07`（执行沙箱与网络分离） |
| 2026-12-11 | 多 Agent 分轨、本地项目 MCP 与前端收拢（`P3-06`） | 实现 Flow 去全栈化拆图与三轨协同执行、新增本地项目标准 stdio MCP Server 与全目录意图路由、修复交互问答倒错与旧计划残留、完成 `P3-06` 前端主导航收编（13 项收敛为 6 项核心入口）并更新中英文 README | 指挥台/MCP/插件单测全绿、前后端类型检查与 `build:frontend` 通过、`pnpm run plan:sync` 同步完成 | Phase 3 已 100% 收口；下一步推进 `P2-07`/`P2-08` 安全沙箱与凭据加固，以及 `P4-03` 天璇真离线语音引擎 |
