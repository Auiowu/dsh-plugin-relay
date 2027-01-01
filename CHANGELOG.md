# Changelog

本文件记录用户可见的变化。格式参考 Keep a Changelog；版本号遵循语义化版本（发布后启用）。

## [Unreleased]

### Added

- 2027-01-01：新增插件草稿 Release 工作流（`.github/workflows/release.yml`，`Release Plugin`）：push `v*` tag 时构建并创建草稿 GitHub Release（`--draft --generate-notes`，附件 `dist/*.tgz`，同 tag 已存在 Release 时拒绝覆盖）；手动 `workflow_dispatch` 或普通 push 只构建/上传 `dsh-plugin-relay-bundle` artifact，不创建 Release；无签名与 npm 发布配置，分发 D6 待定。已在 `main` 手动冒烟（run `53105863884`：build 成功、release job skipped、未创建 Release）；真实 `v*` tag 触发草稿 Release 路径未实测。

### Fixed

- 2027-01-01：修复多网卡/带虚拟化主机上默认 `advertiseHost` 误选虚拟网卡地址的问题：`src/tls.ts` 新增异步 `resolveAdvertiseHost()`，配置为空时用 `node:dgram` UDP `connect()` 探测默认路由本地 IPv4（不发包、短超时），失败回退时按接口名排除 vEthernet/Hyper-V/WSL/VMware/VMnet/VirtualBox/Host-Only/Docker/TAP/TUN/Tailscale/ZeroTier/Loopback/Bluetooth 等虚拟/隧道网卡与 `169.254.*`/回环、带数字后缀的重复适配器名靠后、再按私有网段排序，最后退回 `127.0.0.1`；配置 `advertiseHost` 显式值仍优先且非法值不崩溃；`RelayServer.start()` 在暴露配对信息前完成一次解析，配对 URI、`pairing.json`、本地辅助接口与启动日志使用同一地址。新增默认路由/回退/配置覆盖/配对 URI 一致性测试（`test/tls.test.ts`、`test/http.test.ts`，共 110 项测试）。
- 2027-01-01：修复打包产物在真实 ESM 环境无法导入的问题（`Dynamic require of "crypto" is not supported`）：`scripts/build.mjs` 通过 esbuild banner 注入 `node:module` 的 `createRequire` 兼容层，使打包的 CJS 依赖（`ws`、`selfsigned`、`@peculiar/x509`、`pkijs` 等）对 Node 内置模块与可选包的 `require()` 正常工作；新增 `scripts/verify-bundle.mjs` 与 `npm run verify:bundle`（真实 ESM 导入、导出断言、假 ctx 的 `apply`、真实 TLS/HTTPS、loopback 配对与清理），CI/发布工作流在 build 后运行并在解包 tarball 后再次校验；`@deepseek-ai/schemastery` 作为 devDependency（`3.21.1-alpha.1`，不打包）用于类型检查与本地/CI 导入冒烟。

### Changed

- 2027-01-01：文档同步 preview 发布与真实 DSH 安装现状：`v0.1.0-preview.1`/`.2`/`.3` 已作为 GitHub Pre-release 发布（preview.1 因 ESM 导入问题作废）；用户授权后 preview.2 已安装到其 DSH profile 并激活（applied/enabled/active，真实 import/apply 通过）；preview.3（含多网卡 `advertiseHost` 修复 PR #8）已于 08:16:39Z 作为 GitHub Pre-release 发布（`Release Plugin` run `53111833591` success；asset `dsh-plugin-relay-0.1.0.tgz`，178,246 bytes，SHA-256 `8B1A6CE29D9804A693CDF2E8C33405ADEA1CB1995765AABA2777230266A3C759`），并经用户授权通过 GitHub Release URL 安装到真实 DSH profile（plugin_manager applied、无 warnings；DSH 进程监听 `0.0.0.0:48765`），验证 `/v1/local/pairing` 返回的 host 为默认路由物理网卡地址（preview.2 曾误选虚拟网卡地址，修复生效）；真机只读联调已验证配对成功、真实任务列表（10+ 条）、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰（使用 preview.2 临时指定可达 host）；修复版 APK + preview.3 最终真机复测、真机真实发送/取消/流式/长时运行、真实 Cordis 下 `ctx.effect` 停用/卸载清理与 Agent 事件实时流仍未验证；更新 AGENTS、README、AI_ONBOARDING、ROADMAP、ARCHITECTURE、PROJECT_STRUCTURE、PLUGIN_DEV、TESTING、DECISIONS、SECURITY、CONTRIBUTING 中过期的测试数（110）与“未在真实 DSH 加载/未安装/未发布”表述，明确真机写入路径、`ctx.effect` 清理、停用/卸载清理与正式发布仍未完成。
- 2027-01-01：文档从“文档与规划阶段”同步为“正式制作 / 首版已实现”：AGENTS、README、DECISIONS、ARCHITECTURE、PROJECT_STRUCTURE、PRODUCT、ROADMAP、TESTING、SECURITY、AI_ONBOARDING、CONTRIBUTING 与 PLUGIN_DEV 状态更新，逐项区分已验证与未验证。
- 2027-01-01：文档补充 Release Plugin 草稿发布流程、手动/标签行为与未实测的 tag 路径（README、TESTING、CONTRIBUTING、ARCHITECTURE、AGENTS、PROJECT_STRUCTURE）。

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

- 2026-12-31：创建仓库并添加 README（`47ada9f`）。
- 2026-12-31：建立插件仓库文档体系——`AGENTS.md`、AI 上手、项目结构、产品、架构、决策记录、路线图、贡献、安全与测试文档。
