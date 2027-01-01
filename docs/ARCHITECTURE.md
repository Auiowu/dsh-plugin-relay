# 架构说明 — 插件端

> 状态：**首版已实现并合并**（PR #3，`main` 合并提交 `5862e61`，版本 0.1.0；ESM 导入修复 PR #7、多网卡 `advertiseHost` 修复 PR #8 已合并）。本文描述合并时的代码结构。实现与协议已由自动化测试、测试内真实 HTTPS/WSS 与 fake DSH 验证；**用户授权后 `v0.1.0-preview.2` 与 `v0.1.0-preview.3` 已安装到其 DSH profile 并激活（preview.2 确认真实 import/apply；preview.3 确认多网卡 `advertiseHost` 修复：`/v1/local/pairing` 返回的配对 URI host 为默认路由物理网卡地址）；真机完整端到端联调、`ctx.effect` 真实清理与停用/卸载验证仍在进行中**。详细实现说明见 [`PLUGIN_DEV.md`](PLUGIN_DEV.md)，逐项安全状态见 [`SECURITY.md`](SECURITY.md)。
> 更新日期：2027-01-01

## 1. 位置与边界

```text
DSH Relay（Android APP，另一仓库 Auiowu/DSH-Relay）
        |  LAN：HTTPS + WSS 同一 TLS 端口（默认 48765）
        |  自签 EC P-256 证书 + 客户端指纹 pin；配对码换取 Bearer 设备令牌
        v
远程电脑 ┌──────────────────────────────────────────────────────────┐
        │ DSH 进程内：dsh-plugin-relay（Host 插件）                 │
        │   TLS 终止 → /v1 REST + /v1/ws + 仅回环 /v1/local/*       │
        │   RelayServer / Connection / DeviceStore / PairingManager │
        │   DshBackend（适配层）+ SessionHub + 持久 relay 事件日志  │
        │        |  Host API：sessionController / sessionQuery /    │
        │        |  workspaceRegistry / modelController / agents    │
        │ DeepSeek Harness：会话、工作区、模型、工具与审批         │
        └──────────────────────────────────────────────────────────┘
```

- 插件不承载手机 UI，不代理任意命令或文件读写；审批/用户提问仍由 DSH 与桌面端处理。
- 没有中继、公网穿透、mDNS/二维码或 TURN；配对 URI 由电脑本机通过回环辅助接口获取后手动交给手机。
- 手机端协议契约权威在 [`../protocol/`](../protocol/README.md)；App 按版本 vendor schema/fixtures 做契约测试。

## 2. 代码模块与职责

| 文件 / 目录 | 职责 |
| --- | --- |
| `src/index.ts` | DSH 插件入口：导出 `name`、`inject`、`Config`、`apply(ctx, config)`；注册 `agent/assistant-stream` 监听，用 `ctx.effect` 启动/停止 `RelayServer` 与 `DshBackend` |
| `src/config.ts` | Schemastery `Config` 与 `RelayConfig`（端口、绑定、配对 TTL、本地控制、数据目录、限流、连接上限等） |
| `src/version.ts` / `src/data-dir.ts` | 插件标识与版本；数据目录默认 `$DSH_HOME/data/dsh-plugin-relay`，服务器显示名默认主机名（≤64 字符） |
| `src/tls.ts` | 生成/加载自签 EC P-256 证书与私钥（`tls/cert.pem` 0644、`tls/key.pem` 0600），SAN 含 localhost、127.0.0.1、::1 与检测到的局域网 IPv4；指纹为叶子证书 DER 的 SHA-256；证书缺失/损坏/临近过期（24h 内）时轮换 |
| `src/pairing.ts` | 一次性配对码：32 字节 CSPRNG base64url、内存仅存加盐 SHA-256、TTL、5 次失败作废、成功原子消费；生成 `dshrelay://pair?...` URI |
| `src/local-control.ts` | 本机控制口令 `local-control.secret`：32 字节 CSPRNG base64url（43 字符）、原子写 0600、常量时间比较、缺失/格式错误时重新生成并告警 |
| `src/protocol.ts` / `src/errors.ts` | 协议 v1 线类型、错误码→HTTP 状态映射、限额与关闭码常量；`ProtocolError` / `BackendError` → 统一错误体 |
| `src/backend.ts` | 与 DSH 解耦的 `RelayBackend` 接口（REST/WS 层只依赖该接口，测试使用 fake backend） |
| `src/server/http.ts` | `node:https` + `ws` 服务器：协议版本头、Bearer 认证、路由、媒体类型/体积校验、限流、统一错误、仅回环 `/v1/local/*` 辅助接口、WS upgrade |
| `src/server/connection.ts` | 单条 WS 连接状态机：hello 首帧、订阅/回放、delta、心跳/空闲、慢消费者背压、关闭码 |
| `src/server/validate.ts` / `rate-limit.ts` | 请求体、查询参数、分页游标、WS 帧校验；按 IP / 设备滑动窗口限流 |
| `src/store/device-store.ts` | `devices.json`：仅存令牌 SHA-256 与设备元数据；原子写 0600；撤销/全部撤销在持久化失败时回滚（fail-closed） |
| `src/store/idempotency-store.ts` | `idempotency.json`：`(sessionId, clientMessageId)` → 已受理消息（文本、messageId、seq），保留 7 天 |
| `src/settings.ts` | PATCH settings 的纯解析：同模型保留推理、换模型取新默认、不支持推理/团队返回 `not_supported` 等 |
| `src/relay/dsh-backend.ts` | DSH 适配层：会话列表/快照/事件/发送/取消/设置/选项/工作区；`SessionHub` 管理订阅与导入 |
| `src/relay/mapper.ts` | DSH 事件 → 协议持久事件映射；用户消息去重、助手消息 `a_<turn>_<step>` 对齐、工具/turn/session 映射 |
| `src/relay/event-store.ts` | 每会话持久 relay 事件日志（JSONL，含导入游标），保证协议 `seq` 从 1 连续、跨重启稳定、可回放 |
| `src/relay/hub.ts` | 每个会话的 live 导入：`readSession` 补齐 + `observeEvent` 实时事件 + `observeState` 状态；多连接共享 |
| `src/relay/dsh-types.ts` | 适配层用到的 DSH Host API 最小结构化类型（按 DSH 0.4.1-alpha.1 源码核对） |
| `src/util.ts` | 日志接口、互斥队列、CSPRNG token、SHA-256、常量时间比较、码点截断等 |
| `scripts/build.mjs` / `clean.mjs` | esbuild 单文件 ESM 构建（生成 `dist/index.js`）；清理构建产物 |
| `test/*.test.ts` | 8 个测试文件、110 项测试：配对、TLS（含默认路由/回退选地址）、HTTP、WS、连接状态机、适配事件、设置、DSH 后端 |

## 3. 协议、事件流与持久日志

- **传输**：所有 `/v1` 请求（含 `/v1/info`、`/v1/pair` 与 WS upgrade）必须带 `X-DSH-Relay-Protocol: 1`；缺失/重复/错误 → `426 version_unsupported`。REST 为 HTTPS JSON；WS 为 `wss://<host>:<port>/v1/ws`，认证只看 `Authorization: Bearer <token>`，URL/query 中的 token 永不读取。
- **事件 seq**：协议 `seq` 是插件为每个会话维护的持久 relay 事件日志中从 1 开始的连续位置，不是 DSH 原始 seq。DSH 事件 seq 从 0 开始且存在大量不映射协议事件的类型；适配层消费其 seq 但不产生协议事件，因此不会造成协议 `seq` 空洞。relay 日志位于 `<dataDir>/events/<sha256(sessionId).slice(0,32)>.jsonl`，每行 `{d,e}`（`d` 为 DSH seq 或合成事件 `null`）；导入游标与 `{"cursor":N}` 标记一并持久化，重启后继续；损坏日志移开并由 DSH 日志重建。
- **消息幂等**：`POST /v1/sessions/{id}/messages` 以 `(sessionId, clientMessageId)` 为键；在调用 `sessionController.prompt({requestId: clientMessageId, mode: "queue", content: [...]})` 之前登记 in-flight reservation，使 DSH 在 `prompt()` 返回前推送的原生 `user/message` 被跳过；成功后复用已导入的同 `clientMessageId` 用户消息或合成 `u_<clientMessageId>`，返回 `202` 的 `messageId`/`seq` 与事件流一致；重复同文返回相同 `202`，不同文 `409 conflict`；并发首请求共享结果；`pendingInput` 含审批/提问时直接 `409 conflict`。
- **流式**：监听 Cordis `agent/assistant-stream`（`{agent, frame}`，`agent.id` 即 sessionId）；`chunk.type === "text-delta"` 转协议 `delta{turnId: "turn_<n>", messageId: "a_<turn>_<step>", delta}`；`reasoning-delta` 与其他 chunk 丢弃；`end` 清除活动尝试。助手最终消息由持久 `assistant/message` 映射，`messageId = "a_<turn>_<step>"` 与 delta 对齐，`interrupted: true` → `status=cancelled`；落定文本只以持久事件为准，delta 可丢。
- **映射摘要**：`user/message` 仅导入 `source.kind` 为 `user`/`retry` 且非插件合成的人类输入；`tool/call` → `tool started`（`toolId=callId`，不含参数），`tool/result` → `completed`/`failed`（`summary` 仅通用状态或错误码）；`turn/start`、`turn/end` → `turn` 事件与 `session{running|idle|error}`；`session/title` → `session{title}`，预览变化时 `session{lastMessagePreview}`（≤200 码点）；`observeState` 的 `pendingInput` 含审批/提问 → `awaiting_action`，只提示不代批。
- **live 导入**：`SessionHub` 启动/首次订阅时用 `sessionQuery.readSession` 补齐，再以 `sessionController.observeEvent` 接收实时事件；检测到 DSH seq 跳跃时重新 `readSession` 补洞；`observeState` 驱动运行/等待输入状态；取消订阅、会话删除或超时均清理观察者。多连接/多订阅共享同一个 hub 与事件日志。
- **快照与分页**：`snapshot` 原子读取当前会话及最近 `limit` 条连续事件；`events` 支持 `afterSeq` 增量与 `beforeSeq` 上翻；`sessions` 固定按 `updatedAt` 降序、`id` 降序 tie-break，游标与筛选条件绑定；事件流是唯一顺序来源。

## 4. WebSocket 状态机、背压与关闭码

- **握手**：upgrade 前校验协议版本头、Bearer 令牌（HTTP 401/426，不升级）；升级后客户端须在 5 秒内发送完整 `hello` 首帧。首帧规则：无完整首帧 → close `4408`；JSON 非法/type 非 hello/缺字段/版本非整数 → `error(invalid_request)` + close `1008`；`protocolVersion` 为整数 ≠ 1 → `error(version_unsupported)` + close `4426`；其余字段不合法 → `invalid_request` + `1008`。
- **订阅**：`subscribe{sessionId, afterSeq?}`；省略 `afterSeq` 表示从当前 `latestSeq` 之后开始；`afterSeq < latestSeq` 先回放 `afterSeq+1..latestSeq` 再推实时；`afterSeq > latestSeq` → `resync_required(seq_ahead)`；积压 > 500 → `backlog_exceeded`；历史缺失 → `gap_unavailable`。同一连接最多 16 个订阅，超出返回 `error(rate_limited, details.reason=too_many_subscriptions)` 而不关闭连接；订阅不存在的会话 → `error(not_found)` + close `4404`。
- **心跳**：应用层 `ping`/`pong`（回显 `id` 与 `serverTime`）；服务端 45 秒未收到任何完整帧 → close `4408`；任一合法帧重置空闲计时。
- **慢消费者与背压**：持久事件先落盘并分配 `seq`，再进入各连接出站队列；出站 `bufferedAmount` 超过 1 MiB 高水位时丢弃可丢的 `delta`；单订阅待发持久事件队列上限 64 条，溢出则该订阅以 `resync_required(slow_consumer)` 终止；出站超过 4 MiB 硬上限时以 `4429` 关闭连接；WS 单帧 > 2 MiB → `1009`。`delta` 不参与 `seq` 顺序，客户端以持久 `message` 事件收敛。
- **关闭码**：`1000/1001` 正常/重启；`1008` 协议违规；`1009` 帧过大；`1011` 内部错误；`4403` 设备已撤销（撤销/注销时在线连接立即关闭）；`4404` 订阅不存在会话；`4408` 首帧或空闲超时、慢消费者回收；`4426` 版本不支持；`4429` 控制帧洪泛等连接级资源限制。`4401` 在 v1 成功 upgrade 后不再发送，upgrade 前认证失败为 HTTP `401`。
- **限流与上限**：配对来源 IP 每分钟 5 次；认证设备默认每分钟 300 次 REST 请求（`429` + `Retry-After`）；并发 WS 连接默认上限 64；每连接每窗口最多 300 帧，连续非法帧达 5 次或控制帧洪泛 → close `4429`/`1008`。

## 5. DSH 适配与诚实降级

- **注入服务**：`sessionController`（必需）、`sessionQuery`、`workspaceRegistry`、`modelController`；可选 `agents`、`agentDefaultModel`。`apply` 用 `ctx.get(name) ?? ctx[name]` 读取；缺失 `sessionController` 时启动失败并记录通用错误。
- **会话列表**：`sessionController.list({}, signal)`，过滤 `origin === "subagent"`；`createdAt` 来自 `sessionQuery.listSessions()` header，标题来自 `sessionQuery.readTitleSnapshots()` 或 summary 投影；工作区来自 `workspaceRegistry.list()`（`Workspace.title` 即协议 `name`，`sessionIds` 建立归属）。
- **选项与设置**：模型来自 `modelController.catalog()`（`groups[].models[]` 与 `reasoning.efforts`），模型 option id 为 `<provider>/<model>`（超 128 字符用哈希）；读取设置优先 live agent `agent.model.current()`，否则 `sessionController.projections()` 的 `modelSelection.next/lastUsed`，否则 `agentDefaultModel.currentSelection()`；写入用 `sessionController.resolveAgent(sessionId)` 后 `agent.model.select(selection)`，**不调用会改全局默认模型的 `sessionController.selectModel`**。PATCH 的解析规则见 [`PLUGIN_DEV.md`](PLUGIN_DEV.md) §6 与协议 §4.1。
- **团队与并行上限**：`agentTeams` 为可选社区服务且无并发/人数上限写 API → `team.supported=false`、`parallelLimit.supported=false`；`teamEnabled: true` 与非 null `teamMaxParallel` 返回 `409 not_supported`；`false`/`null` 允许并解析为 `false`/`null`。
- **审批与提问**：不调用 approval / userQuestions 接口，不自动批准；仅通过状态映射提示 `awaiting_action`，发送消息返回 `409 conflict`，请在桌面端处理。
- **取消**：`sessionController.state({sessionId})` 的 `running` 为真时调用 `sessionController.cancel({sessionId})` 并返回 `cancelRequested: true`，否则 `false`。
- **持久化**：会话设置不写全局配置；数据全部落在插件数据目录，不修改用户 profile 的其他部分。

## 6. 配置、数据目录与生命周期

配置项与默认值见 [`README.md`](../README.md)「配置项」与 [`src/config.ts`](../src/config.ts)。数据目录默认 `$DSH_HOME/data/dsh-plugin-relay`（可用 `dataDir` 覆盖），布局：

| 路径 | 内容 | 写入与权限说明 |
| --- | --- | --- |
| `tls/cert.pem`、`tls/key.pem` | 自签 EC P-256 证书与私钥 | 原子写；证书 0644、私钥 0600（POSIX chmod；Windows 继承用户目录 ACL） |
| `devices.json` | 已配对设备：id、名称、平台、`tokenHash`（SHA-256）、`createdAt` | 原子写 0600；不含明文令牌 |
| `pairing.json` | 主机/端口/指纹/名称/本地接口 URL 与配对窗口状态 | 不含配对码、URI、令牌；用于展示与状态记录 |
| `local-control.secret` | 本机控制口令（32 字节 base64url 43 字符） | 原子写 0600；缺失/格式错误时重新生成 |
| `idempotency.json` | `(sessionId, clientMessageId)` 幂等记录（含文本） | 原子写 0600；保留 7 天；保留内容属用户消息文本 |
| `events/<sha256(sessionId).slice(0,32)>.jsonl` | 每会话持久 relay 事件日志与导入游标 | 事件正文可能含消息/预览等会话内容；随会话增长 |

- **启动**（`apply` 内 `ctx.effect`）：初始化 `DeviceStore`、`IdempotencyStore`、TLS 证书（若新生成且已有设备则 `revokeAll(tls_certificate_rotated)`）、`PairingManager`、`LocalControlSecret`，构造 `DshBackend` 与 `RelayServer` 并 `start()`。若停止信号在异步启动中到达，会关闭已创建的 server 并退出。
- **停止/停用**：`ctx.effect` 清理函数置停止标志、停止 `RelayServer`（关闭 HTTPS/WSS 监听与所有 WS 连接、清理定时器与 hub 观察者）、`backend.dispose()`；保留数据目录中的配对、证书与事件日志。
- **卸载**：删除 `<dataDir>` 会清除设备配对、证书、本地口令、幂等记录与 relay 事件日志；真实 DSH 卸载清理流程尚未在隔离 profile 验证。
- **配对码生命周期**：仅由本机回环 `/v1/local/pairing` 生成/轮换/撤销；`localControl:false` 时本地接口 404；`allowPairing:false` 时拒绝生成与验证；配对码不持久化。

## 7. 安全边界（摘要）

- 手机与网络侧一律视为不可信输入：先版本、再认证、再路由/方法、再媒体类型与体积、再字段校验、最后资源/状态；认证失败统一 `401`，不泄露资源存在性；配对失败统一 `403 pairing_failed`；错误体不回显输入或内部异常。
- TLS 只提供自签证书 + 客户端指纹 pin；插件不做系统 CA/ACME。局域网攻击者无法在无 pin 校验下被信任；重放防护依赖协议（Bearer 令牌 + HTTPS + 幂等键 + 一次性配对码）。
- 本地辅助接口三重保护：回环 socket 来源、回环 `Host` 头、`X-DSH-Relay-Local-Token` 常量时间校验；任一不满足统一 403；非回环来源即使带正确口令也拒绝。
- 敏感材料（配对码、令牌、配对 URI、本地口令、私钥）不写日志；测试断言日志、`pairing.json`、`devices.json` 不含明文。
- 不暴露任意命令执行、文件浏览、Shell 或通用 RPC；不做审批代理。

## 8. 已验证与未验证

**已验证（自动化测试 + CI）**：模块拆分与注入；REST/WS 路由与错误模型；配对/TTL/失败作废/统一失败体/来源 IP 限流；TLS 首启生成/持久化/损坏或过期轮换与真实 TLS 握手；令牌哈希存储与撤销 fail-closed；本地口令与回环保护；WS hello/版本/首帧超时/关闭码/订阅回放/resync/心跳/背压/16 订阅/2 MiB 帧；消息幂等与并发首请求；设置解析与降级；DSH 适配层用 fake Host 服务的会话/事件/发送/取消/设置；默认路由/回退 `advertiseHost` 选址；110/110 测试通过；build、verify:bundle 与 pack 成功；Plugin CI 通过；真实 DSH 中 preview.2/preview.3 的授权安装/激活、ESM import/apply 与 preview.3 多网卡 `advertiseHost` 修复（配对 URI host 为默认路由物理网卡地址）已确认；真机只读联调已验证配对成功、真实任务列表（10+ 条）、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰。

**未验证（不得写成已实现/已验证的运行时结论）**：`ctx.effect` 真实清理、`ctx.on("agent/assistant-stream")` 真实负载、可选服务注入、Plugin Manager 的 locale/详情/图标渲染；真实模型目录与推理档位、冷会话 `resolveAgent`、`observeState` 时序；长历史/冷读性能；真实慢网络压测；多设备并发；真机上的真实发送/取消/流式/长时运行与修复版 APK + preview.3 最终复测；Windows ACL 下的文件权限；停用/卸载/升级的真实残留与迁移；App 端指纹 pin 与契约测试结果（preview.3 已确认多网卡 `advertiseHost` 修复，配对 URI host 为默认路由物理网卡地址）。详见 [`PLUGIN_DEV.md`](PLUGIN_DEV.md) §7 与 [`TESTING.md`](TESTING.md)。

## 9. CI/CD 与发布产物

- **Plugin CI**（`.github/workflows/ci.yml`）：`pull_request`、push `main`、`workflow_dispatch` 触发；作业 `Typecheck, test, build, pack (Node 24)` 执行 typecheck、test、build、`npm pack --dry-run`、`npm pack --pack-destination dist`，上传 `dist/*.tgz` 为 Actions 工件 `dsh-plugin-relay-bundle`。
- **Release Plugin**（`.github/workflows/release.yml`）：push 标签 `v*` 与 `workflow_dispatch` 触发；顶层权限 `contents: read`。`build` job `Build, test and pack` 执行 `npm ci`、typecheck、test、build、`npm pack --pack-destination dist` 并上传同名工件（保留 14 天）；`release` job `Draft GitHub Release (tags only)` 仅在 push `v*` tag 时运行（`contents: write`），下载工件后用 `gh release create <tag> dist/*.tgz --draft --generate-notes --title "dsh-plugin-relay <tag>"` 创建草稿 Release，同 tag 已存在 Release（草稿或已发布）时拒绝覆盖。手动 `workflow_dispatch` 或普通 push 只构建/上传 artifact，不创建 Release。
- 工作流只创建草稿，不自动发布；无签名配置、无 npm 发布配置；分发方式（D6 / P-109）待定。2027-01-01 `main` 手动 `workflow_dispatch` 冒烟 run `53105863884` success（build 成功、release job skipped、未创建 Release）；**真实 `v*` tag 路径未实测**。
