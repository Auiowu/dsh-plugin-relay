# 插件开发说明（DSH Host 插件模块）

> 状态：**首版已实现并合并**（`0.1.0`，PR #3，`main` `5862e61`，2027-01-01）。本文件面向维护者，描述合并时的代码；安装/使用说明以 [`../README.md`](../README.md) 与 `locale/*.json` 的 `meta.description` 为准。
> 已核对的 DSH：DSH Desktop **0.4.1-alpha.1** 的安装源码与 `dsh-doc` 文档。用户授权后 `v0.1.0-preview.2` 已安装到其 DSH profile 并激活（插件管理器 applied、enabled、active；真实 ESM import/apply 与数据目录生成通过）；`v0.1.0-preview.3`（含多网卡 `advertiseHost` 修复）也已经用户授权安装到真实 DSH，并验证 `/v1/local/pairing` 返回的配对 URI host 为默认路由物理网卡地址；真机完整端到端联调、`ctx.effect` 真实清理与停用/卸载等运行时细节仍待验证。本地实测 Node v26.14.0、CI 使用 Node 24。

## 1. 构建与测试

```sh
npm ci
npm run typecheck     # tsc --noEmit
npm test              # node --test（Node 24 原生 TypeScript 类型擦除，无需 tsx/vitest）
npm run build         # esbuild -> dist/index.js（单文件 ESM，ws/selfsigned 打包，@deepseek-ai/* 与 Node 内置 external）
npm run verify:bundle # 构建冒烟：真实 ESM import + apply(fake ctx) + 真实 TLS/HTTPS/loopback 配对 + 清理
npm run clean
npm pack --dry-run    # 校验发布内容（prepack 会先 build）
```

**ESM 产物与动态 require**：`dist/index.js` 为 ESM，但被打包的 CJS 依赖（`ws`、`selfsigned`、`@peculiar/x509`、`pkijs` 等）会 `require()` Node 内置模块（`crypto`/`util`/`events`/`stream`/`http`/`https`/`tls`/`net`/`zlib` 等）以及 `ws` 的可选原生加速包。真实 ESM 上下文（如 DSH Host 导入）没有全局 `require`，esbuild 的 `__require` helper 会抛 `Dynamic require of "crypto" is not supported`。`scripts/build.mjs` 通过 esbuild `banner` 注入 `import { createRequire as __dshRelayCreateRequire } from 'node:module'; const require = __dshRelayCreateRequire(import.meta.url);`，让 `__require` 使用当前模块的 require；Node 内置模块仍由 Node 原生解析，`@deepseek-ai/*` 保持 external。`@deepseek-ai/schemastery` 仅作为 **devDependency**（与 DSH Desktop 0.4.1-alpha.1 内置版本一致的 `3.21.1-alpha.1`）用于类型检查与本地真实导入冒烟，不打包进产物，运行时仍由 DSH 提供。

`npm run verify:bundle`（`scripts/verify-bundle.mjs`，可传 `dist/index.js` 或解包后的 `package/dist/index.js`）从真实 ESM 文件导入产物（不使用 `node -e` 的 CJS 包装，避免误测到全局 `require`），检查 `apply`/`name`/`inject`/`Config` 导出与默认值，再用假 Cordis ctx（只记录 `ctx.on`/`ctx.effect`，提供空 Host 服务）调用 `apply`，真实生成 TLS 证书并启动 `127.0.0.1` 临时端口的 HTTPS 服务，访问 `/v1/info` 与带本地口令的 `/v1/local/pairing`，最后调用 `ctx.effect` 返回的清理函数；不连接真实 DSH 或用户 profile。CI 在 build 之后运行该脚本，并在 `npm pack` 后解包 `.tgz`、比对解包 `dist/index.js` 与构建产物一致、再对解包产物运行同一冒烟。

测试不需要真实 DSH、外网或真实 profile：协议服务器用 `FakeBackend`，DSH 适配层用假 Host 服务。`protocol/`（main 上的权威契约）存在时，REST/WS 响应会直接用 `protocol/schema/v1/*.schema.json` 做 JSON Schema 校验；可用环境变量 `DSH_RELAY_PROTOCOL_DIR` 指向其他 protocol 副本。

## 2. 目录

- `src/protocol.ts` — 协议 v1 线类型、错误码→HTTP 映射、关闭码与限额常量。
- `src/errors.ts` — `ProtocolError` / `BackendError` 到协议错误体的映射。
- `src/config.ts` / `src/data-dir.ts` — Schemastery Config 与数据目录解析。
- `src/tls.ts` — 自签 EC P-256 证书生成/持久化/指纹，SAN 含 localhost、127.0.0.1、::1 与检测到的局域网 IPv4。
- `src/pairing.ts` — 一次性配对码（32 字节 CSPRNG、加盐哈希、TTL 60–300 默认 120、失败 5 次作废）与 `dshrelay://pair` URI。
- `src/local-control.ts` — 本地控制口令 `local-control.secret`（32 字节 CSPRNG、base64url 43 字符、首次启动生成并持久化 0600、常量时间校验；不写日志/响应）。
- `src/store/device-store.ts` — `devices.json`（仅 SHA-256(token) 与设备元数据，原子写，0600）。
- `src/store/idempotency-store.ts` — `idempotency.json`，`(sessionId, clientMessageId)` 去重 7 天。
- `src/server/http.ts` — node:https + ws 服务器：版本头/鉴权/路由/限流/错误模型/loopback-only `/v1/local/*` 辅助接口。
- `src/server/connection.ts` — 单条 WS 连接的 hello/订阅/回放/delta/心跳/慢消费者/关闭码状态机（传输可注入，单测可确定性驱动）。
- `src/server/validate.ts` — 请求体、WS 帧、查询参数、会话分页游标校验。
- `src/backend.ts` — 服务器依赖的 `RelayBackend` 接口（与 DSH 解耦）。
- `src/settings.ts` — PATCH settings 的纯解析（协议 §4.1）。
- `src/relay/*` — DSH 适配层：事件映射（`mapper.ts`）、每会话持久 relay 事件日志（`event-store.ts`）、`SessionHub`（`hub.ts`）、`DshBackend`（`dsh-backend.ts`）。
- `src/index.ts` — DSH 插件入口：`apply(ctx, config)`、`inject`、`Config`、`ctx.effect` 生命周期与 `agent/assistant-stream` 监听。

## 3. 协议 seq、事件映射与幂等

- DSH 的 Session event seq 从 **0** 开始（`seq = log.length`），且存在大量不映射协议事件的事件。插件为每个会话维护自己的**持久 relay 事件日志**（`<dataDir>/events/<sha256(sessionId).slice(0,32)>.jsonl`，每行 `{d, e}`：`d` 为 DSH seq 或 `null`（合成事件），`e` 为协议事件）。协议 `seq` 是该日志内从 1 开始的连续位置，跨重启稳定，可回放，键为 `(sessionId, clientMessageId)` 的用户消息在受理时合成并分配 seq。
- 导入游标是已消费的最大 DSH seq；未知/未映射的 DSH 事件类型**消费其 seq 但不产生协议事件**，不会造成协议 seq 空洞。即使某事件映射不出协议事件，游标也会前进并以 `{"cursor":N}` 标记持久化到 relay JSONL，随后 live 未知事件不再触发 `readSession` 全量重扫；重启后按已持久游标继续。损坏的 relay 日志会被移开并由 DSH 日志重建。
- 映射规则（`src/relay/mapper.ts`）：
  - `user/message`：仅 `source.kind` 为 `user`/`retry` 的人类输入；带合法 `source.rpcId` 时作为 `clientMessageId`。若该 `rpcId` 对应插件已合成的用户消息则跳过（按 `source.rpcId` 去重）。
  - `assistant/message` → 协议 `message`（`role=assistant`）；`interrupted: true` → `status=cancelled`；`modelId` 取 `message.source.model`。协议 `messageId = "a_<turn>_<step>"`（确定性，与流式 delta 的 `messageId` 相同；DSH 的 `message.id` 到 commit 才生成，不能用于流式对齐）。若同一 `(turn, step)` 不唯一（当前 DSH 语义下未见），以持久日志为准。
  - `assistant/attempt`、`step/*`、`request/header`、`model/selection` 等不产生协议事件；失败回合通过 `turn` 事件（`failed` + `errorCode`）与 `session.status=error` 表达。
  - `tool/call` → `tool started`（`toolId=callId`，`title=name`，不含参数）；`tool/result` → `completed`/`failed`（`summary` 仅含通用状态或错误码，不回显结果内容）。
  - `turn/start` → `turn started` +（状态变化时）`session{running}`；`turn/end` 的 DSH reason `completed/aborted/error/blocked/max-tokens/interrupted/forked` 映射为协议 `turn` 状态及 `session{idle|error}`。
  - `session/title` → `session{title}`；用户/助手消息后预览文本变化时追加 `session{lastMessagePreview}`（≤200 码点，空白归一化，空则 `null`）；`observeState` 的 `pendingInput` 含 `approval`/`question` → `awaiting_action`，只提示，不代批。
- **发送与竞态**：`sessionController.prompt({requestId: clientMessageId, mode:'queue', content:[{type:'text',text}]})`；**调用 prompt 之前**先把 clientMessageId 登记到运行时的 in-flight reservation（`MapperState.pendingClientMessageIds`），因此 DSH 在 `prompt()` 返回前就推送/落盘的原生 `user/message`（`source.rpcId` 相同）会被 mapper 跳过，不会重复。prompt 拒绝/失败时清除 reservation（不留永久去重状态，之后到达的原生消息按普通消息导入）。受理成功后：若持久日志里已有同 `clientMessageId` 的 user message（例如失败后原生消息先被导入）则**复用其 messageId/seq**，否则合成协议用户消息（`messageId="u_<clientMessageId>"`，带 `clientMessageId`）；202 返回的 messageId/seq 与最终事件流中该条 user message 始终一致。幂等记录（文本、messageId、seq）持久化；重复请求返回相同 202 体，不同文本 409；并发首请求只有一个生效（in-flight 共享）。`pendingInput` 含审批/提问时直接 409 conflict。
- **流式**：监听 Cordis `agent/assistant-stream`（`{agent, frame}`，`agent.id` 即 sessionId），`start` 记 `turn/step`，`chunk.chunk.type==='text-delta'` 时转发协议 `delta{turnId:"turn_<n>", messageId:"a_<turn>_<step>", delta}`；`reasoning-delta` 与其他 chunk 丢弃；`end` 清除活动尝试。落定文本只以持久 `assistant/message` 为准，delta 可丢。
- **live 导入**：`SessionHub` 启动时用 `sessionQuery.readSession` 全量补齐，再以 `sessionController.observeEvent` 接收实时事件（检测到 DSH seq 跳跃时用 readSession 补洞）；`observeState` 驱动运行/等待输入状态；`unsubscribe`/删除/超时全部清理。多连接/多订阅共享同一个 hub 与事件日志。

## 4. DSH API 使用与降级（核对自 0.4.1-alpha.1 源码）

- 会话列表：`sessionController.list({}, signal)`（过滤 `origin==='subagent'`）；`createdAt` 来自 `sessionQuery.listSessions()` 的 header；标题来自 `sessionQuery.readTitleSnapshots()`（或 summary 的 title projection）；工作区来自 `workspaceRegistry.list()`（`Workspace.title` 即协议 `name`，`sessionIds` 建立归属）。
- 历史：`sessionQuery.readSession(sessionId).events` + 自管 relay 日志（`sessionController.events` 为冷读分页接口，当前实现未依赖其分页语义）。
- 选项：`modelController.catalog()` 的 `groups[].models[].reasoning.efforts` 真实映射，模型 option id = `<provider>/<model>`（超 128 字符用哈希）。`defaultModelId` 取 catalog 默认，不在目录则回退首个模型；会话使用但已不在目录的模型作为额外 option 暴露以保持 settings 与 options 一致。
- 设置：读取优先 live agent 的 `agent.model.current()`，否则 `sessionController.projections()` 的 `values.modelSelection.next/lastUsed`，否则 `agentDefaultModel.currentSelection()`。**写入使用 `sessionController.resolveAgent(sessionId)` 后 `agent.model.select(selection)`，不调用 `sessionController.selectModel`**——后者在后台调用 `agentDefaultModel.saveSelection` 会改用户全局默认模型。
- 团队：`agentTeams` 为可选社区服务且无并发/人数上限写 API → `team.supported=false`、`teamParallelLimit=false`；`teamEnabled:true` 与非 null `teamMaxParallel` 返回 409 `not_supported`，`false`/`null` 允许并解析为 false/null。
- 取消：`sessionController.state({sessionId})` 的 `running` 为真时调用 `sessionController.cancel({sessionId})` 并返回 `cancelRequested=true`，否则 false。
- 审批/提问：不调用 approval/userQuestions 接口，不自动批准；仅状态提示与发送 409。
- 配置：`Config` 用 `@deepseek-ai/schemastery`（external，由 DSH 提供）；数据目录默认 `$DSH_HOME/data/dsh-plugin-relay`，可用 `dataDir` 配置覆盖。**默认 `advertiseHost` 解析**：配置合法 IPv4/IPv6 字面量时直接使用；为空（或非法）时 `RelayServer.start()` 调用 `resolveAdvertiseHost()`，先用 `node:dgram` UDP `connect()` 探测出站默认路由的本地 IPv4（不发包，单目标 300ms 超时，依次尝试公共地址），失败则回退到按接口名排除虚拟/隧道/容器网卡（vEthernet、Hyper-V、WSL、VMware/VMnet、VirtualBox、Host-Only、Docker、TAP/TUN、Tailscale、ZeroTier、Loopback、Bluetooth、WireGuard 等）并排除回环与 `169.254.*` 的候选；带空格数字后缀的重复适配器名（如「以太网 5」，Windows 上常见于 VirtualBox/Host-Only）排在普通名字之后，再按私有网段排序，最后退回 `127.0.0.1`。解析在主监听启动前完成一次，`/v1/local/pairing` 返回的 `pairingUri`、`pairing.json` 与启动日志中的 advertise host 使用同一结果；证书 SAN 仍包含所有非内部本地 IPv4（含默认主 IP），因此换网卡/多 IP 不影响指纹 pin。解析失败/抛错不会阻断启动。

## 5. 配对与本地辅助接口

- 配对码**只在对电脑端本机的 loopback 请求 `GET/POST /v1/local/pairing` 时生成**（需带 `X-DSH-Relay-Protocol: 1` 与本地控制口令头 `X-DSH-Relay-Local-Token`，见下），每次调用轮换旧码并返回 `{pairingUri, expiresAt, host, port, fingerprint, serverName}`；`DELETE /v1/local/pairing` 撤销当前码。仅当 `socket.remoteAddress` 为回环、`Host` 为 `localhost`/`127.0.0.1`/`[::1]` 且口令正确时允许，否则 403（非回环来源即使带正确口令也拒绝）；可由配置 `localControl:false` 关闭（全部 404），`allowPairing:false` 禁用配对。
- 明文配对码只在上述响应中出现，内存只保留加盐 SHA-256，不写日志、不写入 `pairing.json`。`<dataDir>/pairing.json` 只含主机/端口/指纹/名称/本地接口 URL 与配对窗口状态；`devices.json` 只存令牌哈希。`GET /v1/local/devices`、`DELETE /v1/local/devices/{id}` 用于本机设备管理（撤销会以 4403 关闭该设备所有 WS）。
- 首次启动生成 EC P-256 自签证书并持久化（`tls/cert.pem`、`tls/key.pem` 0600）；证书缺失/损坏/过期时重新生成并**吊销全部已配对设备**（协议证书轮换要求）。
- **本地控制口令**：首次启动（或升级后首次启动、文件缺失/格式错误时）用 CSPRNG 生成 32 字节 base64url（43 字符）secret，写入 `<dataDir>/local-control.secret`（POSIX 0600；默认数据目录位于用户 profile 下，Windows 继承用户目录 ACL）。所有 `/v1/local/*` 在现有的回环 socket + loopback Host 校验之后，还必须带恰好一个 `X-DSH-Relay-Local-Token: <secret>` 头，使用常量时间比较；缺失/错误与 Host 非法统一返回 403 `forbidden`（非回环来源即使带正确口令也拒绝）。口令不写日志、不在任何响应/pairing.json 中返回、不入库；轮换方式为停止插件后删除该文件并重启。
- 本机获取配对 URI 的示例（PowerShell 7，在电脑本机执行；读取 secret 后带两个请求头）：

  ```powershell
  $data = Join-Path $env:DSH_HOME 'data/dsh-plugin-relay'
  $secret = (Get-Content (Join-Path $data 'local-control.secret') -Raw).Trim()
  $headers = @{ 'X-DSH-Relay-Protocol' = '1'; 'X-DSH-Relay-Local-Token' = $secret }
  (Invoke-RestMethod -Method Get -Uri 'https://127.0.0.1:48765/v1/local/pairing' -Headers $headers -SkipCertificateCheck).pairingUri
  ```

  bash/curl 等价写法：

  ```sh
  curl -sk https://127.0.0.1:48765/v1/local/pairing \
    -H 'X-DSH-Relay-Protocol: 1' \
    -H "X-DSH-Relay-Local-Token: $(tr -d '\r\n' < "$DSH_HOME/data/dsh-plugin-relay/local-control.secret")"
  ```

  每次 GET 都会轮换当前唯一有效配对码并返回 `pairingUri`（含一次性码）；该 URI 不落日志/文件，只在本次响应中返回。设备管理：`GET/DELETE https://127.0.0.1:48765/v1/local/devices[/{id}]`，同样需要这两个头。
- 设备撤销 **fail-closed**：`DeviceStore.revokeById/revokeAll` 在持久化失败时回滚内存中的删除并抛错，`/v1/unpair` 与本地设备撤销返回 500 `internal`，不会在未落盘时返回 204（避免重启后令牌复活）；恢复写盘后重试即可成功。
- 若 `bindHost` 绑定到具体网卡而非 `0.0.0.0`/回环，loopback 辅助接口可能不可达，应在文档/界面提示或使用默认绑定。

## 6. 已对齐的协议修订（main 上的 protocol/v1.md）

- REST 请求体上限 128 KiB；WS 单帧 2 MiB（超限 1009）；`text` ≤16384 Unicode 码点。
- 所有 `/v1` 请求（含 info/pair/WS upgrade）必须恰好一个 `X-DSH-Relay-Protocol: 1`，否则 426。upgrade 前认证失败 HTTP 401；成功 upgrade 后不再发送 4401。5 s 内无任何完整首帧 → close 4408；首帧非 hello/JSON 非法/缺字段/非整数版本 → error(invalid_request) + 1008；`hello.protocolVersion` 为整数 ≠1 → error(version_unsupported) + 4426（优先于其余字段校验）。
- 未知请求字段忽略；已知字段严格校验。WS 帧同理。协议事件未知 type 由客户端消费 seq；服务端不会产生未知 type。
- PATCH settings：与当前相同的 `modelId` 视为未变更（未给 `reasoning` 时保留当前值）；仅变更到不同模型且未给 `reasoning` 才解析为新模型默认；最终模型不支持推理等级时非 null `reasoning` → 409 `not_supported`。
- 服务端先认证再判资源存在性；429 带 `Retry-After` 秒；401 带 `WWW-Authenticate: Bearer`；错误体 `{error:{code,message,details?}}`，不回显输入或内部异常；日志不写配对码、令牌、URI、请求体。

## 7. 未验证项 / 风险

- 真实 DSH 中 preview.2/preview.3 已授权安装并激活（preview.2 确认 import/apply 通过、静态外部依赖 `@deepseek-ai/schemastery` 由 Host 解析成功；preview.3 确认多网卡 `advertiseHost` 修复，配对 URI host 为默认路由物理网卡地址）；真机只读联调已验证配对成功、真实任务列表（10+ 条）、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰（真机使用 preview.2 临时指定可达 host）。以下仍未验证：真机真实发送/取消/流式/长时运行与修复版 APK + preview.3 最终真机复测；真实 Cordis 下 `ctx.effect` 停用/卸载清理、`ctx.on('agent/assistant-stream')` 实际负载、`ctx.get(...)` 可选服务、停用/卸载/升级清理、Plugin Manager locale/详情/图标渲染。
- `sessionQuery.readSession` 对中断 turn 可能在冷读时合成 closer；若之后真实 resume 追加不同事件，以 DSH 最终日志为准（当前按 DSH seq 游标只消费一次）。长会话每次首次打开/补洞会整读日志并追加 relay 日志，超大历史性能未压测。
- `assistant/message` 的 `a_<turn>_<step>` 假设同一会话内 `(turn, step)` 唯一（DSH loop 语义）；若未来 DSH 允许同一 step 多条助手消息需改为持久映射。
- 真实模型目录/推理档位、`selectModel` 在冷会话上的 `resolveAgent` 行为、`observeState` 的发送频率与 `pendingInput` 更新时机仅按源码推断，未做真实 DSH 联调验证。
- 慢消费者丢 delta/终止订阅的阈值（1 MiB 高水位、4 MiB 硬上限、64 条 pending）为插件侧选择；测试覆盖确定性逻辑，未在真实慢网络下压测。
- 证书为自签 + App 端指纹 pin；插件不做系统 CA 或证书链。重放/多设备并发依赖协议语义，未做真实多设备压测。
