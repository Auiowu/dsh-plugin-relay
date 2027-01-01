# 测试与验证 — 插件端

> 更新日期：2027-01-01  
> 当前状态：首版实现已合并（PR #3，`main` `5862e61`；ESM 修复 PR #7、多网卡选址修复 PR #8 已合并）。以下命令与结果在 2027-01-01 实际执行；自动化测试、测试内真实 HTTPS/WSS 与 fake DSH 已通过；`v0.1.0-preview.2` 已经用户授权安装到其 DSH profile 并激活（插件管理器 applied、enabled、active；真实 ESM import/apply 与数据目录生成通过）；`v0.1.0-preview.3` 已于 2027-01-01 作为 GitHub Pre-release 发布（`Release Plugin` run `53111833591` success；asset `dsh-plugin-relay-0.1.0.tgz`，178,246 bytes，SHA-256 `8B1A6CE29D9804A693CDF2E8C33405ADEA1CB1995765AABA2777230266A3C759`），并经用户授权通过 GitHub Release URL 安装到真实 DSH profile（plugin_manager applied、无 warnings；DSH 进程监听 `0.0.0.0:48765`），验证 `/v1/local/pairing` 返回的 host 为默认路由物理网卡地址（多网卡 `advertiseHost` 修复生效）；真机只读联调已验证配对成功、真实任务列表 10+ 条、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰（使用 preview.2 临时指定可达 host）；真机真实发送/取消/流式/长时运行、修复版 APK + preview.3 最终复测、`ctx.effect` 真实清理、停用/卸载清理与性能压测**尚未验证/进行中**。

## 1. 实际可执行的命令与 2027-01-01 结果

### 插件（仓库根目录，Node.js ≥ 24）

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run verify:bundle
npm pack --dry-run
```

本次实测结果：

- `npm ci`：成功安装开发依赖（`typescript`、`esbuild`、`ajv`、`selfsigned`、`ws`、`@types/node`、`@types/ws`、`@deepseek-ai/schemastery`，后者仅用于类型检查与构建导入冒烟，不打包）。
- `npm run typecheck`（`tsc --noEmit`）：通过，无类型错误。
- `npm test`：8 个测试文件、**110 项通过 / 0 失败 / 0 跳过**（`tests 110`、`pass 110`、`fail 0`）；本地执行使用 Node v26.14.0（满足 `engines.node >=24`），CI 使用 Node 24。
- `npm run build`：成功，输出 `dist/index.js`（单文件 ESM，v0.1.0，约 1.1 MB；`ws`/`selfsigned` 已打包，`@deepseek-ai/*` 与 Node 内置模块 external；banner 注入 `node:module` 的 `createRequire` 兼容打包内 CJS 依赖的动态 `require`）。
- `npm run verify:bundle`：通过——从真实 ESM 文件导入 `dist/index.js`，断言 `apply`/`name`/`inject`/`Config` 与默认配置；用假 Cordis ctx 执行 `apply`（只记录 `ctx.on`/`ctx.effect`，不连真实 DSH），真实生成 TLS 证书并在 `127.0.0.1` 临时端口启动 HTTPS，验证 `/v1/info` 与带本地口令的 `/v1/local/pairing`，再执行清理并确认无 error 日志。
- `npm pack --dry-run`（触发 `prepack` 再 build）：通过，10 个文件：`README.md`、`cordis.patch.yml`、`dist/index.js`、`docs/DETAIL.md`、`docs/DETAIL.zh.md`、`docs/preview.svg`、`icon.svg`、`locale/en.json`、`locale/zh.json`、`package.json`；生成 `dsh-plugin-relay-0.1.0.tgz`。

### 协议契约（`protocol/` 目录，Node ≥ 20）

```sh
cd protocol
npm ci
npm run validate
```

本次实测输出：`契约校验通过：28/28 个 valid fixtures 通过 schema 与语义检查；5/5 个 invalid fixtures 被正确拒绝；manifest 覆盖全部 fixture 文件。`

## 2. CI/CD 工作流

| 工作流 | 文件 | 触发 | 行为 | 已核对的运行 / 验证状态 |
| --- | --- | --- | --- | --- |
| `Plugin CI` | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) | `pull_request`、push `main`、`workflow_dispatch` | 作业 `Typecheck, test, build, pack (Node 24)`：`npm ci` → typecheck → test → build → `npm run verify:bundle` → `npm pack --dry-run` → `npm pack --pack-destination dist` → 解包 tarball、比对 `dist/index.js` 一致并再次导入冒烟 → 上传 `dist/*.tgz` 为 `dsh-plugin-relay-bundle`（`if-no-files-found: error`） | PR #3 run `53103215538`（head `3dc6df8`）success；`main` `5862e61` run `53103531392` success；`main` `1659c65` run `53105800991` success |
| `Release Plugin` | [`.github/workflows/release.yml`](../.github/workflows/release.yml) | push 标签 `v*`、`workflow_dispatch` | `build` job `Build, test and pack`：`npm ci` → typecheck → test → build → `npm run verify:bundle` → `npm pack --pack-destination dist` → 解包 tarball、比对 `dist/index.js` 一致并再次导入冒烟 → 上传 `dsh-plugin-relay-bundle`（`dist/*.tgz`，保留 14 天）；`release` job `Draft GitHub Release (tags only)` 仅在 push `v*` tag 时运行，用 `gh release create --draft --generate-notes --title "dsh-plugin-relay <tag>"` 创建草稿 Release 并附 `dist/*.tgz`，同 tag 已有 Release（草稿或已发布）时拒绝覆盖 | 2027-01-01 `main`（`1659c65`）手动 `workflow_dispatch` run `53105863884` success：`build` 成功、`release` job **skipped**、未创建任何 Release；**真实 `v*` tag → 草稿 Release 路径未实测** |

- `Release Plugin` 顶层权限 `contents: read`，仅 `release` job 申请 `contents: write`；手动 `workflow_dispatch` 或普通 push 只构建/上传 artifact，不创建 Release。
- 工作流只创建草稿，不自动发布；无签名配置、无 npm 发布配置；许可证与分发方式（D6 / P-109）仍待定。
- `main` 受保护：合并需 PR + 独立评审 + CI 绿，作者不得自行合并；CI 工件不入库。

## 3. 测试覆盖范围（8 个文件 / 110 项）

| 测试文件 | 覆盖内容 |
| --- | --- |
| `test/pairing.test.ts` | 配对码 256-bit base64url、TTL、一次性消费、错误 5 次作废、4 次失败后正确码仍可用、新码使旧码失效、禁用配对、URI 往返（含 IPv6/name 省略）、滑动窗口限流、设备存储只存令牌哈希与撤销 fail-closed、回环辅助接口守卫 |
| `test/tls.test.ts` | 局域网 IPv4 排序、`advertiseHost` 选择（默认路由探测优先、探测失败回退排除虚拟/隧道/链路本地网卡、带数字后缀适配器靠后、配置显式值优先且非法值不崩溃）、探测不抛错、证书 SAN、首启生成与持久化指纹稳定、损坏/过期轮换、真实 TLS 握手（127.0.0.1） |
| `test/http.test.ts` | 协议版本头、未认证/错误认证、认证先于路由、405 `Allow`、配对流程与本地设备管理、配对 schema/IP 限流/失败作废/TTL/统一失败体、`localControl:false`、会话筛选分页与游标、快照/事件 seq 不变量、消息字段校验/幂等/冲突、取消、设置 GET/PATCH 与能力降级、模型/团队选项降级、设备限流 429 + `Retry-After`、日志与 `pairing.json`/`devices.json` 不泄露明文、内部错误不回显堆栈、本地口令（缺失/错误/仅回环/关闭）、口令持久化与常量时间校验及格式修复、撤销持久化失败 fail-closed、解析后的 advertiseHost 与配对 URI/`pairing.json` 一致（含解析器抛错回退） |
| `test/ws.test.ts` | upgrade 拒绝（缺凭据/错误版本/未知路径）、hello 必需且版本不符 `4426`/非法 `1008`、5 秒无首帧 `4408`、订阅回放/跨会话实时事件与 delta、resync（`seq_ahead`/`backlog_exceeded`/`gap_unavailable`/会话删除）、订阅不存在会话 `4404`、非法帧 error 与重复违规 `1008`、>2 MiB 帧 `1009`、撤销后 upgrade 401 与在线连接 `4403`、空闲 45 秒 `4408`、控制帧洪泛 `4429` |
| `test/connection.test.ts` | 单连接状态机的确定性驱动：hello、订阅/退订、回放边界、delta、心跳/空闲、背压与关闭码 |
| `test/adapter-events.test.ts` | 事件映射与 seq 连续、未知/不映射 DSH 事件推进游标且不重复全量扫描、助手 delta 与 `a_<turn>_<step>` 对齐、原生 `user/message` 先到时不重复、prompt 拒绝清除 in-flight、并发同 `clientMessageId` 共享结果、`dispose` 幂等释放 |
| `test/settings.test.ts` | PATCH 解析：同模型保留推理、换模型取新默认、同模型+推理校验、`reasoning:null` 取默认、未知模型 `invalid_request`、不支持模型/团队 `not_supported`、团队/并行上限范围、当前设置修复 |
| `test/dsh-backend.test.ts` | 使用 fake Host 服务的 DSH 适配层：会话列表/工作区/选项、快照/事件、消息与取消、设置读写（不调用全局 `selectModel`）、团队降级、错误映射 |

辅助文件：`test/contract.ts`（读取 `protocol/schema/v1` 与 fixtures 做契约校验）、`test/helpers.ts`（fake backend/DSH、TLS 与测试工具）。

## 4. 已验证与未验证

**已验证（自动化测试 + 实测命令 + CI）**：上述 110 项测试；协议契约 28/28 valid 与 5/5 invalid；typecheck；build；pack 10 个文件；Plugin CI PR 与 `main` 均绿。测试内使用真实 `node:https`/`ws` 与自签证书完成握手和协议交互，并使用 fake DSH 验证适配层；**这些不等于真实 DSH 进程内运行**。真实 DSH 侧目前确认了 preview.2/preview.3 的授权安装/激活、ESM import/apply、数据目录生成与 preview.3 多网卡 `advertiseHost` 修复，以及真机只读联调（配对成功、真实任务列表 10+ 条、真实会话历史与工具卡、真实模型名/推理档渲染、团队不支持置灰）；其余运行时行为与真机写入路径仍未验证。

**未覆盖 / 未验证（不得写成已验证）**：

- 真机侧：真实发送/取消/流式/重连/撤销与长时运行、修复版 APK + preview.3 最终真机复测；停用/卸载/升级与 `ctx.effect` 真实清理、`ctx.get` 可选服务注入、`ctx.on("agent/assistant-stream")` 真实负载、Plugin Manager 对 `locale/*.json`、详情（`DETAIL*.md`）、图标与预览图的渲染（preview.2 已确认授权安装/激活与 import/apply；preview.3 已确认授权安装与多网卡 `advertiseHost` 选址；真机只读联调已验证配对、任务列表、会话历史与工具卡、模型/推理档渲染、团队不支持置灰）。
- 真实 `sessionController.prompt` 行为（真机真实发送）、`resolveAgent` 在冷会话上的行为、真实模型目录/推理档位的写入与设置变更、`observeState`/`pendingInput` 时序。
- 长会话历史与冷读性能、真实慢消费者/弱网背压压测、多设备并发、断网/换 IP/休眠恢复。
- App 端指纹 pin 的完整客户端链路与契约测试结果（真机只读配对已成功；证书轮换后的行为未验证）。
- Windows 文件权限（ACL 继承与 0600 chmod 的差异）、真实卸载/升级后的凭据迁移与数据目录清理。
- 发布/安装体验：preview.2/preview.3 经 DSH 插件管理器安装到真实环境已确认（授权安装、applied/enabled/active；preview.3 使用 GitHub Release URL）；升级/回滚到后续版本、正式发布/上架未验证。
- 真实 `v*` tag 触发 `Release Plugin` 创建草稿 GitHub Release，以及同 tag 已有 Release 时拒绝覆盖的路径（仅手动 `workflow_dispatch` 冒烟验证了 build 成功与 release job skipped）。

## 5. 环境矩阵（当前已知）

| 维度 | 当前状态 |
| --- | --- |
| DSH 版本与安装形态 | 按 DSH Desktop `0.4.1-alpha.1` 源码核对并声明 `engines.dsh: ^0.4.1-alpha.1`；preview.2/preview.3 在 DSH Desktop 0.4.1-alpha.1 的授权安装/激活、import/apply 与多网卡 `advertiseHost` 选址已验证，其他版本与更多能力待验证（P-110） |
| Node.js | 声明 `>=24`；CI 使用 Node 24（ubuntu-latest）；本地一次实测 Node v26.14.0 / npm 11.21.3 |
| 操作系统 | CI 为 Ubuntu；本地为 Windows；插件目标系统与 Windows ACL 行为待真实环境验证 |
| 连接模型 | 局域网直连：HTTPS + WSS 同一 TLS 端口，默认 `48765`，无中继 |
| 手机端 | Android（另一仓库）：真机只读联调已验证配对成功、真实任务列表 10+ 条、真实会话历史与工具卡、真实模型名/推理档（Off/Low/High/Max）渲染、团队不支持置灰（使用 preview.2 临时指定可达 host）；真机真实发送/取消/流式/长时运行与修复版 APK + preview.3 最终复测待验证；iOS 未规划 |

## 6. 证据要求与失败处理

- 记录：日期、DSH/Node 版本、操作系统、执行的命令或步骤、实际结果、与预期的差异；不粘贴真实令牌、配对码、secret 或私有会话原文。
- 测试失败就写失败与复现方式；修复后重跑并保留新结果；不绕过失败的 hook 或必需检查。
- 截图可作辅助，但接口与安全结论必须有可复现测试或清晰的手工步骤。
- 只有完成真实环境验证并记录证据后，才把对应条目从「未验证」改为「已验证」，并同步 [`SECURITY.md`](SECURITY.md)、[`ARCHITECTURE.md`](ARCHITECTURE.md)、[`ROADMAP.md`](ROADMAP.md) 与 `CHANGELOG.md`。
