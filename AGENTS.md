# AGENTS.md — dsh-plugin-relay

本文件适用于 `dsh-plugin-relay` 仓库。工作区根目录的 `AGENTS.md` 与全局 `~/.dsh/AGENTS.md` 同时有效；发生冲突时，优先级为：用户当轮明确要求 > 全局规则 > 工作区根 `AGENTS.md` > 本文件。

## 先读什么

1. [`README.md`](README.md)
2. [`docs/AI_ONBOARDING.md`](docs/AI_ONBOARDING.md)
3. [`docs/DECISIONS.md`](docs/DECISIONS.md)
4. [`docs/PROJECT_STRUCTURE.md`](docs/PROJECT_STRUCTURE.md)
5. 涉及设计、实现或安全时再读 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)、[`docs/PRODUCT.md`](docs/PRODUCT.md)、[`docs/SECURITY.md`](docs/SECURITY.md)、[`docs/PLUGIN_DEV.md`](docs/PLUGIN_DEV.md)

## 子代理与任务分派（硬性要求）

- **不要自己直接做事。** 收到任务先分析、拆解成可独立验收的子任务，再分派给子代理或智能体团队执行；根代理负责拆解、分派、整合、复核与对用户负责。
- **按任务难易设置模型与思考强度。** 机械、范围明确的简单任务使用较低思考强度；涉及架构、安全、协议、跨仓库协调或复杂排障的任务使用较高思考强度；分派时明确所用模型与思考强度（或写明无法选择的实际可用选项）。
- **子代理数量不限。** 在不重叠的写入范围和可并行时尽量同时分派；有依赖的任务写清前置产物。每个任务说明包含目标、写入范围、必要上下文、验收标准，以及 `Timeline: tree=<id>; tasks=<ids>`。
- **返工先定位归属。** 出现问题或验收不通过时，先判断属于哪一部分、由哪个子代理负责，优先把修改派回原负责子代理，并附上具体失败证据与复核标准；不要默认自己重做或另起新代理覆盖。
- **复用子代理。** 子代理完成后不要丢弃；同一模块的后续修改、补充和返工优先通过消息继续交给原负责子代理，以复用上下文、提高缓存命中并节省预算。只有原代理不可用、确需全新独立视角或写入范围冲突时才新建子代理。

## 当前阶段与硬约束（正式制作阶段，2027-01-01 起）

- **正式制作阶段。** 协议 v1（PR #1、#2）与插件首版 0.1.0（PR #3）已合并到 `main`；`v0.1.0-preview.1`/`.2`/`.3` 已作为 GitHub Pre-release 发布（preview.1 因 ESM 导入问题作废）；用户授权后 `v0.1.0-preview.2` 已安装到用户 DSH profile 并激活（applied、enabled、active，真实 ESM import/apply 与数据目录生成通过），`v0.1.0-preview.3`（含多网卡 `advertiseHost` 修复）也已经用户授权安装到真实 DSH，并验证 `/v1/local/pairing` 返回的配对 URI host 为默认路由物理网卡地址；真机完整端到端联调、`ctx.effect` 真实清理、停用/卸载等仍未验证，正式发布与上架未完成；代码、测试与 CI 结果以仓库 PR、Actions 与源码为准，不编造测试结果、提交哈希或 PR 号。
- **未经用户授权，不得把插件安装或启用到用户现有 DSH profile，不得修改用户 profile 或配置。** 安装/启用只通过插件管理器等正式路径进行；不得提交密钥、令牌、`.env`、签名文件、`node_modules`、构建产物或本地绝对路径。
- **未验证项必须如实标注。** 自动化测试、测试内真实 HTTPS/WSS 与 fake DSH 已通过；真实 DSH 中已验证 preview.2 的授权安装/激活与 import/apply，以及 preview.3 的授权安装与多网卡 `advertiseHost` 修复（配对 URI host 为默认路由物理网卡地址）；真机只读联调已验证配对成功、真实任务列表（10+ 条）、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰；真机真实发送/取消/流式/长时运行与修复版 APK + preview.3 最终复测、真实 Cordis 下 `ctx.effect` 停用/卸载清理、Agent 事件实时流、可选服务、性能与多设备并发仍待验证/进行中；未正式发布或上架。状态词只用：`已确认`、`待定`、`提案`、`进行中`、`已完成`、`已验证`、`草案`、`计划`；决策用 `已接受` / `待定` / `已废弃` / `被替代`；安全用 `计划` / `进行中` / `已验证`。完整定义见工作区根 `docs/GLOSSARY.md`（不随本仓库分发）。
- **本仓库是独立 GitHub 仓库，文档应自包含。** 不用会失效的相对链接指向工作区根目录或其他子目录；引用工作区文档时写文档名，引用手机端时用 GitHub 链接。

## 开发命令（Node.js 24）

在仓库根目录用 npm 执行；所有命令都已在 2027-01-01 的 `main` 上实测：

- `npm ci` — 按 `package-lock.json` 安装开发依赖。
- `npm run typecheck` — `tsc --noEmit`。
- `npm test` — Node 内置测试运行器，直接运行 `test/*.test.ts`（Node 24 原生 TypeScript 类型擦除）；当前 8 个测试文件、110 项测试，全部通过。测试使用 fake backend 与 fake DSH，不需要真实 DSH、外网或用户 profile。
- `npm run build` — esbuild 生成单文件 ESM `dist/index.js`；`ws` 与 `selfsigned` 打包进产物，`@deepseek-ai/*` 与 Node 内置模块保持 external。
- `npm pack --dry-run` — 触发 `prepack` 构建并校验发布内容；当前 10 个文件，生成 `dsh-plugin-relay-0.1.0.tgz`。
- `npm run clean` — 清理 `dist/`。
- 协议契约：`cd protocol && npm ci && npm run validate`（Node ≥ 20）；当前 28/28 个 valid、5/5 个 invalid 通过。

提交前至少运行 `npm run typecheck` 与 `npm test`；改动构建、打包或发布物时再运行 `npm run build` 与 `npm pack --dry-run`。`node_modules/`、`dist/`、`*.tgz`、覆盖率与日志不入库。

## 分支、PR 与评审门禁

- 模块从最新 `main` 建独立分支与 worktree 开发（worktree 放在仓库外的临时工作区，不提交）；不在 `main` 或共享主工作树上直接开发。只 `git add` 本模块写入范围内的文件，禁止 `git add -A`。
- 完成后推送模块分支并向 `main` 提 PR；PR 描述写清改动摘要、验证命令与结果、未验证项及 `Timeline: tree=<id>; tasks=<ids>`，不写本机路径。
- 每个 PR 必须由独立于作者的评审子代理审查改动范围、规则符合性与测试/CI 证据，并经 `Plugin CI`（检查名 `Typecheck, test, build, pack (Node 24)`）通过后才能合并；作者不得自行合并自己的 PR。评审不通过时按「返工先定位归属」回派原负责子代理修改。
- `main` 受保护：不直接推 `main`，不 force push 共享分支，不绕过失败的 hook 或必需检查。CI 产出的 `.tgz` 作为 Actions 工件（`dsh-plugin-relay-bundle`）保留，不提交进仓库。
- 发布工作流 `.github/workflows/release.yml`（`Release Plugin`）只在 push `v*` tag 时创建**草稿** GitHub Release；`workflow_dispatch` 或普通 push 只构建 artifact、不创建 Release。该工作流只创建草稿、不自动化发布；任何发布流程/工作流改动需独立评审与 CI 通过，且真实 `v*` tag 触发路径未实测前不得写成已验证。

## 隐私与路径规则

- 文档、提交信息、PR 描述、测试与截图中不写本机绝对路径、用户名、主机名或本机工具路径。
- 用仓库相对路径、GitHub 链接与占位符：`<repo>`、`<dataDir>`、`$DSH_HOME`、`<secret>`、`127.0.0.1`、`example.com`。
- 数据目录统一写 `<dataDir>`（默认 `$DSH_HOME/data/dsh-plugin-relay`）；示例不写真实 secret、令牌、配对码或设备信息。

## DSH 插件相关规则（实现与维护时适用）

- 改任何 DSH 插件代码前，先加载 `dsh-doc` 技能，按当时本机安装的 DSH 版本查阅对应文档与源码，并用实时 `cordis_inspect` 核对服务、事件、配置与客户端 Slot；不凭记忆写 Cordis / DSH API，不硬编码本地化名称或猜测枚举。当前实现按 DSH Desktop 0.4.1-alpha.1 源码核对，声明 `engines.dsh: ^0.4.1-alpha.1`、`engines.node: >=24`；真实 DSH 中 `v0.1.0-preview.2`/`v0.1.0-preview.3` 已授权安装并激活（preview.2 确认 import/apply 通过；preview.3 确认多网卡 `advertiseHost` 修复，配对 URI host 为默认路由物理网卡地址），其余运行时行为（`ctx.effect` 清理、`agent/assistant-stream` 负载等）仍待联调确认。
- 安装、启用、禁用、移除插件只通过 `plugin_manager` 等正式路径并取得用户明确授权；不要手改用户 profile 的 `package.json` 或 `cordis.patch.yml`。
- 插件包标识不要使用或模仿 `@deepseek`、`@deepseek-ai`、`@deepseek-harness` 等官方标识；`locale/*.json`、`docs/DETAIL*.md`、图标与 `docs/preview.svg` 在交付前一并维护。
- 在 `apply` 内用 `ctx.effect` / `ctx.on` 等可清理的方式注册资源；卸载或停用插件时不留悬挂监听、定时器、端口、订阅或文件句柄。真实 DSH 下的清理行为仍待隔离 profile 联调确认。
- 记录实现时验证过的 DSH 版本与兼容声明，不声称未测试的兼容性。

## 工程约定

- 技术栈：TypeScript ESM + Node.js 24；测试用 `node --test`（原生类型擦除），构建用 esbuild 输出单文件 ESM；不随意引入测试框架或运行时依赖。
- 有新代码或命令变更时，同步 README、`docs/TESTING.md`、`docs/PLUGIN_DEV.md`，并实际执行后写入结果。
- 代码行为变化时同步更新 `docs/PROJECT_STRUCTURE.md`（新增目录/文件）、`docs/ARCHITECTURE.md`（结构或数据流变化）、`docs/DECISIONS.md`（方案变化）、`docs/SECURITY.md`（安全状态）与 `CHANGELOG.md`（用户可见变化）。
- 不引入未说明用途的依赖；新增依赖说明理由，并检查许可证与安全公告。
- 安全要求只能写在 [`docs/SECURITY.md`](docs/SECURITY.md)，按「已验证 / 进行中 / 计划 / 未验证」标注；实现并通过负向测试后才能标为「已验证」。
- 协议契约唯一权威是 `protocol/`：任何字段、枚举、接口、错误码、WS 帧或语义变化先改 `protocol/`（v1.md、schema、fixtures、校验脚本）并跑 `npm run validate`，再同步 `src/`、`test/` 与两端文档；不静默偏离。

## 安全红线

- 不提交或打印真实令牌、配对码、设备密钥、`.env`、签名文件、用户私有会话内容。
- 不提供绕过 DSH 权限与审批的“后门”能力；不把通用任意命令执行作为手机端接口。
- 不在日志中记录敏感载荷；调试信息脱敏。
- 不通过降低 TLS 校验、关闭认证或写死口令来让联调“先跑通”。
- 本地控制口令、设备令牌、配对码与配对 URI 只在允许的响应中出现；不写日志、不写入 `pairing.json`、不返回给已配对设备。

## 目录边界

- 只改本仓库文件；需要改手机端或工作区文档时，明确说明并单独处理，不在本仓库复制另一仓库的代码。
- 过程材料、一次性脚本、截图与 worktree 放仓库外的工作区临时目录，不放本仓库；稳定且属于交付物的资料才迁入本仓库文档。
- 不改 `.github/workflows/`、`protocol/`、`src/`、`test/` 来绕过评审或 CI 门禁；协议变更走 `protocol/` 提交流程，代码变更走独立分支与评审。

## Git 与交付约定

- 只 `git add` 本轮改动的文件，禁止 `git add -A`；每个模块在各自分支提交一次。
- 提交 message：首行 `<type>: <本轮目标>`，空行后分条写清哪个文件、改了什么、为什么。类型用 `docs` / `feat` / `fix` / `test` / `refactor` / `security` / `chore`。
- 不提交 `node_modules`、构建产物、缓存、日志、凭据或本地路径；提交身份使用 GitHub noreply 地址。
- 不绕过失败的 hook；不改写已推送的共享历史；分支推送与 PR 按「分支、PR 与评审门禁」执行。
- 收工前检查：文档/代码一致、测试证据真实、`git status` 只包含预期改动、没有敏感信息或本机路径。
