# AGENTS.md — dsh-plugin-relay

本文件适用于 `dsh-plugin-relay` 仓库。工作区根目录的 `AGENTS.md` 与全局 `~/.dsh/AGENTS.md` 同时有效；发生冲突时，优先级为：用户当轮明确要求 > 全局规则 > 工作区根 `AGENTS.md` > 本文件。

## 先读什么

1. [`README.md`](README.md)
2. [`docs/AI_ONBOARDING.md`](docs/AI_ONBOARDING.md)
3. [`docs/DECISIONS.md`](docs/DECISIONS.md)
4. [`docs/PROJECT_STRUCTURE.md`](docs/PROJECT_STRUCTURE.md)
5. 涉及设计或安全时再读 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)、[`docs/PRODUCT.md`](docs/PRODUCT.md)、[`docs/SECURITY.md`](docs/SECURITY.md)

## 当前阶段硬约束

- 当前是文档与规划阶段（2026-12-31）。**用户明确确认方案前，不写插件实现代码、不创建插件包、不安装或启用插件、不修改用户 DSH profile / 配置。**
- 连接模型、MVP 能力、协议、认证方式、DSH 兼容范围等均为「待定」。可以写候选方案和取舍，不能把候选写成既定架构。
- 文档中的能力状态必须真实：没有运行验证的内容不得写「已实现」「可用」「已验证」。
- 本仓库是独立 GitHub 仓库，文档应自包含；不要用会失效的相对链接指向工作区根目录或其他子目录。引用工作区文档时写文档名，引用手机端时用 GitHub 链接。

## DSH 插件相关规则（开始实现后同样适用）

- 写任何 DSH 插件代码前，先加载 `dsh-doc` 技能，按当时本机安装的 DSH 版本查阅对应文档与源码；不要凭记忆写 Cordis / DSH API。
- 用实时 `cordis_inspect` 核对服务、事件、配置与客户端 Slot；签名或枚举值不确定时先查再写，不硬编码本地化名称或猜测枚举。
- 安装、启用、禁用、移除插件只通过 `plugin_manager` 等正式路径并取得用户明确授权；不要手改 profile 的 `package.json` 或 `cordis.patch.yml`。
- 插件包标识不要使用或模仿 `@deepseek`、`@deepseek-ai`、`@deepseek-harness` 等官方标识；包名、locale、详情与图标在首次交付前一并补齐。
- 在 `apply` 内用 `ctx.effect` / `ctx.on` 等可清理的方式注册资源；卸载或停用插件时不留悬挂监听、定时器、端口或文件句柄。
- 记录实现时验证过的 DSH 版本与兼容声明（`engines.dsh` 的规则先查 `dsh-doc`），不声称未测试的兼容性。

## 实现期的工程约定（方案确认后细化）

- 技术栈与构建工具待用户确认，不在文档阶段初始化。
- 一旦有代码，必须同时提供可重复执行的安装、构建、测试命令；命令写进 README / CONTRIBUTING，并在提交前实际执行。
- 代码行为变化时同步更新 `docs/PROJECT_STRUCTURE.md`（新增目录/文件）、`docs/ARCHITECTURE.md`（结构或数据流变化）、`docs/DECISIONS.md`（方案变化）和 `CHANGELOG.md`（用户可见变化）。
- 不引入未说明用途的依赖；新增依赖要说明理由，并检查许可证与安全公告。
- 安全要求只能写在 [`docs/SECURITY.md`](docs/SECURITY.md)，标为“要求/计划”；实现并通过负向测试后才能改为“已验证”。

## 安全红线

- 不提交或打印真实令牌、配对码、设备密钥、`.env`、签名文件、用户私有会话内容。
- 不提供绕过 DSH 权限与审批的“后门”能力；不把通用任意命令执行作为手机端接口。
- 不在日志中记录敏感载荷；调试信息脱敏。
- 不通过降低 TLS 校验、关闭认证或写死口令来让联调“先跑通”。

## 目录边界

- 只改本仓库文件；需要改手机端或工作区文档时，明确说明并单独处理，不在本仓库复制另一仓库的代码。
- 过程材料、一次性脚本和截图放工作区 `Other/`，不放本仓库；稳定且属于交付物的资料才迁入本仓库文档。

## Git 与交付约定

- 只 `git add` 本轮改动的文件，禁止 `git add -A`；每个仓库本轮提交一次。
- 提交 message：首行 `<type>: <本轮目标>`，空行后分条写清哪个文件、改了什么、为什么。类型用 `docs` / `feat` / `fix` / `test` / `refactor` / `security` / `chore`。
- 不提交 `node_modules`、构建产物、缓存、日志、凭据或本地路径。
- 不绕过失败的 hook；不改写已推送的共享历史。是否 push 以用户当轮要求为准。
- 收工前检查：文档/代码一致、测试证据真实、`git status` 只包含预期改动、没有敏感信息。
