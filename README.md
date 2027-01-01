# dsh-plugin-relay

> 让手机 APP 通过局域网连接远程电脑上的 DeepSeek Harness（DSH）的 Host 插件。

## 状态

- **阶段**：正式制作阶段。协议 v1 已合并（PR #1 初版、PR #2 澄清修订）；插件首版 `0.1.0` 已实现并合并到 `main`（PR #3，合并提交 `5862e61`）。
- **已验证（自动化与 CI）**：`typecheck` 通过；`npm test` 110/110 通过（8 个测试文件，使用 fake DSH / fake backend，并在测试内起真实 HTTPS/WSS 服务）；`npm run build` 成功生成单文件 ESM `dist/index.js`；`npm pack --dry-run` 为 10 个文件；协议契约 28/28 valid、5/5 invalid 校验通过；PR #3 的 `Plugin CI`（run 53103215538）与合并后 `main` 的 `Plugin CI`（run 53103531392）均为绿。
- **真实 DSH（preview）**：`v0.1.0-preview.1`/`.2`/`.3` 已作为 GitHub Pre-release 发布（preview.1 因 ESM 动态 require 导入问题作废）；用户授权后 `v0.1.0-preview.2` 已安装到其 DSH profile 并激活（插件管理器返回 applied、无 warnings；`list_plugins` 为 enabled=true、fiberPhase=active；数据目录已生成证书与本地口令，真实 ESM import/apply 通过）；`v0.1.0-preview.3`（含多网卡默认 `advertiseHost` 修复 PR #8）已作为 GitHub Pre-release 发布（Release Plugin 运行成功），并经用户授权通过 GitHub Release URL 安装到真实 DSH profile（plugin_manager applied、无 warnings；DSH 进程监听 `0.0.0.0:48765`），验证 `/v1/local/pairing` 返回的 host 为默认路由物理网卡地址（preview.2 曾误选虚拟网卡地址，修复生效）。**真机只读联调（进行中）**：真机已配对成功；真实任务列表 10+ 条、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染、团队不支持置灰已验证（只读；真机使用 preview.2 临时指定可达 host 完成配对）；修复版 APK + preview.3 的最终真机复测仍在进行中。**未验证 / 进行中**：真机上的真实发送、取消、流式、重连、撤销与长时运行未验证；真实 Cordis 下 `ctx.effect` 停用/卸载清理、Agent 事件实时流、可选服务注入、插件管理器 locale/详情/图标渲染未验证；真实 `v*` tag 触发草稿 Release 与正式发布/上架未完成。
- **待定**：许可证与分发方式（工作区决策 D6）。

## 能力与边界

首版（协议 v1，局域网直连）在代码中实现、并由自动化测试覆盖的能力：

- **传输**：HTTPS 与 WSS 共用一个 TLS 端口，默认 `48765`；自签 EC P-256 证书持久化，客户端按证书指纹 pin；不做中继、公网穿透或明文回退。
- **配对与设备**：一次性配对码（CSPRNG 32 字节、TTL 60–300 秒默认 120 秒、失败 5 次作废）；设备令牌 `dsr1_` + 43 个 base64url 字符，服务端只保存 SHA-256；设备可单独撤销或全部撤销。
- **REST**：`/v1/info`、`/v1/pair`、`/v1/me`、`/v1/unpair`、`/v1/options`、`/v1/workspaces`、`/v1/sessions`（分页/筛选）、`/v1/sessions/{id}/snapshot`、`/v1/sessions/{id}/events`、`POST /v1/sessions/{id}/messages`（幂等，`202`）、`/v1/sessions/{id}/cancel`、`/v1/sessions/{id}/settings` GET/PATCH。
- **WebSocket**：首帧 `hello`；订阅、按 `afterSeq` 回放、`delta` 流式文本、`resync_required`、应用层心跳、关闭码、慢消费者背压；单连接最多 16 个订阅、单次补发最多 500 条。
- **DSH 适配**：已按 DSH Desktop `0.4.1-alpha.1` 源码核对 `sessionController`、`sessionQuery`、`workspaceRegistry`、`modelController`、`agents` 等 Host API 的用法；每会话维护持久 relay 事件日志，保证协议 `seq` 连续、可重放；会话级模型/推理设置经 `resolveAgent` + `agent.model.select` 写入，不改用户全局默认模型。
- **本地辅助接口**：`/v1/local/pairing`、`/v1/local/devices`（GET/DELETE）仅在回环 socket + 回环 Host + 本机口令 `X-DSH-Relay-Local-Token` 下可用，用于获取配对 URI 与管理已配对设备。

首版明确不做 / 降级处理：

- 智能体团队开关、团队人数/并行上限：无对应 DSH 写 API，声明 `team.supported=false`；请求 `teamEnabled=true` 或非空 `teamMaxParallel` 返回 `409 not_supported`（详见 [`docs/PLUGIN_DEV.md`](docs/PLUGIN_DEV.md)）。
- 审批与用户提问：不代批、不自动应答；会话处于 `awaiting_action`（待审批/待回答）时发送消息返回 `409 conflict`，请在桌面端处理。
- 不提供：附件/图片/语音、会话新建/删除/重命名、文件浏览、任意命令执行、通知推送、多用户、中继/公网访问。
- 不绕过 DSH 权限与审批；不保存用户模型密钥或 DSH 主账户凭据。

## 快速开始（开发与自测）

需要 Node.js 24（协议校验脚本要求 Node ≥ 20）。在仓库根目录执行：

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run verify:bundle
npm pack --dry-run
```

`npm run verify:bundle` 会对构建产物做真实 ESM 导入、`apply`（假 ctx、临时端口/数据目录）与清理冒烟；`npm pack --dry-run` 会触发 `prepack` 构建并列出发布物（当前 10 个文件）；实际打包用 `npm pack`，生成 `dsh-plugin-relay-0.1.0.tgz`。协议契约校验：

```sh
cd protocol
npm ci
npm run validate
```

**安装到 DSH**：通过 DSH 插件管理器正式安装 `npm pack` 生成的 `.tgz` 或 GitHub Release 附件。2027-01-01 用户授权后，`v0.1.0-preview.2` 已安装到用户 DSH profile 并激活（preview.1 已作废）；`v0.1.0-preview.3`（含 ESM 导入修复 PR #7 与多网卡 `advertiseHost` 修复 PR #8）也已发布并经用户授权安装到真实 DSH，验证了 `/v1/local/pairing` 返回的配对 URI host 为默认路由物理网卡地址；真机完整端到端联调与其余运行时验证仍在进行中。不要手改 profile 的 `package.json` / `cordis.patch.yml`；任何安装/启用都需用户明确授权。

## 发布与草稿 Release

- 工作流：[`.github/workflows/release.yml`](.github/workflows/release.yml)，名称 `Release Plugin`；触发于 push 标签 `v*`（如 `v0.1.0`）与手动 `workflow_dispatch`。顶层权限 `contents: read`，仅 `release` job 申请 `contents: write`。
- `build` job（`Build, test and pack`）：`npm ci` → `npm run typecheck` → `npm test` → `npm run build` → `npm run verify:bundle` → `npm pack --pack-destination dist` → 解包校验 `dist/index.js` 一致并再次导入冒烟，随后上传 `dist/*.tgz` 为 Actions 工件 `dsh-plugin-relay-bundle`（保留 14 天）。
- `release` job（`Draft GitHub Release (tags only)`）：**仅**在 push `v*` tag 时运行；下载上述工件后，用 `gh release create <tag> dist/*.tgz --draft --generate-notes --title "dsh-plugin-relay <tag>"` 创建**草稿** GitHub Release；若同 tag 已存在 Release（草稿或已发布）则拒绝覆盖并失败。
- **手动 `workflow_dispatch` 或普通 push 只构建并上传 artifact，不创建 Release。** 工作流只创建草稿，不自动发布；无签名配置、无 npm 发布配置，是否/如何分发按 D6（待定）。
- **冒烟与未验证**：2027-01-01 在 `main` 手动 `workflow_dispatch` 的 `Release Plugin` run `53105863884` 为 success（`build` 成功、`release` job 为 `skipped`，未创建任何 Release）；同日普通 `main` push 的 `Plugin CI` run `53105800991` 为 success。真实 `v*` tag 触发草稿 Release 的路径**尚未实测**，不得写成已验证。

## 配置项

配置定义见 [`src/config.ts`](src/config.ts)（Schemastery），`cordis.patch.yml` 给出默认挂载配置：

| 配置项 | 类型 | 默认值 | 范围 / 说明 |
| --- | --- | --- | --- |
| `port` | number | `48765` | 1–65535；HTTPS 与 WSS 共用端口 |
| `bindHost` | string | `0.0.0.0` | 监听的 IPv4/IPv6 字面量；`0.0.0.0` 表示所有接口 |
| `serverName` | string | 空 | 展示给已配对设备的名称；空则取主机名（≤64 字符） |
| `advertiseHost` | string | 空 | 写入配对 URI 的 IP 字面量；空则通过 UDP `connect()` 默认路由探测选择主网卡地址（不实际发包），探测失败时按接口名排除虚拟/隧道网卡与 `169.254.*`、并把带数字后缀的重复适配器名排在后面，再按私有网段排序，最后退回 `127.0.0.1`；证书 SAN 仍包含所有本地 IPv4 |
| `pairingTtlSeconds` | number | `120` | 60–300；一次性配对码有效期（秒） |
| `allowPairing` | boolean | `true` | 是否允许回环用户生成配对码 |
| `localControl` | boolean | `true` | 是否启用仅回环的 `/v1/local/*` 配对与设备管理辅助接口；`false` 时全部 404 |
| `dataDir` | string | 空 | 插件数据目录；空则默认 `$DSH_HOME/data/dsh-plugin-relay` |
| `rateLimitPerMinute` | number | `300` | 10–100000；每设备每分钟已认证 REST 请求上限 |
| `maxConnections` | number | `64` | 1–1024；并发 WebSocket 连接上限 |

如果 `bindHost` 绑定到具体网卡而不是 `0.0.0.0` 或回环地址，回环辅助接口可能不可达；此时需改用默认绑定或自行从本机已配对设备路径操作。

## 获取配对 URI 与设备管理

插件不提供桌面 UI 或二维码；配对码只在本机回环请求 `GET/POST https://127.0.0.1:48765/v1/local/pairing` 时生成并轮换。请求必须同时带 `X-DSH-Relay-Protocol: 1` 与 `X-DSH-Relay-Local-Token: <secret>`，其中 secret 读取自 `<dataDir>/local-control.secret`（首次启动用 CSPRNG 生成 32 字节 base64url，0600 权限；不写日志、不在任何响应中返回）。完整步骤与原理解释见 [`docs/PLUGIN_DEV.md`](docs/PLUGIN_DEV.md) §5。

在运行 DSH 的电脑本机（PowerShell 7）：

```powershell
$data = Join-Path $env:DSH_HOME "data/dsh-plugin-relay"
$secret = (Get-Content (Join-Path $data "local-control.secret") -Raw).Trim()
$headers = @{ "X-DSH-Relay-Protocol" = "1"; "X-DSH-Relay-Local-Token" = $secret }
(Invoke-RestMethod -Method Get -Uri "https://127.0.0.1:48765/v1/local/pairing" -Headers $headers -SkipCertificateCheck).pairingUri
```

响应中的 `pairingUri` 形如 `dshrelay://pair?host=<ip>&port=<port>&fp=<sha256-hex>&code=<one-time-code>&v=1[&name=...]`；每次 GET 都会使旧码失效并轮换唯一有效配对码。`DELETE /v1/local/pairing` 撤销当前码；`GET /v1/local/devices` 列出设备、`DELETE /v1/local/devices/{id}` 撤销设备（撤销会以 `4403` 关闭该设备所有 WebSocket）。配对码、URI 与本地口令不写入日志或 `pairing.json`。

## 安全摘要

- **已验证（自动化测试）**：TLS 首启生成/持久化、损坏或过期时轮换并吊销全部设备；配对码熵/TTL/一次性/5 次失败作废、来源 IP 每分钟 5 次限流、所有码失败统一 `403 pairing_failed`；设备令牌只存 SHA-256、`unpair` 撤销后 REST `401` 且在线 WS 以 `4403` 关闭、持久化失败时撤销 fail-closed；本地控制口令保护 `/v1/local/*`（缺失/错误/非回环来源/非回环 Host 均拒绝）、`localControl:false` 关闭；REST 128 KiB、WS 单帧 2 MiB（超限 `1009`）、请求头 16 KiB、`text` ≤ 16384 码点、认证后每设备限流、并发连接上限；WS 首帧 5 秒超时 `4408`、空闲 45 秒 `4408`、版本不符 `4426`、非法 hello `1008`、重复违规/控制帧洪泛 `4429`、慢消费者有界队列；消息幂等（`(sessionId, clientMessageId)`，7 天保留；同键同文返回相同 `202`，不同文 `409`）；错误响应不回显输入或堆栈；测试断言日志与 `pairing.json`/`devices.json` 不含明文令牌、配对码或密钥。
- **未验证**：上述均为自动化测试与测试内自签 TLS 连接，不等于真机环境；真实 DSH 中已验证 preview.2/preview.3 的授权安装/激活、import/apply 与多网卡 `advertiseHost` 选址（配对 URI host 为默认路由物理网卡地址）；真机只读联调已验证配对成功、真实任务列表（10+ 条）、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰；真机真实发送/取消/流式/长时运行、证书轮换后的客户端行为、Windows ACL 继承下的文件权限、真实慢网络背压、多设备并发、停用/卸载清理与升级兼容均待验证。
- **计划/边界**：不绕过审批；不把任意命令执行或文件浏览开放给手机；真实 DSH 隔离 profile 联调后，才把对应运行时能力标为已验证。逐项状态见 [`docs/SECURITY.md`](docs/SECURITY.md)。

## 测试与 CI

- 本地：`npm run typecheck`、`npm test`（110 项 / 8 文件）、`npm run build`、`npm run verify:bundle`、`npm pack --dry-run`；协议：`cd protocol && npm run validate`。
- CI：[`.github/workflows/ci.yml`](.github/workflows/ci.yml)，工作流 `Plugin CI`，作业/检查名 `Typecheck, test, build, pack (Node 24)`；触发于 `pull_request`、推送 `main` 与 `workflow_dispatch`；步骤为 `npm ci` → typecheck → test → build → `npm run verify:bundle` → `npm pack --dry-run` → `npm pack --pack-destination dist` → 解包校验 tarball 内 `dist/index.js` 与构建产物一致并再次冒烟 → 上传 `dist/*.tgz` 为 `dsh-plugin-relay-bundle` 工件。
- 发布：[`.github/workflows/release.yml`](.github/workflows/release.yml)，工作流 `Release Plugin`；仅 push `v*` tag 时创建草稿 GitHub Release，手动 `workflow_dispatch` 或普通 push 只构建/上传 artifact，见上「发布与草稿 Release」。
- 证据与覆盖范围、未覆盖项见 [`docs/TESTING.md`](docs/TESTING.md)。

## 协议权威与手机端

- 协议 v1 的唯一权威在 [`protocol/`](protocol/)：规范 [`protocol/v1.md`](protocol/v1.md)、[`protocol/schema/v1/`](protocol/schema/v1/)、[`protocol/fixtures/v1/`](protocol/fixtures/v1/)（28 valid + 5 invalid）与校验脚本 [`protocol/scripts/validate-fixtures.mjs`](protocol/scripts/validate-fixtures.mjs)。流程见 [`protocol/README.md`](protocol/README.md)。
- 手机端（Android）仓库：[Auiowu/DSH-Relay](https://github.com/Auiowu/DSH-Relay)；App 按版本 vendor `protocol/` 的 schema 与 fixtures 做契约测试，不另立权威。

## 未验证与限制

- preview.2/preview.3 已在真实 DSH 中授权安装并激活（preview.2 确认 import/apply；preview.3 确认多网卡 `advertiseHost` 修复，配对 URI host 为默认路由物理网卡地址）；真机只读联调已验证配对成功、真实任务列表 10+ 条、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰（真机使用 preview.2 临时指定可达 host）；以下仍未验证：真机真实发送/取消/长时运行与修复版 APK + preview.3 最终复测、真实 Cordis 下 `ctx.effect` 清理与 Agent 事件实时流、可选服务注入、插件管理器 locale/详情/图标渲染。
- 未使用真实模型目录、冷会话 `resume`、真实审批/提问状态做联调；模型选项与设置行为仅按源码与 fake DSH 推断。
- 长历史/冷读性能、真实慢消费者压测、多设备并发、真机端到端、卸载残留清理、Windows 文件权限均未验证。
- preview.2/preview.3 已由用户授权安装到其 DSH profile 并激活；多网卡 `advertiseHost` 修复已随 preview.3 在真实 DSH 验证（配对 URI host 为默认路由物理网卡地址）；真机只读联调已验证配对、真实任务列表/会话历史/工具卡、模型与推理档渲染与团队不支持置灰；修复版 APK + preview.3 最终复测、真机真实发送/取消/长时运行、`ctx.effect` 真实清理与停用/卸载验证进行中；未正式发布/上架；许可证与分发方式待定。详见 [`docs/PLUGIN_DEV.md`](docs/PLUGIN_DEV.md) §7。

## 文档导航

| 想了解 | 先读 |
| --- | --- |
| AI / 协作者硬规则 | [`AGENTS.md`](AGENTS.md) |
| 新加入的 AI 如何快速接手 | [`docs/AI_ONBOARDING.md`](docs/AI_ONBOARDING.md) |
| 目录与文档结构 | [`docs/PROJECT_STRUCTURE.md`](docs/PROJECT_STRUCTURE.md) |
| 产品范围、已做/不做与待办 | [`docs/PRODUCT.md`](docs/PRODUCT.md) |
| 已实现架构与数据流 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| 决策记录（含已接受工程决定） | [`docs/DECISIONS.md`](docs/DECISIONS.md) |
| 里程碑与退出条件 | [`docs/ROADMAP.md`](docs/ROADMAP.md) |
| 实现细节、DSH API 与配对步骤 | [`docs/PLUGIN_DEV.md`](docs/PLUGIN_DEV.md) |
| 贡献与分支/PR 流程 | [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md) |
| 安全状态（已验证 / 未验证） | [`docs/SECURITY.md`](docs/SECURITY.md) |
| 测试命令、覆盖范围与证据 | [`docs/TESTING.md`](docs/TESTING.md) |
| 协议契约 | [`protocol/README.md`](protocol/README.md)、[`protocol/v1.md`](protocol/v1.md) |
| 变更记录 | [`CHANGELOG.md`](CHANGELOG.md) |

## 许可证

尚未选择许可证（待定，见工作区根 `PLAN.md` D6）。当前 `package.json` 为 `private: true`、`license: UNLICENSED`；在许可证确定前默认保留所有权利，不视为开源许可，也不发布到 npm 或插件市场。
