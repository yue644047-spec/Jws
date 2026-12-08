# 插件工厂与插件市场

Jws 的 Agent 通过同一个插件注册表调用工具。内置交互问答、任务计划、工作区文件与命令、项目搜索、网页读取、文档解析、Git 检查、项目验证、知识检索、插件工厂和 DSH 插件，共 11 类能力、16 个固定工具；DSH 插件工具由独立的 DeepSeek Harness 运行时按已安装组合包动态加入。知识检索复用启动时注入的 Hub 知识服务；共享服务不可用时会显示原因，不另建一份数据。本地精选市场复用同一注册表，只安装预设配置；DSH 插件市场则把完整的 DSH 组合包交给独立运行时加载。

## 在界面里使用

更新后重启工作台，进入「设置 → 插件市场」。上方是本地精选目录，提供文档检索、服务端与前端源码检索、测试用例检索、脚本与架构图册检索、网页与文档读取、前端类型检查、工作台/中枢/桌面端测试、全量验证和项目知识问答等预设。可以按分类筛选，或按名称、用途和标签搜索，一键安装或卸载。安装后的插件和自建插件一起出现在下方列表，可启用、停用、导出或删除；停用底层能力后，依赖它的市场插件同样不可调用。

「导入插件包 / 导出」用于迁移和分享插件配置。插件包是 JSON（`format: jws-plugin`、`version: 1`），只包含名称、用途、模板和预设参数，不含密钥或可执行代码。导入的插件按自建插件处理，不恢复市场来源；标识重复、越过工作区、与内置插件重名或脚本不合规的包会被拒绝。

本地精选市场不联网拉取远程注册表，也不安装第三方代码或 MCP 服务。所有条目复用下方五种模板和已有执行器，安装时仍走与自建插件相同的校验。需要安装真正的 DSH 组合包时，使用同页的「DSH 插件市场」。

下方列表可以查看内置和自建插件、启用或停用能力，以及删除自建插件。停用后，模型下一步收到的工具目录会移除对应工具，已经返回的工具调用也会重新检查开关。正在执行的命令或正在等待回答的问题不因开关变化自动取消；停止当前会话会取消等待。

点击「生成插件」，选择能力模板并填写名称、用途和预设范围。搜索插件可固定 `docs` 目录和 `**/*.md` 文件范围；验证插件可固定 `workbench/frontend` 目录和 `typecheck` 脚本。生成后立即注册，无需重启。预设中的目录始终相对于当前会话的工作区，不能越过项目边界。

也可以直接在自由会话或研发执行阶段交办：“生成一个只搜索 docs 内 Markdown 的资料插件，以后用它查项目说明”。Agent 可以调用 `create_plugin` 保存配置，下一步就能发现并调用新工具 `plugin_<标识>`。工厂目前提供项目搜索、网页读取、文档读取、项目检查和知识查询五种模板，复用已有执行器。Jws 原生的任意第三方 JavaScript 加载仍未实现；需要第三方 DSH 组合包时走下面的独立运行时。

配置保存在 `hub/data/studio/plugins.json`，不含模型密钥。采用临时文件加重命名保存，损坏时保留原文件并报错。最多保存 40 个自建插件。自建插件继承底层插件的开关和访问边界；例如停用「项目搜索」后，基于它生成的搜索插件也不可调用。

## DSH 插件运行时与市场

「设置 → 插件市场」下方的「DSH 插件市场」把 DeepSeek Harness 的插件机制完整接进工作台。Jws 不模拟 DSH 的运行时，而是启动一个独立的、由 Jws 管理的 DSH profile：

- profile 位于 `hub/data/studio/dsh-home/profiles/jws-plugins`，由 `JWS_DSH_HOME` 覆盖；DSH 安装目录默认取 Jws 同级的 `deepseek-harness`，由 `JWS_DSH_ROOT` 覆盖。
- 首次启动时写入 profile 清单、`cordis.yml`、`pnpm-workspace.yaml`、桥接插件 `jws-bridge.mjs` 和受控的 `cordis.patch.yml`。基础组合包为 `dsh-base`、`dsh-sdk-app` 和 `dsh-experimental-plugin-market-bundle`；索引源写入 `plugin-market.indexes`，并启用 `tool-plugin-market` 行。
- 桥接插件只监听 `127.0.0.1` 随机端口，要求每次启动生成的随机令牌，向 Jws 提供工具列表和工具执行两个接口。Jws 只把「基础工具基线之外」的插件工具暴露给 Agent，统一加 `dsh_` 前缀；停用「DSH 插件」或停止运行时，这些工具立即从模型目录移除。
- 运行时使用 `DSH_PERMISSION_MODE=danger-full-access`，DSH 的 `plugin_manager` 才能在没有交互审批通道时完成安装和启停。因此第三方插件代码会以当前 Windows 用户的完整权限运行，安装、启用和移除都在界面中要求显式确认。只安装你信任的索引和来源。
- 市场可以添加 http/https 索引 JSON；搜索走 DSH 的 `plugin_market` 工具，安装走 `plugin_manager`，官方可选组合包可直接启用或停用，第三方 npm/Git 组合包可安装和移除。安装后 Jws 自动重启运行时，让新组合包和工具生效。
- 运行时只有一个实例，工作目录固定为 Jws 根目录；只提供界面的 DSH 组合包能加载，但不会出现对应的 DSH Web 界面。索引详细介绍文档、版本更新和构建脚本批准尚未做成独立界面；安装结果显示待批准的构建脚本数量。

数据保存在 `hub/data/studio/dsh-market.json`（索引源和基础工具基线），采用临时文件加重命名保存；DSH profile 的依赖和组合包选择仍由 DSH 自己的 `package.json` 管理，不要手工编辑该 profile。接口为 `GET /api/studio/dsh`、`POST /api/studio/dsh/runtime`、`POST /api/studio/dsh/refresh`、`PUT /api/studio/dsh/indexes`、`GET /api/studio/dsh/market`、`POST /api/studio/dsh/bundle`、`POST /api/studio/dsh/install` 和 `POST /api/studio/dsh/remove`。

## 交互问答和计划

Agent 需要澄清需求时调用 `ask_user`。会话里出现问题、单选或多选选项，以及自由回答输入框。选项不会自动提交；只有点击「提交回答并继续」才会继续当前工具链。等待期间不会轮询调用模型，也不会把默认选项当作用户答案。回答会保留在会话记录里。

刷新页面后，待回答问题仍能从会话记录恢复。重复提交、其他会话的问题和停止后的迟到回答会被拒绝。服务进程重启会将未回答的问题标为中断，点击「继续执行」后核对现状并重新提问；不会重放旧问题的内存执行过程，也不会自动填入答案。

`update_plan` 把最多 12 个步骤显示在会话中，同时只能有一步进行中。它记录 Agent 报告的进度，不能代替测试和独立验收。

## 工具范围

| 插件 | 工具 | 执行范围 |
| --- | --- | --- |
| 交互问答 | `ask_user` | 当前会话，支持单选、多选、自由文字 |
| 任务计划 | `update_plan` | 当前会话的步骤和进度 |
| 工作区 | `list_dir`、`read_file`、`write_file`、`edit_file`、`run_command` | 文件访问限制在工作区；命令沿用本机进程权限 |
| 项目搜索 | `glob`、`grep` | 有数量和大小上限，跳过依赖、构建产物、凭据及符号链接 |
| 网页读取 | `fetch_url` | 公开 HTTPS 文本，逐跳检查重定向和 DNS，固定校验后的地址；最多 1 MB |
| 文档解析 | `read_document` | Markdown、TXT、JSON、CSV、Word、PDF；沿用 500 KB、PDF 100 页限制 |
| Git 检查 | `git_status`、`git_diff` | 当前目录的只读检查，差异排除敏感文件，不提交或推送 |
| 项目验证 | `run_tests` | 已有 test、typecheck、check、lint 及其子脚本；返回真实退出码 |
| 知识检索 | `search_knowledge` | 全局、当前领域与当前项目，不允许模型指定其他项目 |
| 插件工厂 | `create_plugin` | 生成并保存模板预设，注册可执行工具 |
| DSH 插件 | 运行时内第三方工具（`dsh_<名称>`） | 由独立 DSH profile 加载；插件代码以本机用户完整权限运行，工具工作目录为 Jws 根目录 |

Word/PDF 解析依赖项目已有的 `mammoth` 和 `pdfjs-dist`，缺失时会返回实际错误。扫描 PDF 的 OCR、Excel 解析、搜索引擎查询和登录网页读取不在本次工具范围。网页读取使用直接 HTTPS 连接，不继承系统代理；网络不可达时会明确报错。

文件工具复用工作区的敏感文件过滤和真实路径检查，包括新文件父目录的链接检查。`run_command` 和项目已有的检查脚本可以修改文件，因此文件工具的路径限制不构成操作系统沙箱。

## 扩展入口与验证

新增执行器在 `workbench/server/agent-tools.ts` 的 `builtinAgentTools` 中注册定义和实现；在 `agent-plugins.ts` 声明所属插件，并按需要扩充工厂模板。模型看到的工具定义和实际执行共用注册表，不再维护两套工具清单。会话交互由 `agent-interaction.ts` 管理，问答状态和计划通过原有线程持久化及 SSE 更新。

接口为 `GET/POST /api/studio/plugins`、`PATCH/DELETE /api/studio/plugins/:id`、`GET /api/studio/plugins/market`、`POST /api/studio/plugins/market/:id/install`、`GET /api/studio/plugins/:id/export`、`POST /api/studio/plugins/import`、上节列出的 DSH 接口，以及 `POST /api/studio/threads/:threadId/questions/:questionId/answer`，继承工作台宿主的本机访问和登录校验。市场目录写在 `workbench/server/plugin-market.ts`；安装状态只记录在 `plugins.json` 的 `source` 字段，不另建数据文件。DSH 运行时由 `workbench/server/dsh-plugins.ts` 管理。

```powershell
node --test workbench/test/plugins.test.ts workbench/test/dsh.test.ts
pnpm run test:workbench
pnpm exec tsc -p workbench/tsconfig.json
pnpm run typecheck:frontend
pnpm run build:frontend
```

测试使用本机假模型和隔离数据，核对插件生成后同一会话调用、市场安装与重复安装、导出导入、来源不跨包恢复、DSH profile 初始化、安装标识校验、DSH 工具转发与开关、索引源写入和未确认操作拒绝，以及问答等待与续跑、重复回答、取消、服务重启、文件边界、Git 范围和真实脚本退出码。DSH 真实运行时的启动、官方组合包启停和索引搜索另外按本机环境手动验收；单元测试不启动 DSH 进程。网页检查用受控 DNS 与响应，不能替代目标网站的实际网络验收。
