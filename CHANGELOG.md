# Changelog

本文件记录用户可见的变化。格式参考 Keep a Changelog；版本号遵循语义化版本（发布后启用）。

## [Unreleased]

### Changed

- 2027-01-01：文档从“文档与规划阶段”同步为“正式制作 / 首版已实现”：AGENTS、README、DECISIONS、ARCHITECTURE、PROJECT_STRUCTURE、PRODUCT、ROADMAP、TESTING、SECURITY、AI_ONBOARDING、CONTRIBUTING 与 PLUGIN_DEV 状态更新，逐项区分已验证与未验证。

## [0.1.0] - 2027-01-01

### Added

- 协议 v1 契约：`protocol/v1.md`、`schema/v1/*.schema.json`、`fixtures/v1/`（28 个 valid + 5 个 invalid）与校验脚本；PR #1 定义初版，PR #2 完成评审澄清（传输/版本/配对/错误/WS/未知字段与事件语义）。
- 插件首版实现（PR #3，`main` 合并提交 `5862e61`）：HTTPS + WSS 同端口默认 `48765` 的局域网直连 Host 插件；REST `/v1/info`、`/pair`、`/me`、`/unpair`、`/options`、`/workspaces`、`/sessions`、`/snapshot`、`/events`、`/messages`（幂等 `202`）、`/cancel`、`/settings` GET/PATCH；WebSocket `hello` 首帧、订阅回放、`delta`、`resync_required`、心跳与关闭码、慢消费者背压。
- 安全能力：自签 EC P-256 TLS 证书持久化与指纹 pin；一次性配对码（TTL 60–300 秒默认 120 秒、5 次失败作废、来源 IP 限流、统一 `403 pairing_failed`）；设备令牌只存 SHA-256、可撤销、`unpair` 断 WS `4403`；仅回环的 `/v1/local/*` 辅助接口与 `local-control.secret` 本机口令；请求体/帧大小上限与认证后限流。
- DSH 适配：经 `sessionController`、`sessionQuery`、`workspaceRegistry`、`modelController` 等 Host API 读取会话、发送/取消、读取与修改会话级模型/推理设置（不改全局默认模型）；每会话持久 relay 事件日志保证 `seq` 连续可重放；团队/并行上限声明不支持并返回 `409 not_supported`；审批与提问不代批（`awaiting_action` / `409`）。
- 工程与 CI：Node 24 + TypeScript ESM + esbuild 单文件 ESM 构建；`node --test` 8 个测试文件共 105 项测试；`.github/workflows/ci.yml`（`Plugin CI`，检查名 `Typecheck, test, build, pack (Node 24)`）执行 typecheck、test、build、`npm pack --dry-run`、打 `.tgz` 并上传 `dsh-plugin-relay-bundle` 工件。

### Notes

- 版本号 `0.1.0` 目前只是 `package.json` 版本；**尚未发布**到 npm 或插件市场，**未安装**到用户现有 DSH profile。
- 未在真实 DSH 运行时（隔离 profile）加载验证，未做真机端到端联调；单测、测试内真实 HTTPS/WSS 与 fake DSH 不等于真机验证。未验证项见 [`docs/TESTING.md`](docs/TESTING.md) 与 [`docs/PLUGIN_DEV.md`](docs/PLUGIN_DEV.md) §7。
- 许可证与分发方式（工作区 D6）仍待定；在确定前 `license` 为 `UNLICENSED`。

## 初始提交

- 2026-12-31：创建仓库并添加 README（`7fbe247`）。
- 2026-12-31：建立插件仓库文档体系——`AGENTS.md`、AI 上手、项目结构、产品、架构、决策记录、路线图、贡献、安全与测试文档。
