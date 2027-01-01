# AI 上手 — dsh-plugin-relay

> 写给刚加入本仓库的 AI / 协作者。先读本文件恢复上下文，再按需进入细节文档。  
> 更新日期：2027-01-01

## 30 秒了解

- **这个仓库是什么**：让 Android 手机 APP 通过局域网直连远程电脑上 DeepSeek Harness（DSH）的 Host 插件。
- **现在在哪**：正式制作阶段。协议 v1 已合并（PR #1、#2）；插件首版 `0.1.0` 已实现并合并（PR #3，`main` `5862e61`），ESM 导入修复（PR #7）与多网卡 `advertiseHost` 修复（PR #8）已合并；`v0.1.0-preview.1`/`.2` 已作为 GitHub Pre-release 发布（preview.1 因 ESM 导入问题作废），用户授权后 `v0.1.0-preview.2` 已安装到其 DSH profile 并激活（applied、enabled、active，真实 import/apply 通过）；`v0.1.0-preview.3`（含多网卡选址修复）已发布并经用户授权通过 GitHub Release URL 安装到真实 DSH profile（applied、无 warnings），验证 `/v1/local/pairing` 的 host 为默认路由物理网卡地址；真机只读联调已验证配对成功、真实任务列表 10+ 条、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰（使用 preview.2 临时指定可达 host）；修复版 APK + preview.3 最终真机复测、真机真实发送/取消/长时运行、`ctx.effect` 真实清理与停用/卸载验证进行中。
- **已验证**：typecheck、110/110 自动化测试（8 个文件，fake DSH / fake backend + 测试内真实 HTTPS/WSS）、build（单文件 ESM）、`verify:bundle`（真实 ESM 导入 + 假 ctx `apply` + TLS/HTTPS/loopback 配对/清理）、`npm pack --dry-run`（10 个文件）、协议 28/28 valid + 5/5 invalid；`Plugin CI` 在 PR 与 `main` 均为绿；真实 DSH 中 preview.2 的授权安装/激活、ESM import/apply 与数据目录生成已确认；`v0.1.0-preview.3` 已经用户授权安装到真实 DSH（applied）并验证多网卡 `advertiseHost` 修复（配对 URI host 为默认路由物理网卡地址）；真机只读联调已验证配对成功、真实任务列表（10+ 条）、真实会话历史与工具卡片、真实模型名/推理档（Off/Low/High/Max）渲染与团队不支持置灰。
- **未验证 / 进行中**：真机真实发送/取消/流式/重连/撤销与长时运行、修复版 APK + preview.3 最终真机复测；真实 Cordis 下 `ctx.effect` 停用/卸载清理、Agent 事件实时流、可选服务注入、Plugin Manager locale/详情/图标渲染、真实模型目录/冷会话/长历史/慢消费者/多设备并发未实测；未正式发布/上架；真实 `v*` tag 草稿 Release 路径未实测。
- **谁定方案**：用户。技术实现按已接受决定 P-004–P-009 推进；许可证与分发（D6 / P-109）、后续配对 UI（P-108）、真实兼容范围（P-110）仍待定。
- **下一步**：真机完整端到端联调（App 配对/流式/重连/撤销）→ `ctx.effect` 清理与 `agent/assistant-stream` 真实负载、停用/卸载/升级验证 → 性能与慢消费者压测 → 正式发布/安装体验与许可证分发。

## 阅读顺序

1. 本文件。
2. [`../AGENTS.md`](../AGENTS.md)：硬规则（正式制作阶段约束、开发命令、PR/评审/CI 门禁、隐私路径、DSH 插件规范、安全红线）。
3. [`DECISIONS.md`](DECISIONS.md)：已接受决定 P-001–P-009 与仍待定项 P-108–P-110。
4. [`PROJECT_STRUCTURE.md`](PROJECT_STRUCTURE.md)：实际文件在哪、改什么要同步什么。
5. 按任务继续读：[`ARCHITECTURE.md`](ARCHITECTURE.md)、[`PLUGIN_DEV.md`](PLUGIN_DEV.md)、[`SECURITY.md`](SECURITY.md)、[`TESTING.md`](TESTING.md)、[`PRODUCT.md`](PRODUCT.md)、[`ROADMAP.md`](ROADMAP.md)、[`CONTRIBUTING.md`](CONTRIBUTING.md)。
6. 需要工作区全局信息时，看上一级工作区的 `README.md`、`PLAN.md`、`docs/ARCHITECTURE.md`、`docs/GLOSSARY.md`（不随本仓库分发）。

## 当前可以安全做的事

- 阅读仓库、协议与文档（只读）；运行 `npm ci`、typecheck、test、build、pack 与协议校验。
- 在独立分支与 worktree 中修改 `src/`、`test/`、`docs/`、`README.md`、`AGENTS.md`、`CHANGELOG.md` 等职责范围内的文件，并补测试与文档。
- 整理未验证项、性能与真机联调计划；修正文档错误、补充链接与结构说明。

## 现在不能做的事

- 未经用户明确授权，安装/启用/停用插件到用户现有 DSH profile，或修改用户 profile/配置。
- 绕过 PR、独立评审或 `Plugin CI` 直接推送 `main`；force push 共享分支；绕过失败的 hook 或必需检查。
- 在文档/提交/PR 中写本机绝对路径、用户名、主机名、真实 secret、令牌、配对码或私有会话原文。
- 把未验证项（真实 DSH 加载、真机、性能等）写成“已验证/已实现”；或声称尚未发布的版本已发布。
- 修改 `protocol/` 契约却不更新 schema/fixtures/校验脚本，或静默偏离协议。

## 已确认与仍待定

| 问题 | 结论 / 去向 | 状态 |
| --- | --- | --- |
| 连接模型 | 局域网直连，HTTPS + WSS 同端口默认 48765，无中继（P-004） | 已接受（工程决定） |
| 首版能力范围 | 配对/设备、会话列表/快照/事件、消息幂等、取消、会话设置、WS 流式；团队与并行上限降级为 409；审批不代批（P-007） | 已接受（工程决定） |
| 配对与认证 | 自签 TLS + 指纹 pin；一次性配对码；设备令牌只存哈希；仅回环本地辅助接口 + 本机口令（P-005） | 已接受（工程决定） |
| 协议权威 | `protocol/` 唯一权威，v1 + schema + fixtures + 校验脚本（P-006） | 已接受（工程决定） |
| 版本与发布 | 0.1.0、private、UNLICENSED；preview.1/.2/.3 已作为 GitHub Pre-release 发布，preview.2/preview.3 经用户授权安装并激活（preview.3 验证多网卡 `advertiseHost` 修复）；正式发布与真机完整验证未完成（P-009） | 已接受（工程决定） |
| 配对入口的桌面 UI 形态 | 当前仅回环辅助接口；专用 UI/二维码未做 | 待定（P-108） |
| 许可证与分发方式 | 工作区 D6 | 待定（P-109） |
| 真实 DSH 兼容范围 | 已声明 `engines.dsh: ^0.4.1-alpha.1`；preview.2/preview.3 在 DSH Desktop 0.4.1-alpha.1 加载/激活已验证（preview.3 验证多网卡选址），其他版本与能力待验证 | 待定（P-110） |

## DSH 相关工作的特别提醒

- 改任何 DSH 插件代码前，先加载 `dsh-doc` 技能，按当前安装版本读文档并查实时 Inspect；当前实现按 DSH Desktop `0.4.1-alpha.1` 源码核对，不依赖记忆或旧示例。
- 2026-12-31 对本机 DSH 的只读调研放在工作区参考资料中，仅作参考；实现与联调时必须重新核对。
- 插件跑在用户的 DSH 进程里；任何安装、配置变更、网络监听都会影响真实环境，必须先得到用户明确授权。
- 首版开发命令（仓库根目录，Node ≥ 24）：`npm ci`、`npm run typecheck`、`npm test`、`npm run build`、`npm pack --dry-run`、`npm run clean`；协议：`cd protocol && npm ci && npm run validate`。

## 工作流程

1. 从最新 `main` 建独立分支与 worktree（worktree 在仓库外的临时工作区，不提交）；只改职责范围内文件。
2. 先读相关决策与文档；协议或行为变化先补测试/先改契约（如适用）。
3. 本地运行 typecheck、test；改动构建/打包时运行 build 与 pack；协议改动运行 `npm run validate`。
4. 只 `git add` 本模块文件；提交首行 `<type>: <目标>`，空行后分条说明改动与原因，使用 noreply 身份，不写本机路径。
5. 推送模块分支并向 `main` 提 PR，写明改动、验证命令与真实结果、未验证项与 Timeline。
6. 等待独立评审子代理与 `Plugin CI` 通过；作者不自行合并；评审不通过按归属回派原负责子代理修改。

## 交付时的自检

- [ ] 是否只改了本仓库职责范围内的文件，未改用户 profile/配置，未混入临时材料或构建产物？
- [ ] 是否把未验证项误写成已验证？是否区分了自动化测试与真实 DSH/真机？
- [ ] 文档中新增的命令、路径、测试结果是否实际执行/核对过？
- [ ] 文档、提交、PR 中是否没有本机绝对路径、用户名、主机名、真实凭据？
- [ ] 用户可见变化是否记入 [`../CHANGELOG.md`](../CHANGELOG.md)？
- [ ] 是否只 `git add` 了本轮文件并写好提交说明？是否经过独立评审与 CI（不自行合并）？
