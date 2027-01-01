# 贡献指南

> 更新日期：2027-01-01  
> 当前状态：正式制作阶段；协议 v1 与插件首版 0.1.0 已合并（PR #3，`main` `5862e61`）。以下流程适用于所有代码、协议与文档改动。

## 开始前

1. 阅读 [`../README.md`](../README.md)、[`../AGENTS.md`](../AGENTS.md)、[`AI_ONBOARDING.md`](AI_ONBOARDING.md)、[`DECISIONS.md`](DECISIONS.md)、[`PROJECT_STRUCTURE.md`](PROJECT_STRUCTURE.md)。
2. 确认改动属于哪个模块与写入范围；涉及架构、协议、安全时先读 [`ARCHITECTURE.md`](ARCHITECTURE.md)、[`SECURITY.md`](SECURITY.md)、[`PLUGIN_DEV.md`](PLUGIN_DEV.md) 与 [`../protocol/README.md`](../protocol/README.md)。
3. 需要用户决定的事项（如许可证/分发、后续 UI 形态）先记录待定，不替用户拍板。

## 开发环境与命令

需要 Node.js ≥ 24（协议校验脚本要求 Node ≥ 20）。

```sh
# 仓库根目录：插件开发与验证
npm ci
npm run typecheck
npm test
npm run build
npm pack --dry-run

# 协议契约校验
cd protocol
npm ci
npm run validate
```

当前基线：typecheck 通过；8 个测试文件、110 项测试全部通过；build 输出单文件 ESM `dist/index.js`；pack 10 个文件；协议 28/28 valid、5/5 invalid。测试使用 fake backend 与 fake DSH，不需要真实 DSH、外网或用户 profile。

## 分支、PR 与评审

- 从最新 `main` 建独立分支（如 `feat/...`、`fix/...`、`docs/...`）与 worktree 开发；不在 `main` 或共享主工作树直接开发；worktree 放仓库外临时工作区，不提交。
- 只暂存本模块写入范围内的文件，禁止 `git add -A`；不提交 `node_modules/`、`dist/`、`*.tgz`、覆盖率、日志、凭据或构建产物。
- 提交信息首行 `<type>: <本轮目标>`，类型用 `docs`、`feat`、`fix`、`test`、`refactor`、`security`、`chore`；空行后分条说明哪个文件、改了什么、为什么；使用 GitHub noreply 提交身份。
- 完成后推送模块分支，向 `main` 提 PR；描述写清改动摘要、验证命令与结果、未验证项、关联 Timeline；不写本机绝对路径/用户名。
- 每个 PR 必须由独立于作者的评审子代理审查，并经 `Plugin CI`（检查名 `Typecheck, test, build, pack (Node 24)`）通过后才能合并；作者不得自行合并。
- `main` 受保护：不直接推送 `main`，不 force push 共享分支，不绕过失败的 hook 或必需检查。CI 产出的 `dsh-plugin-relay-bundle` `.tgz` 作为 Actions 工件，不提交进仓库。
- 评审不通过时由原负责子代理按失败证据修改，不默认重做或另起代理覆盖。

## 代码、协议与测试

- 新行为需要测试；修复缺陷先补能复现的测试（可行时）。测试使用 `node --test` 与原生 TypeScript 类型擦除，不随意引入测试框架。
- 协议契约唯一权威是 `protocol/`：任何字段、枚举、接口、错误码、WS 帧或语义变化，先在 `protocol/` 改 `v1.md`、`schema/v1/`、`fixtures/v1/`（含 `manifest.json` 与 invalid）与校验脚本，运行 `npm run validate`，再同步 `src/`、`test/` 与文档；App 仓库随后单独同步 vendor 快照。
- 安全相关改动必须补对应正向/负向测试，并把 [`SECURITY.md`](SECURITY.md) 中相应条目的状态改为真实结果（已验证 / 部分验证 / 未验证），同步 [`TESTING.md`](TESTING.md)。
- 接口或行为变化同步更新 [`ARCHITECTURE.md`](ARCHITECTURE.md)、[`PROJECT_STRUCTURE.md`](PROJECT_STRUCTURE.md)（涉及目录/文件时）、[`PLUGIN_DEV.md`](PLUGIN_DEV.md)（实现细节）与 [`../CHANGELOG.md`](../CHANGELOG.md)。
- DSH 相关改动先加载 `dsh-doc` 按当前安装版本核对 API；注明验证过的 DSH 版本，不声称未测试的版本兼容性（本仓库当前按 Desktop `0.4.1-alpha.1` 核对）。
- 新增依赖说明用途、许可证与为何不能用现有能力替代；不引入未说明用途的依赖。

## 文档与决策

- 文档用简体中文，结论先行，日期用 `YYYY-MM-DD`，链接用仓库相对路径或 GitHub 链接。
- 改变范围、架构、接口或安全要求时，先更新决策记录（本仓库 [`DECISIONS.md`](DECISIONS.md) 或工作区级），再改设计与计划文档。
- 不编造命令、版本、测试结果、PR 号或提交哈希；引用外部事实注明来源；未验证项明确标出。
- 不在仓库放临时脚本、草稿、截图、日志或 worktree；它们放仓库外的临时工作区，稳定且属于交付物的资料才迁入本仓库文档。

## 隐私与路径规则

- 文档、提交信息、PR 描述、测试与截图中不得出现本机绝对路径、用户名、主机名或本机工具路径。
- 使用仓库相对路径、GitHub 链接与占位符：`<repo>`、`<dataDir>`、`$DSH_HOME`、`<secret>`、`127.0.0.1`、`example.com`；数据目录统一写 `<dataDir>`（默认 `$DSH_HOME/data/dsh-plugin-relay`）。
- 不提交或打印真实令牌、配对码、设备密钥、本地控制口令、`.env`、签名证书/私钥或用户会话原文；示例使用占位值。

## 安全与敏感信息

- 发现安全问题时不要在公开 Issue 放利用细节或真实凭据；通过仓库的私密漏洞报告渠道联系维护者（若未启用，先私下联系仓库所有者）。
- 未经用户明确授权，不把插件安装/启用到用户现有 DSH profile，不改用户 profile 或配置；运行真实插件前先确认授权与影响。

## 验证证据

- 按 [`TESTING.md`](TESTING.md) 执行并记录：执行了什么、环境版本、实际结果、未验证项；不把未运行写成通过。
- 自动化测试、测试内真实 HTTPS/WSS 与 fake DSH 不等于真实 DSH 运行时或真机联调；真实 DSH 侧目前确认了 preview.2/preview.3 的授权安装/激活、import/apply 与 preview.3 的多网卡 `advertiseHost` 选址（配对 URI host 为默认路由物理网卡地址），其余运行时与真机结论必须等后续验证后更新。

## 发布与打包

- 本地打包用 `npm pack --pack-destination dist`；CI 产物以 Actions 工件 `dsh-plugin-relay-bundle` 形式提供，不提交 `.tgz`。
- 发布工作流 [`.github/workflows/release.yml`](../.github/workflows/release.yml)（`Release Plugin`）：push `v*` tag 时构建并创建**草稿** GitHub Release（`--draft --generate-notes`，附件 `dist/*.tgz`，同 tag 已存在 Release 时拒绝覆盖）；手动 `workflow_dispatch` 或普通 push 只构建/上传 artifact，不创建 Release。
- 该工作流只创建草稿，不自动发布；无签名配置、无 npm 发布配置。发布流程/工作流变更需独立评审与 CI；真实 `v*` tag 路径尚未实测。分发方式（D6 / P-109）待定。

## 许可证

尚未选定（工作区 D6 / P-109 待定）。当前 `package.json` 为 `private: true`、`license: UNLICENSED`；许可证确定前，贡献内容默认随仓库由所有者保留全部权利；不发布到 npm 或插件市场。
