# DSH Relay 协议契约（v1）

> **版本**：v1（协议版本号 `1`；2027-01-01 评审勘误/澄清，未改字段名与结构）· **状态**：v1 已合并并进入实现；本页修订待独立复核，插件与 App 实现状态以各自仓库 PR/CI 为准。
> **权威位置**：`Auiowu/dsh-plugin-relay` 仓库的 `protocol/` 目录。其他仓库、文档与实现只能引用/复制本目录内容，**不得另立权威版本**。

## 目录内容

| 路径 | 内容 |
| --- | --- |
| [`v1.md`](v1.md) | 协议 v1 规范正文（中文，字段名/代码英文）：传输、安全与配对、REST、数据模型、持久事件、WebSocket、幂等与顺序、错误、兼容策略 |
| [`schema/v1/common.schema.json`](schema/v1/common.schema.json) | 公共模型：ServerInfo、Capabilities、DeviceInfo、ErrorBody、SessionSummary、Options、SessionSettings、四类持久事件（JSON Schema draft 2020-12） |
| [`schema/v1/rest.schema.json`](schema/v1/rest.schema.json) | REST 请求/响应模型 |
| [`schema/v1/ws.schema.json`](schema/v1/ws.schema.json) | WebSocket 客户端/服务端帧 |
| [`fixtures/v1/`](fixtures/v1/) | 机器可读样例（28 个有效 + 5 个 invalid）；[`manifest.json`](fixtures/v1/manifest.json) 登记每个样例的 schema 引用、期望结果、说明（`notes`/`note`）与校验边界 |
| [`scripts/validate-fixtures.mjs`](scripts/validate-fixtures.mjs) | 契约校验脚本：JSON 可解析、schema 校验、invalid 拒绝、manifest 覆盖率、语义不变量 |
| [`package.json`](package.json) / [`package-lock.json`](package-lock.json) | 仅用于契约校验的 `ajv` 开发依赖；不是插件或 App 的运行依赖。lockfile 的 `resolved` 指向官方 `https://registry.npmjs.org` |
| [`.gitignore`](.gitignore) | 忽略 `node_modules/`、`npm-debug.log*`、`.npm/`，避免校验依赖与调试日志混入提交 |

## 本地校验

需要 Node.js ≥ 20。

```powershell
cd protocol
npm ci            # 按 package-lock.json 安装 ajv（开发依赖），不参与插件/App 打包；也可 npm install
npm run validate  # 等价于 node scripts/validate-fixtures.mjs
```

校验通过输出示例：`契约校验通过：28/28 个 valid fixtures 通过 schema 与语义检查；5/5 个 invalid fixtures 被正确拒绝；manifest 覆盖全部 fixture 文件。` 失败时逐条列出文件与原因，退出码非 0。

- invalid 样例（均由 schema 拒绝）：`invalid/settings-patch-empty.json`（空 PATCH 违反 `minProperties:1`）、`invalid/ws-hello-version-2.json`（`HelloFrame` 的 `protocolVersion≠1`）、`invalid/message-user-failed.json`（`role=user` 却 `status=failed`，违反条件约束）、`invalid/ws-delta-empty.json`（空 `delta` 违反 `minLength:1`）、`invalid/message-request-missing-text.json`（缺必填 `text`）。
- 依赖卫生：`package-lock.json` 于 2027-01-01 用 `--registry=https://registry.npmjs.org` 重新生成，`resolved` 全部为官方 registry；若本地网络只能访问镜像，可通过 npm 的镜像配置下载（包完整性仍按 lockfile 的 `integrity` 校验），但不要提交 `node_modules`。

## 校验边界与运行时约定（2027-01-01 评审勘误/澄清）

- **严格 schema ≠ 运行时拒绝未知字段**：`schema/v1/` 的 `additionalProperties: false` 只用于 fixtures 与 v1 已知载荷形状的契约校验。服务端实现必须先剥离/忽略请求（含 WS 帧）中的未知字段，再按已知字段校验，不得仅因出现未知可选字段而拒绝；客户端必须忽略响应/事件/帧中的未知字段与未知帧类型。客户端发送已知字段的未知枚举值仍按 `invalid_request` 处理。
- **未知持久事件**：客户端必须按 `seq` 正常消费未知 `type` 的事件并推进 `lastAppliedSeq`，仅跳过 UI 投影/保留原始数据；不得因未知事件停下或反复取快照（否则会无限重同步）。
- **`HelloFrame` 版本判定顺序（运行时）**：5 s 内未收到任何完整首帧 → close `4408`（仅退避重连，不清令牌）；首帧 JSON 非法、`type` 非 `hello`、缺字段或 `protocolVersion` 非整数 → `error(invalid_request)` + close `1008`；`type=hello` 且 `protocolVersion` 为整数但 ≠1 → `error(version_unsupported)` + close `4426`；其余字段不符合 `HelloFrame` → `error(invalid_request)` + close `1008`。`ws.schema.json` 中 `protocolVersion` 的 `const: 1` 只描述合法的 v1 `HelloFrame`；`invalid/ws-hello-version-2.json` 仅证明 schema 拒绝非 1 版本，**不代表**运行时应返回 `invalid_request`。
- **大小限制**：REST 请求体 ≤ 128 KiB（`text` 上限保持 16384 个 Unicode 码点，为 4 字节 UTF-8 与 JSON 转义开销留余量；超出 `413 payload_too_large`）；WS 单条消息 ≤ 2 MiB（超出 close `1009`）；请求头 ≤ 16 KiB。
- **关闭码与认证**：upgrade 前认证失败（缺失/错误/已撤销令牌）→ HTTP `401`（客户端清令牌回配对）；已建立连接被撤销 → close `4403`（清令牌回配对）；首帧超时/心跳超时/慢消费者 → close `4408`（仅重连，不清令牌）；`4401` 在 v1 成功 upgrade 后不再由服务端发送，仅保留为客户端将 401 类鉴权失败统一映射的内部语义或未来使用。`4429` 仅在服务端实现设置了连接级速率/资源限制时使用，协议不承诺具体阈值。
- **URL/query token**：URL/query 中的任何 token 永远不被读取、不被接受为认证凭据。认证只看 `Authorization` 请求头：同时存在有效头时按头正常认证（query token 被忽略）；没有有效头时返回 401（即使 query 带 token）。
- **`pairingEnabled`**：`GET /v1/info` 的粗粒度配对可用性标志，仅供 UI 提示，不用于判断配对码是否存在；`POST /v1/pair` 的所有码相关失败仍统一 `403 pairing_failed`。
- **设置语义**：`SessionSettings` 字段与 options 能力“当且仅当”对应；PATCH 传入与当前相同的 `modelId` 视为未变更（未给 `reasoning` 时保留当前值）；模型不支持推理等级却传非空 `reasoning` → `409 not_supported`；其余规则见 `v1.md` §4.1/§5。

## 插件仓库如何使用

- 插件（TypeScript ESM）直接以 `protocol/schema/v1/*.schema.json` 作为校验依据：实现期在测试中用 Ajv（draft 2020-12）验证已知字段；服务端集成测试可直接读取 `protocol/fixtures/v1/` 中的样例作为契约用例（例如 pair、snapshot、settings PATCH、WS 事件）。
- 运行时请求校验必须先剥离/忽略未知字段再按已知字段校验（见上节）；`protocol/` 是仓库内唯一权威，实现偏差必须回到本目录修改规范与 fixtures，而不是在代码里静默偏离。
- 实现期建议把 fixtures 作为 HTTP/WS 级测试输入，并额外断言规范正文中的不变量（错误隐藏、限流、关闭码、seq 连续性、resync 触发条件、未知字段/未知事件容忍）。

## Android（App）仓库如何引用

- App 仓库按版本 vendor 契约快照：把本目录的 `schema/v1/`、`fixtures/v1/`（含 `manifest.json` 与 `invalid/`）复制到 App 的测试资源目录（例如 `app/src/test/resources/protocol/v1/`），并在该目录附带来源说明：来源仓库 `Auiowu/dsh-plugin-relay`、路径 `protocol/`、协议版本 `1`、被 vendor 的提交哈希（由 App 的 PR 填写）。不复制/改写 `v1.md` 作为第二份权威。
- 更新契约时由插件仓库先合并，再由 App 仓库单独提 PR 更新 vendor 快照与提交哈希；App 不得先改 vendor 中的 schema/fixture 再反向要求插件适配。
- App 契约测试：用 Kotlin + kotlinx.serialization 解析全部 fixtures（忽略未知字段），并用任一 draft 2020-12 校验器逐个按 `manifest.json` 验证（valid 通过、invalid 拒绝）；另外为 `snapshot.json`、`sessions-page.json`、`options.json`、`settings-patch.json` 等编写投影/能力不变量测试。网络层测试应覆盖：缺省/不支持版本头（426）、Bearer 认证（401/4403）、纯 query token → 401 且带有效 Authorization 头时按头认证、WS hello 必需与错误分类（首帧超时 4408 不清令牌；版本整数≠1 → 4426；非法首帧 → 1008）、subscription 重放/resync、心跳与关闭码映射、未知事件按 seq 消费推进 `lastAppliedSeq`、未知字段忽略。
- JSON 数值：`seq` 与时间戳用 `Long`/int64 解析；`ts` 为 epoch 毫秒；不要用浮点。`SettingsPatch` 的 `null` 与“字段缺失”语义不同（见 `v1.md` §4.1）。

## 变更流程

1. **先改契约，再改实现**：任何字段、枚举、接口、错误码、WS 帧或语义变化，先在插件仓库 `protocol/` 提 PR，同时更新 `v1.md`、受影响的 `schema/v1/*.schema.json`、`fixtures/v1/*.json`（含 `manifest.json` 与 invalid 样例）和校验脚本（若需要新的不变量）。
2. **本地校验**：PR 作者运行 `npm run validate` 并在 PR 描述贴出输出；CI 建立后作为必需检查（工作流与脚本由仓库后续 PR 添加，本目录不预设 CI 配置）。
3. **独立评审后合并到 `main`**：模块作者不自行合并；评审重点包括安全语义（配对/令牌/错误不泄露）、向后兼容性、fixtures 覆盖与实现一致性。
4. **同步实现**：插件与 App 各自在独立分支实现/更新 vendor 快照，并运行各自的契约测试；两端 PR 各自评审与合并，不互相直接改对方仓库。

**兼容规则（摘要，详见 `v1.md` §9）**：v1 内只增可选字段、新事件/帧类型、新错误码，或扩展枚举（客户端必须容忍未知枚举值）；不得新增必填字段或改变既有字段类型/语义；破坏性变更必须发布 `/v2`（路径、`X-DSH-Relay-Protocol: 2`、`hello.protocolVersion: 2`）。

## 版本记录

| 日期 | 版本 | 说明 |
| --- | --- | --- |
| 2027-01-01 | v1 | 首个契约：TLS 自签 + 指纹 pin、一次性配对码、Bearer 设备令牌、REST 会话/设置/消息/取消、持久事件与 WS 订阅补齐、统一错误模型。 |
| 2027-01-01 | v1 勘误/澄清（评审 P1–P9、P10） | 收窄 `4401` 语义（v1 成功 upgrade 后不发送；upgrade 前 401、在线撤销 4403、首帧超时 4408、版本不符 4426、非法首帧 1008）；明确 `HelloFrame` 版本判定顺序与 schema `const:1` 的边界；REST 请求体上限 64→128 KiB（`text` 仍 16384 码点）；明确严格 schema 仅用于契约校验、运行时忽略未知字段、未知事件按 seq 消费并推进 `lastAppliedSeq`；`pairingEnabled` 为粗粒度标志；URL/query token 永远忽略；settings 同值 `modelId` 不算变更、不支持推理等级返回 `not_supported`、能力“当且仅当”描述；修正 7.4 引用与 `4429` 表述；新增 3 个 invalid fixtures（共 5 个）、`.gitignore`；`package-lock.json` 的 `resolved` 切到官方 registry。协议版本仍为 `1`，无字段/路由改名或删除。 |

## 已知边界（v1 不做）

中继/公网访问、局域网自动发现与 QR、TLS 证书链/ACME、OAuth、附件/语音/图片、通知推送、审批/用户提问应答、会话新建/删除/重命名、文件浏览、任意命令执行、多用户。完整列表见 `v1.md` §1。
