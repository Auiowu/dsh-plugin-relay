# 项目结构

> 更新日期：2027-01-01  
> 当前状态：协议 v1 与插件首版 0.1.0 已实现并合并（PR #3，`main` `5862e61`；ESM 修复 PR #7、多网卡选址修复 PR #8 已合并）；`v0.1.0-preview.2`/`v0.1.0-preview.3` 已经用户授权安装到其 DSH profile 并激活（preview.2 确认真实 import/apply；preview.3 确认多网卡 `advertiseHost` 修复，配对 URI host 为默认路由物理网卡地址）；真机完整端到端联调、`ctx.effect` 真实清理与停用/卸载验证进行中，未正式发布。

## 实际目录结构

```text
dsh-plugin-relay/
├── .github/workflows/ci.yml       # Plugin CI：typecheck、test、build、pack、上传 .tgz 工件
├── .github/workflows/release.yml  # Release Plugin：v* tag/手动构建 artifact；仅 v* tag 创建草稿 GitHub Release
├── .gitignore                     # 忽略 node_modules/、dist/、*.tgz、coverage/、日志等
├── AGENTS.md                      # AI / 协作者硬规则（正式制作阶段、命令、PR/评审、隐私路径）
├── CHANGELOG.md                   # 用户可见变更记录（0.1.0、文档同步）
├── README.md                      # 入口：状态、能力、快速开始、配置、配对、安全、测试、限制
├── cordis.patch.yml               # DSH bundle patch：插入 id=dsh-relay 的插件行与默认配置
├── icon.svg                       # 插件图标
├── package.json                   # 包元数据、dsh.bundle.patch、files、scripts、engines（node>=24、dsh ^0.4.1-alpha.1）
├── package-lock.json              # 锁定开发依赖（typescript、esbuild、ajv、selfsigned、ws、@types/*）
├── tsconfig.json                  # 仅类型检查（noEmit、strict、erasableSyntaxOnly、allowImportingTsExtensions）
├── docs/
│   ├── AI_ONBOARDING.md           # 新加入 AI 的阅读顺序、当前状态与工作流程
│   ├── ARCHITECTURE.md            # 已实现架构：模块、事件流/seq、WS、DSH 适配、配置与数据目录
│   ├── CONTRIBUTING.md            # 开发命令、分支/PR/评审/CI、隐私与安全约定
│   ├── DECISIONS.md               # 本仓库决策（P-001–P-009 已接受、P-108–P-110 待定）
│   ├── DETAIL.md / DETAIL.zh.md   # 插件管理器详情页展示内容（英文 / 中文）
│   ├── PLUGIN_DEV.md              # 实现细节：构建、目录、seq/映射/幂等、DSH API、配对与本地辅助接口、未验证项
│   ├── preview.svg                # 详情页预览图
│   ├── PRODUCT.md                 # 产品范围：已实现 / 不做 / 待办 / 成功标准状态
│   ├── PROJECT_STRUCTURE.md       # 本文件：目录与文档职责
│   ├── ROADMAP.md                 # 里程碑状态与退出条件
│   ├── SECURITY.md                # 威胁模型、逐项已验证/未验证状态、报告渠道
│   └── TESTING.md                 # 实际命令、当前结果、CI、覆盖范围与未验证项
├── locale/
│   ├── en.json                    # 插件管理器英文标题、描述与详情入口
│   └── zh.json                    # 插件管理器中文标题、描述与详情入口
├── protocol/                      # 协议 v1 唯一权威（独立 package，仅供契约校验）
│   ├── README.md                  # 契约说明、校验命令、运行时/校验边界、App vendor 约定
│   ├── v1.md                      # 协议 v1 规范正文（传输、配对、REST、事件、WS、幂等、错误、兼容、校验）
│   ├── package.json / package-lock.json  # 仅 ajv 开发依赖；npm run validate
│   ├── .gitignore                 # 忽略 protocol 内 node_modules 与日志
│   ├── schema/v1/
│   │   ├── common.schema.json     # 公共模型与四类持久事件
│   │   ├── rest.schema.json       # REST 请求/响应
│   │   └── ws.schema.json         # WebSocket 帧
│   ├── fixtures/v1/               # 28 个 valid + invalid/ 下 5 个 invalid + manifest.json
│   └── scripts/validate-fixtures.mjs  # 契约校验：schema、invalid 拒绝、manifest 覆盖、语义不变量
├── scripts/
│   ├── build.mjs                  # esbuild 打包 src/index.ts → dist/index.js（单文件 ESM，Node 24）
│   └── clean.mjs                  # 删除 dist/
├── src/
│   ├── index.ts                   # Host 插件入口 apply(ctx, config)、inject、ctx.effect 生命周期、assistant-stream 监听
│   ├── config.ts                  # Schemastery Config 与 RelayConfig
│   ├── version.ts                 # PLUGIN_ID、SERVER_VERSION、LOG_PREFIX 等
│   ├── data-dir.ts                # 默认数据目录与 serverName 解析
│   ├── protocol.ts                # 协议线类型、错误码→HTTP、限额与关闭码常量
│   ├── errors.ts                  # ProtocolError / BackendError 与统一错误映射
│   ├── backend.ts                 # RelayBackend 接口（与 DSH 解耦）
│   ├── pairing.ts                 # 一次性配对码、哈希、TTL、失败作废、配对 URI
│   ├── local-control.ts           # local-control.secret 生成、0600 持久化与常量时间校验
│   ├── tls.ts                     # 自签 EC P-256 证书生成/持久化/轮换与指纹、SAN、局域网 IP 选择
│   ├── settings.ts                # PATCH settings 纯解析与能力降级
│   ├── util.ts                    # 互斥队列、token、哈希、常量时间比较、码点工具
│   ├── schemastery.d.ts           # @deepseek-ai/schemastery 最小类型声明
│   ├── server/
│   │   ├── http.ts                # HTTPS + WSS 服务器、路由、认证、限流、错误、/v1/local/*
│   │   ├── connection.ts          # 单 WS 连接状态机：hello/订阅/回放/delta/心跳/背压/关闭码
│   │   ├── validate.ts            # 请求体、查询、游标、WS 帧校验
│   │   └── rate-limit.ts          # 滑动窗口限流器
│   ├── store/
│   │   ├── device-store.ts        # devices.json（仅令牌哈希）、撤销 fail-closed
│   │   └── idempotency-store.ts   # idempotency.json（7 天保留）
│   └── relay/
│       ├── dsh-backend.ts         # DSH 适配层：会话/快照/事件/消息/取消/设置/选项/工作区
│       ├── dsh-types.ts           # DSH Host API 最小结构化类型
│       ├── event-store.ts         # 每会话持久 relay JSONL 事件日志与导入游标
│       ├── hub.ts                 # 每会话 live 导入、观察者与订阅管理
│       └── mapper.ts              # DSH 事件 → 协议事件映射、去重与 delta 对齐
└── test/
    ├── pairing.test.ts            # 配对码、URI、限流器、设备存储与本地保护
    ├── tls.test.ts                # 局域网 IP、证书 SAN、持久化/轮换、真实 TLS 握手
    ├── http.test.ts               # REST 路由/认证/限流/错误/隐私、本地辅助接口、幂等与设置
    ├── ws.test.ts                 # WS 握手、版本/首帧、订阅回放、关闭码、背压触发
    ├── connection.test.ts         # 连接状态机确定性驱动
    ├── adapter-events.test.ts     # 事件映射、seq 连续、幂等竞态、流式对齐
    ├── settings.test.ts           # 设置解析与降级
    ├── dsh-backend.test.ts        # 适配层使用 fake Host 服务的会话/事件/设置行为
    ├── contract.ts                # 加载 protocol schema/fixtures 的契约辅助
    └── helpers.ts                 # 测试用 fake backend / fake DSH / TLS 辅助
```

## 文档职责与更新触发

| 文档 | 回答的问题 | 什么时候必须更新 |
| --- | --- | --- |
| `README.md` | 这是什么、现在什么状态、怎么跑、怎么配、怎么配对 | 定位、状态、命令、配置、能力或安全摘要变化时 |
| `AGENTS.md` | AI / 协作者必须遵守什么 | 阶段规则、开发命令、评审流程、安全红线、隐私路径规则变化时 |
| `CHANGELOG.md` | 用户可见的增删改 | 每次用户可见变化或发布时 |
| `docs/AI_ONBOARDING.md` | 新 AI 怎么接手、当前能做什么、不能做什么 | 阶段变化、关键约束或流程变化时 |
| `docs/PROJECT_STRUCTURE.md` | 目录和文档如何组织 | 新增/移动/删除目录、文件或测试时 |
| `docs/PRODUCT.md` | 给谁解决什么问题、做什么不做什么、待办什么 | 范围、能力或验收标准变化时 |
| `docs/ARCHITECTURE.md` | 已实现架构与数据流、未验证边界 | 模块、协议、事件流、WS、DSH 适配、配置或存储变化时 |
| `docs/DECISIONS.md` | 做过哪些决定及理由 | 每次接受、废弃或替代决定时 |
| `docs/ROADMAP.md` | 下一步是什么、何时算完成 | 里程碑开始/完成/调整时 |
| `docs/CONTRIBUTING.md` | 怎么贡献、怎么提交、怎么评审 | 流程、命令、工具链、隐私规则变化时 |
| `docs/SECURITY.md` | 威胁、安全要求与真实验证状态 | 威胁或安全设计变化、安全测试完成后 |
| `docs/TESTING.md` | 怎么验证、当前实际结果、未验证项 | 测试命令、覆盖范围、CI 或结果变化时 |
| `docs/PLUGIN_DEV.md` | 实现细节、DSH API 核对、配对与本地接口步骤 | 代码结构、DSH API 行为、构建或配对流程变化时 |
| `protocol/README.md`、`protocol/v1.md` | 协议契约权威 | 任何字段、枚举、接口、错误码或语义变化先更新这里 |

## 相关位置

- 手机 APP 仓库：[Auiowu/DSH-Relay](https://github.com/Auiowu/DSH-Relay)。
- 工作区级文档（总计划、根决策、系统架构问题空间）：位于本仓库上一级工作区根目录，不随本仓库分发。
- 过程资料、临时脚本与 worktree：仓库外的工作区临时目录，不属于本仓库、不提交。
