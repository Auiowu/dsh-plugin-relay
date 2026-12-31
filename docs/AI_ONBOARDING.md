# AI 上手 — dsh-plugin-relay

> 写给刚加入本仓库的 AI / 协作者。先读本文件恢复上下文，再按需进入细节文档。  
> 更新日期：2026-12-31

## 30 秒了解

- **这个仓库是什么**：让手机 APP 连接远程电脑上 DeepSeek Harness（DSH）的 DSH 插件。
- **现在在哪**：刚建好仓库和文档，处于 Phase 0 → Phase 1；没有一行插件实现代码，也没有可安装包。
- **谁定方案**：用户。连接方式、MVP 范围、认证配对、手机平台、中继归属都还没有确认；AI 负责整理选项和记录决定，不替用户拍板。
- **下一步**：用户给出方案方向 → 记录决策 → Phase 2 用最小实验验证 DSH 插件能力与连接假设 → 再写 MVP。

## 阅读顺序

1. 本文件。
2. [`../AGENTS.md`](../AGENTS.md)：硬规则（当前阶段不写实现、DSH 插件规范、安全红线、Git 约定）。
3. [`DECISIONS.md`](DECISIONS.md)：哪些已经确认、哪些仍待定。
4. [`PROJECT_STRUCTURE.md`](PROJECT_STRUCTURE.md)：文件在哪、改什么要同步什么。
5. 按任务继续读：[`PRODUCT.md`](PRODUCT.md)、[`ARCHITECTURE.md`](ARCHITECTURE.md)、[`ROADMAP.md`](ROADMAP.md)、[`SECURITY.md`](SECURITY.md)、[`TESTING.md`](TESTING.md)、[`CONTRIBUTING.md`](CONTRIBUTING.md)。
6. 需要工作区全局信息时，看上一级工作区的 `README.md`、`PLAN.md`、`docs/ARCHITECTURE.md`、`docs/GLOSSARY.md`（不随本仓库分发）。

## 当前可以安全做的事

- 阅读仓库、工作区文档与其他仓库（只读）。
- 把待决问题整理成有取舍的选项，标明对两端的影响，交给用户选择。
- 修正文档错误、补充链接、维护结构说明。
- 在用户明确要求下，把调研结论写到工作区 `Other/reference/`。

## 现在不能做的事

- 不写插件实现代码、不建插件包清单、不安装/启用任何插件、不改用户 DSH profile 或配置。
- 不选技术栈或连接方式；不把候选方案写进文档当成结论。
- 不向手机端仓库复制代码或建立未确认的协议契约。
- 不声称任何能力“能用”“安全”或“已验证”。

## 开始实现前必须确认的问题

| 问题 | 去哪里看 | 当前状态 |
| --- | --- | --- |
| 手机与电脑之间走直连、中继还是混合？ | 工作区根 `PLAN.md` D1；[`ARCHITECTURE.md`](ARCHITECTURE.md) | 待定 |
| MVP 开放哪些会话能力？ | [`PRODUCT.md`](PRODUCT.md)；工作区根 `PLAN.md` D2 | 待定 |
| 首次配对和设备认证怎么做？ | 工作区根 `PLAN.md` D4；[`SECURITY.md`](SECURITY.md) | 待定 |
| 若需要中继，中继放哪、谁部署？ | 工作区根 `PLAN.md` D5 | 待定（依赖 D1） |
| 支持哪些 DSH 版本与安装形态？ | [`DECISIONS.md`](DECISIONS.md) 待决项 | 待定 |
| 协议契约的权威位置在哪？ | 工作区根 `PLAN.md`；[`DECISIONS.md`](DECISIONS.md) | 待定 |
| 许可证是什么？ | [`README.md`](../README.md)、工作区根 `PLAN.md` D6 | 待定 |

## DSH 相关工作的特别提醒

- 开始写任何 DSH 插件代码前，先加载 `dsh-doc` 技能，按当前安装版本读文档并查实时 Inspect；DSH API 会演进，不要依赖记忆或旧示例。
- 2026-12-31 对本机 DSH 的只读调研（版本 `0.4.1-alpha.1`、可用 Host 服务概览）放在工作区 `Other/reference/dsh-plugin-research.md`，仅作参考，实现时必须重新核对。
- 插件跑在用户的 DSH 进程里；任何安装、配置变更、网络监听都会影响真实环境，必须先得到用户明确授权。

## 当用户确认一个方案时

1. 在 [`DECISIONS.md`](DECISIONS.md) 写清决定、备选和影响（跨仓库决定还要写工作区根 `DECISIONS.md`）。
2. 更新工作区根 `PLAN.md` 的待决策表与阶段；更新本仓库 [`ARCHITECTURE.md`](ARCHITECTURE.md)、[`PRODUCT.md`](PRODUCT.md)、[`ROADMAP.md`](ROADMAP.md)、[`SECURITY.md`](SECURITY.md) 中受影响的部分。
3. 如果涉及两端的接口，先在约定的权威位置写清契约，再写实现。
4. 从 Phase 2 技术验证开始，验证记录要有可复现步骤与真实结果，不把预期写成结果。

## 交付时的自检

- [ ] 是否只改了本仓库文件，工作区 `Other/` 的临时材料没有混入？
- [ ] 有没有把待定项误写成已确认？
- [ ] 文档中新增的命令、路径、测试结果是否实际执行/核对过？
- [ ] 用户可见变化是否记入 [`../CHANGELOG.md`](../CHANGELOG.md)？
- [ ] 是否只 `git add` 了本轮文件并写好提交说明？
