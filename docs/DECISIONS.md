# 决策记录 — 插件仓库

记录本仓库内或主要影响本仓库的决定。跨仓库决定见工作区根 `DECISIONS.md`（不随本仓库分发）。

状态：`已接受` / `待定` / `已废弃` / `被替代`。用户明确确认的决定、以及用户授权开工后由工程实现确定并记录的技术决定才标为「已接受」；工程决定在日期后注明「工程决定，随用户授权开工」。

## 已接受

| 编号 | 日期 | 决定 | 状态 |
| --- | --- | --- | --- |
| [P-001](#p-001-仓库独立命名与可见性) | 2026-12-31 | 插件仓库独立创建，GitHub 仓库名 `Auiowu/dsh-plugin-relay`，public，默认分支 `main` | 已接受 |
| [P-002](#p-002-先文档后实现方案待用户确认) | 2026-12-31 | 先文档后实现；方案确认前只维护文档 | 被 P-004 替代 |
| [P-003](#p-003-仓库文档基线) | 2026-12-31 | 采用 README + AGENTS + CHANGELOG + docs/ 的文档骨架，过程资料留在工作区 Other | 已接受 |
| [P-004](#p-004-技术栈与局域网直连插件) | 2027-01-01 | TypeScript ESM + Node 24 + esbuild 单文件；DSH Host 插件；HTTPS/WSS 同端口局域网直连，无中继 | 已接受（工程决定，随用户授权开工） |
| [P-005](#p-005-配对tls-与本地控制安全模型) | 2027-01-01 | 自签 TLS + 指纹 pin；一次性配对码；设备令牌只存哈希、可撤销；仅回环本地辅助接口 + 本机口令 | 已接受（工程决定，随用户授权开工） |
| [P-006](#p-006-协议权威schema-与-fixtures) | 2027-01-01 | 协议 v1 权威在 `protocol/`；schema + fixtures + 校验脚本；先改契约再改实现 | 已接受（工程决定，随用户授权开工） |
| [P-007](#p-007-首版能力范围与诚实降级) | 2027-01-01 | 会话列表/快照/事件/消息/取消/设置/WS 流式；团队与并行上限不支持；审批不代批 | 已接受（工程决定，随用户授权开工） |
| [P-008](#p-008-并行分支独立评审ci-门禁与路径隐私) | 2027-01-01 | 模块分支 + PR + 独立评审 + Plugin CI 门禁；不自行合并；文档/提交不写本机路径 | 已接受（工程决定，随用户授权开工） |
| [P-009](#p-009-首版版本发布与未验证声明) | 2027-01-01 | 版本 0.1.0、private/UNLICENSED；初始决定为未发布/未安装/未真机验证；后续进展：preview.1/.2/.3 已发布，preview.2/preview.3 经用户授权安装并激活（preview.3 验证多网卡 `advertiseHost` 修复），真机完整验证与正式发布仍未完成；许可证/分发待定 | 已接受（工程决定，随用户授权开工） |

## 待定（不构成决定）

下列问题尚无结论，相关文档不得写成已定：

| 编号 | 待定问题 | 关联 |
| --- | --- | --- |
| P-108 | 后续配对入口的桌面 UI 形态（当前仅提供回环辅助接口与本机口令，无专用 DSH 设置页/插件 UI/二维码） | [`ARCHITECTURE.md`](ARCHITECTURE.md)、[`PLUGIN_DEV.md`](PLUGIN_DEV.md) |
| P-109 | 许可证与分发方式（npm / 插件市场 / GitHub Release 等） | README、工作区根 `PLAN.md` D6 |
| P-110 | 支持的 DSH 版本范围的实测确认（已声明 `engines.dsh: ^0.4.1-alpha.1`；preview.2/preview.3 已在 DSH Desktop 0.4.1-alpha.1 授权安装/激活，preview.3 验证多网卡选址，其他版本与更多能力待验证） | [`TESTING.md`](TESTING.md) |

---

## P-001 仓库独立，命名与可见性

- **日期**：2026-12-31
- **状态**：已接受
- **背景**：用户要求创建两个独立仓库并上传 GitHub，以便插件与手机 APP 分开演进。
- **决定**：插件作为独立仓库 `Auiowu/dsh-plugin-relay`（public，`main`）；本地目录 `dsh-plugin-relay/`。
- **理由**：两端技术栈、发布节奏和权限边界不同；独立仓库便于各自安装和授权。
- **影响**：应用代码不进本仓库；任何跨仓库改动需分别提交。

## P-002 先文档后实现，方案待用户确认

- **日期**：2026-12-31
- **状态**：被 [P-004](#p-004-技术栈与局域网直连插件) 替代（2027-01-01 用户确认方案并授权开工，进入正式制作阶段）
- **背景**：用户说明“先创建好仓库并上传，后面我再定怎么写插件”。
- **决定**：在用户明确确认方案前，本仓库只维护文档；不写插件代码、不创建插件包、不安装到 DSH。
- **理由**：避免在连接模型、MVP 范围、认证方式未定的情况下产生错误实现。
- **影响**：该阶段约束已被正式制作阶段的规则与 P-004–P-009 取代；本仓库现已包含协议、实现、测试与 CI。

## P-003 仓库文档基线

- **日期**：2026-12-31
- **状态**：已接受
- **背景**：用户要求在各仓库加入项目结构、AI 参与项目所需文档等 Markdown 文档，并在工作区根维护计划与 AGENTS。
- **决定**：本仓库包含 `README.md`、`AGENTS.md`、`CHANGELOG.md` 及 `docs/` 下的 AI 上手、项目结构、产品、架构、决策、路线图、贡献、安全、测试文档；调研、脚本和草稿放工作区 `Other/`，不随仓库分发。
- **理由**：让新加入的人和 AI 能快速知道“现在在哪、能做什么、去哪找决定、如何交付”。
- **影响**：结构或决定变化时同步更新对应文档；文档中未实现内容必须明确标出状态。

## P-004 技术栈与局域网直连插件

- **日期**：2027-01-01
- **状态**：已接受（工程决定，随用户授权开工）
- **背景**：用户于 2027-01-01 确认方案并授权开始制作插件与移动端 APP（Android 首发、局域网直连），不再采用中继或混合模型。
- **决定**：插件为 TypeScript ESM 的 DSH Host 插件，入口导出 `apply(ctx, config)`、`inject` 与 Schemastery `Config`；Node.js ≥ 24；测试用 Node 内置测试运行器（原生 TypeScript 类型擦除），构建用 esbuild 输出单文件 ESM `dist/index.js`（`ws`/`selfsigned` 打包，`@deepseek-ai/*` 与 Node 内置模块 external）；HTTPS 与 WSS 共用同一 TLS 端口，默认 `48765`，自签 EC P-256 证书持久化，客户端按叶子证书 SHA-256 指纹 pin；不做中继、公网穿透与明文回退。
- **理由**：局域网直连无需额外服务端与账号体系；单端口简化配对与防火墙配置；单文件 bundle 便于通过 `.tgz` 由 DSH 插件管理器安装；保持 `@deepseek-ai/*` external 以复用 DSH 提供的 schemastery 等。
- **影响**：`src/`、`scripts/build.mjs`、`package.json`、`cordis.patch.yml`、`.github/workflows/ci.yml`；手机端通过 `wss://<host>:<port>/v1/ws` 与 HTTPS 同端口访问。实现见 PR #3（合并提交 `5862e61`）。
- **相关文档**：[`ARCHITECTURE.md`](ARCHITECTURE.md)、[`PLUGIN_DEV.md`](PLUGIN_DEV.md)、[`PROTOCOL`](../protocol/README.md)。

## P-005 配对、TLS 与本地控制安全模型

- **日期**：2027-01-01
- **状态**：已接受（工程决定，随用户授权开工）
- **背景**：首版需要在局域网内安全地把 DSH 会话能力开放给已配对手机，且不能绕过 DSH 审批或把凭据明文落盘。
- **决定**：配对码仅由本机回环请求 `GET/POST /v1/local/pairing` 生成，每次轮换唯一有效码；码为 32 字节 CSPRNG base64url（43 字符），内存只保留加盐 SHA-256，TTL 60–300 秒默认 120 秒，5 次失败作废，来源 IP 每分钟最多 5 次尝试，所有码失败统一 `403 pairing_failed`；设备令牌为 `dsr1_` + 43 个 base64url 字符，服务端只存 SHA-256，可单独或全部撤销，撤销后 REST `401`、在线 WS 以 `4403` 关闭，持久化失败时撤销 fail-closed。`/v1/local/*` 仅当 socket 来源为回环、`Host` 为 `localhost`/`127.0.0.1`/`[::1]` 且带唯一正确的 `X-DSH-Relay-Local-Token` 时允许；口令由 CSPRNG 生成 32 字节 base64url 写入 `<dataDir>/local-control.secret`（0600），常量时间比较，不写日志、不在响应中返回，可用 `localControl:false` 关闭。证书缺失/损坏/过期时重新生成并吊销全部已配对设备。首版还固定：REST 请求体 ≤ 128 KiB、请求头 ≤ 16 KiB、WS 单帧 ≤ 2 MiB、`text` ≤ 16384 码点、已认证设备默认 300 req/min、并发 WS 默认 64。
- **理由**：用一次性短期码限制暴力与重放；令牌只存哈希降低落盘泄露影响；仅回环 + 本机口令把“生成配对码/管理设备”限制在电脑本机用户；自签 + pin 避免引入 CA 依赖并防止局域网 MITM。
- **影响**：`src/pairing.ts`、`src/local-control.ts`、`src/tls.ts`、`src/store/device-store.ts`、`src/server/http.ts`、`src/server/connection.ts`；协议见 [`protocol/v1.md`](../protocol/v1.md) §3、§7；安全状态见 [`SECURITY.md`](SECURITY.md)（自动化测试已验证项与真实环境未验证项分别标注）。

## P-006 协议权威、schema 与 fixtures

- **日期**：2027-01-01
- **状态**：已接受（工程决定，随用户授权开工）
- **背景**：两端独立实现需要单一可校验契约，避免各自维护导致偏差。
- **决定**：插件仓库 `protocol/` 是协议 v1 唯一权威：`v1.md`、`schema/v1/common.schema.json`、`rest.schema.json`、`ws.schema.json`、`fixtures/v1/`（28 valid + 5 invalid，含 `manifest.json`）与 `scripts/validate-fixtures.mjs`。协议版本号仍为 `1`，PR #2 的澄清未改字段名与结构。任何字段、枚举、接口、错误码、WS 帧或语义变化先在 `protocol/` 改契约并跑 `npm run validate`，再同步 `src/`、`test/` 与文档；App 仓库按版本 vendor 快照做契约测试，不另立权威。
- **理由**：机器可读契约与可执行 fixtures 能在两端独立校验请求、响应与事件，降低“文档与实现漂移”。
- **影响**：PR #1（`90e180d`；历史重写前为 `bb3ddc4`）定义初版，PR #2（`c773a9f`）澄清；插件 HTTP/WS 测试直接读取 `protocol/schema/v1/*.schema.json` 与 fixtures 做校验；协议校验输出 28/28 valid、5/5 invalid 通过。
- **相关文档**：[`protocol/README.md`](../protocol/README.md)、[`TESTING.md`](TESTING.md)。

## P-007 首版能力范围与诚实降级

- **日期**：2027-01-01
- **状态**：已接受（工程决定，随用户授权开工）
- **背景**：首版需要形成“配对 → 查看会话 → 发送/取消 → 设置”的真实闭环，同时对 DSH 没有稳定写 API 的能力不能伪造支持。
- **决定**：首版开放设备配对/注销、会话列表与状态、快照与历史事件、实时流式文本、向已有会话发送消息（`(sessionId, clientMessageId)` 幂等，`202`）、取消当前 turn、模型/推理等级等会话级设置、工作区与选项读取、仅回环的本机辅助接口。团队开关与团队人数/并行上限无 DSH 写 API：`team.supported=false`、`teamParallelLimit=false`，请求 true/非 null 返回 `409 not_supported`；审批与用户提问不调用审批接口、不代批，`awaiting_action` 时发送返回 `409 conflict`。不做附件/图片/语音、会话新建/删除/重命名、文件浏览、任意命令执行、通知推送、多用户、中继。模型设置经 `sessionController.resolveAgent(sessionId)` + `agent.model.select`，不调用会修改全局默认的 `sessionController.selectModel`。
- **理由**：聚焦可用闭环并保持与 DSH 权限/审批语义一致；对不支持的能力给出明确协议错误，而不是静默忽略或假装成功。
- **影响**：REST/WS 路由见 [`README.md`](../README.md) 与 [`PROTOCOL`](../protocol/v1.md)；降级细节与 DSH API 核对见 [`PLUGIN_DEV.md`](PLUGIN_DEV.md) §3–§4。

## P-008 并行分支、独立评审、CI 门禁与路径隐私

- **日期**：2027-01-01
- **状态**：已接受（工程决定，随用户授权开工）
- **背景**：多人/多子代理并行开发需要避免写入冲突、保证变更经过独立审查与可重复验证，并避免把本机信息写进公开仓库。
- **决定**：每个模块从最新 `main` 建独立分支（如 `feat/plugin-lan`、`docs/plugin-mvp`）并在仓库外 worktree 开发；只 `git add` 模块范围内文件；模块完成推送分支并向 `main` 提 PR，作者不得自行合并；每个 PR 必须经独立于作者的评审子代理审查，并由 `Plugin CI`（检查名 `Typecheck, test, build, pack (Node 24)`）通过后才可合并；`main` 受保护，不直接 push、不 force push、不绕过失败检查；CI 产出的 `.tgz` 作为 Actions 工件，不入库。文档、提交信息、PR 描述与截图中不写本机绝对路径、用户名、主机名或本机工具路径，统一使用仓库相对路径、GitHub 链接与占位符（`<repo>`、`<dataDir>`、`$DSH_HOME` 等）；提交使用 GitHub noreply 身份。
- **理由**：隔离写入范围、强制独立复核与可重复 CI 能降低回归和越权改动；路径与凭据脱敏避免公开仓库泄露个人信息。
- **影响**：PR #3 由 `feat/plugin-lan` 经 CI（run 53103215538）通过后合并为 `5862e61`；合并后 `main` 的 `Plugin CI`（run 53103531392）为绿。规则见 [`AGENTS.md`](../AGENTS.md) 与 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## P-009 首版版本、发布与未验证声明

- **日期**：2027-01-01
- **状态**：已接受（工程决定，随用户授权开工）
- **背景**：首版实现已合并，但尚未经过真实 DSH 运行时与真机验证，也未确定许可证/分发方式。
- **决定**：`package.json` 版本为 `0.1.0`、`private: true`、`license: UNLICENSED`；首版只在自动化测试、测试内真实 HTTPS/WSS 与 fake DSH 下验证，文档明确标注：未在真实 DSH 运行时（隔离 profile）加载/启用、未安装到用户现有 DSH profile、未发布到 npm 或插件市场、未与手机端真机端到端联调、真实模型目录/冷会话/长历史/慢消费者压测/多设备并发/Windows 文件权限均未验证。许可证与分发方式（工作区 D6）保持待定，不在未授权时安装或发布。
- **理由**：准确区分“代码与自动化测试已合并”和“真实环境已验证”；避免把未执行过的安装、发布或真机结论写成事实。
- **影响**：README、CHANGELOG、[`TESTING.md`](TESTING.md)、[`SECURITY.md`](SECURITY.md)、[`PLUGIN_DEV.md`](PLUGIN_DEV.md) §7；后续隔离 profile 联调与真机验证完成后，再按证据更新状态。
- **进展（2027-01-01）**：`v0.1.0-preview.1` 与 `v0.1.0-preview.2` 已作为 GitHub Pre-release 发布（preview.1 因 ESM 动态 require 导入问题作废）；经用户明确授权，`v0.1.0-preview.2` 已通过插件管理器安装到用户 DSH profile 并激活（applied、enabled、active；真实 ESM import/apply 与数据目录证书/本地口令生成通过）。`v0.1.0-preview.3`（含多网卡默认 `advertiseHost` 修复 PR #8）已于 2027-01-01 作为 GitHub Pre-release 发布（`Release Plugin` run `53111833591` success），并经用户授权通过 GitHub Release URL 安装到真实 DSH profile（plugin_manager applied、无 warnings；DSH 进程监听 `0.0.0.0:48765`）；已确认 `/v1/local/pairing` 返回的配对 URI host 为默认路由物理网卡地址（preview.2 曾误选虚拟网卡地址，修复生效）。真机只读联调已验证配对成功、真实任务列表 10+ 条、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰（使用 preview.2 临时指定可达 host）；修复版 APK + preview.3 最终真机复测、真机真实发送/取消/流式/长时运行、`ctx.effect` 真实清理、停用/卸载/升级清理、正式发布/上架与许可证分发仍按上文未验证/待定处理。

---

## 新增决策模板

```markdown
## P-XXX 标题

- **日期**：YYYY-MM-DD
- **状态**：待定 / 已接受 / 已废弃 / 被替代（写清被哪条替代）
- **背景**：为什么现在要决定
- **决定**：选了什么
- **理由**：为什么选它，放弃了哪些选项
- **影响**：影响哪些文件、行为、另一仓库或测试
- **相关文档**：链接
```
