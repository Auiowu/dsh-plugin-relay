# DSH Relay 协议契约（v1）

> **版本**：v1（协议版本号 `1`）· **状态**：已定稿，待独立评审（2027-01-01）；规范与 fixtures 已通过脚本校验，插件与 App 实现状态以各自仓库 PR/CI 为准。
> **权威位置**：`Auiowu/dsh-plugin-relay` 仓库的 `protocol/` 目录。其他仓库、文档与实现只能引用/复制本目录内容，**不得另立权威版本**。

## 目录内容

| 路径 | 内容 |
| --- | --- |
| [`v1.md`](v1.md) | 协议 v1 规范正文（中文，字段名/代码英文）：传输、安全与配对、REST、数据模型、持久事件、WebSocket、幂等与顺序、错误、兼容策略 |
| [`schema/v1/common.schema.json`](schema/v1/common.schema.json) | 公共模型：ServerInfo、Capabilities、DeviceInfo、ErrorBody、SessionSummary、Options、SessionSettings、四类持久事件（JSON Schema draft 2020-12） |
| [`schema/v1/rest.schema.json`](schema/v1/rest.schema.json) | REST 请求/响应模型 |
| [`schema/v1/ws.schema.json`](schema/v1/ws.schema.json) | WebSocket 客户端/服务端帧 |
| [`fixtures/v1/`](fixtures/v1/) | 机器可读样例（有效 + 2 个 invalid）；[`manifest.json`](fixtures/v1/manifest.json) 登记每个样例的 schema 引用与期望结果 |
| [`scripts/validate-fixtures.mjs`](scripts/validate-fixtures.mjs) | 契约校验脚本：JSON 可解析、schema 校验、invalid 拒绝、manifest 覆盖率、语义不变量 |
| [`package.json`](package.json) / `package-lock.json` | 仅用于契约校验的 `ajv` 开发依赖；不是插件或 App 的运行依赖 |

## 本地校验

需要 Node.js ≥ 20。

```powershell
cd protocol
npm install        # 只安装 ajv（开发依赖），不参与插件/App 打包
npm run validate   # 等价于 node scripts/validate-fixtures.mjs
```

校验通过输出示例：`契约校验通过：28/28 个 valid fixtures 通过 schema 与语义检查；2/2 个 invalid fixtures 被正确拒绝；manifest 覆盖全部 fixture 文件。` 失败时逐条列出文件与原因，退出码非 0。

## 插件仓库如何使用

- 插件（TypeScript ESM）直接以 `protocol/schema/v1/*.schema.json` 作为校验依据：实现期在测试中用 Ajv（draft 2020-12）验证请求/响应/WS 帧；服务端集成测试可直接读取 `protocol/fixtures/v1/` 中的样例作为契约用例（例如 pair、snapshot、settings PATCH、WS 事件）。
- `protocol/` 是仓库内唯一权威；插件实现对协议的偏差必须回到本目录修改规范与 fixtures，而不是在代码里静默偏离。
- 实现期建议把 fixtures 作为 HTTP/WS 级测试输入：用 fixture 构造请求/响应，并额外断言规范正文中的不变量（错误隐藏、限流、关闭码、seq 连续性、resync 触发条件）。

## Android（App）仓库如何引用

- App 仓库按版本 vendor 契约快照：把本目录的 `schema/v1/`、`fixtures/v1/`（含 `manifest.json` 与 `invalid/`）复制到 App 的测试资源目录（例如 `app/src/test/resources/protocol/v1/`），并在该目录附带来源说明：来源仓库 `Auiowu/dsh-plugin-relay`、路径 `protocol/`、协议版本 `1`、被 vendor 的提交哈希（由 App 的 PR 填写）。不复制/改写 `v1.md` 作为第二份权威。
- 更新契约时由插件仓库先合并，再由 App 仓库单独提 PR 更新 vendor 快照与提交哈希；App 不得先改 vendor 中的 schema/fixture 再反向要求插件适配。
- App 契约测试：用 Kotlin + kotlinx.serialization 解析全部 fixtures（忽略未知字段），并用任一 draft 2020-12 校验器逐个按 `manifest.json` 验证（valid 通过、invalid 拒绝）；另外为 `snapshot.json`、`sessions-page.json`、`options.json`、`settings-patch.json` 等编写投影/能力不变量测试。网络层测试应覆盖：缺省/不支持版本头、Bearer 认证、WS hello 必需、subscription 重放/resync、心跳与关闭码映射。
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

## 已知边界（v1 不做）

中继/公网访问、局域网自动发现与 QR、TLS 证书链/ACME、OAuth、附件/语音/图片、通知推送、审批/用户提问应答、会话新建/删除/重命名、文件浏览、任意命令执行、多用户。完整列表见 `v1.md` §1。
