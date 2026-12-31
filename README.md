# dsh-plugin-relay

> 让手机 APP 连接远程电脑上的 DeepSeek Harness（DSH）的插件。

## 状态

- **阶段**：Phase 0 文档基线已完成；Phase 1 方案决策待开始。
- **实现**：尚无插件代码、无可安装的包、没有任何可运行能力。当前仓库只有文档。
- **未定**：连接模型、MVP 能力范围、配对认证方式、中继归属、支持的 DSH 版本、许可证（见 [`docs/DECISIONS.md`](docs/DECISIONS.md) 与工作区根目录的 `PLAN.md`）。

## 定位

- 运行在远程电脑的 DSH 一侧，把 DSH 的能力安全地提供给手机 APP。
- 与手机端仓库 [Auiowu/DSH-Relay](https://github.com/Auiowu/DSH-Relay) 配合工作；两端协议与连接方式尚未确定。
- 不实现手机 UI；不绕过 DSH 自身的权限与审批。

## 文档导航

| 想了解 | 先读 |
| --- | --- |
| AI 在本仓库工作的硬规则 | [`AGENTS.md`](AGENTS.md) |
| 新加入的 AI 如何快速接手 | [`docs/AI_ONBOARDING.md`](docs/AI_ONBOARDING.md) |
| 目录与文档结构 | [`docs/PROJECT_STRUCTURE.md`](docs/PROJECT_STRUCTURE.md) |
| 产品目标、候选能力与边界 | [`docs/PRODUCT.md`](docs/PRODUCT.md) |
| 插件侧架构现状与待决问题 | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| 本仓库已确认的决定 | [`docs/DECISIONS.md`](docs/DECISIONS.md) |
| 分阶段里程碑 | [`docs/ROADMAP.md`](docs/ROADMAP.md) |
| 贡献流程与提交约定 | [`docs/CONTRIBUTING.md`](docs/CONTRIBUTING.md) |
| 安全威胁与设计要求（未实现） | [`docs/SECURITY.md`](docs/SECURITY.md) |
| 验证策略与完成证据 | [`docs/TESTING.md`](docs/TESTING.md) |
| 变更记录 | [`CHANGELOG.md`](CHANGELOG.md) |

## 当前可以做什么

- 阅读文档、补充方案对比、记录待决问题、修正文档错误。
- 在用户明确确认方案前，不新增实现代码、不初始化技术栈、不安装到 DSH。

## 许可证

尚未选择许可证（待定，见工作区根 `PLAN.md` D6）。在许可证确定前，默认保留所有权利，不视为开源许可。
