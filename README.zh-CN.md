# Regenic Agent

[0.3 工作中心、定向追加、改投与自动规划预览：使用、权限和恢复](docs/GROUP_TASKS.zh-CN.md)

[Regenic](https://github.com/regenic-ai/regenic) 的助手。在桌面侧栏中交代任务，选择已安装的执行器，并查看任务进展。

[English](README.md)

## 概述

Regenic Agent 在应用数据目录中保存对话、任务、问题卡和记忆，通过 `/v1/me` HTTP API 与内核通信，并将任务交给可用的 Regenic 执行器。运行任务需要可用的 Regenic 环境和已配置的执行器。协作计划确认后，可以把最终结果送到发起对话，或在内核提供可写地址时送到选定的外部地址。

应用以 `@regenic-ai/regenic-agent` 安装。旧扩展 ID `regenic.agent` 仍用于数据目录；桌面端通过 `regenic-extension.json` 启动应用。

[架构与消息流转](docs/ARCHITECTURE.zh-CN.md) · [English](docs/ARCHITECTURE.md)

## 对话记忆

在助手的「记忆」页选择「自动学习」即可根据对话更新事实和偏好。默认仅在明确要求时保存。暂停读写不会影响手写设定或今日记录。可以查看来源、编辑、固定、撤销上次更新或删除。通过对话保存需要执行器支持客户端工具。

事实保存在应用本机的 `agent.db`。选入上下文的内容会经过 Core 和当前执行器，可能到达远程模型。删除记忆不会清除历史请求。若要避免旧对话继续影响回答，请删除相关记忆后新建对话。

## 开始使用

需要 Node.js 22.14 或更高版本，以及可用的 Regenic 环境。宿主安装请参阅 [Regenic 安装文档](https://github.com/regenic-ai/regenic/blob/main/docs/zh/SETUP_AND_CLI.md)。

```bash
git clone https://github.com/regenic-ai/regenic-agent.git
cd regenic-agent
npm ci
npm run build
```

在 Regenic 桌面端的插件页面选择「从目录安装」，然后选择本仓库目录。安装后侧栏会出现「助手」。开始任务前，请先在 Regenic 中配置执行器。

也可以在 Regenic 仓库目录中运行：

```bash
pnpm --filter @regenic/local-cli exec regenic-local plugins install --dir /path/to/regenic-agent
```

加上 `--link` 可链接目录，否则会复制目录。安装前请先构建应用；宿主启动的是 `dist/main.js`。

## 每日调研

选择执行器，在助手中单独发送一行 `每天 09:00 调研 Regenic 最近的改进`。把时间和主题替换成你需要的内容。助手使用宿主的本地时区，确认消息会显示时区。可在「自动化」中暂停或删除任务。

核心负责调度，执行器需要可用。只关闭助手时，核心仍能保存报告。助手使用原数据目录重新启动后，会补收报告并引用创建任务的消息。

## 开发

```bash
npm ci
npm test
npm run typecheck
```

默认测试不依赖内核仓库。要使用 Regenic 仓库运行内核集成测试：

```bash
REGENIC_REPO=/path/to/regenic npm run test:kernel
```

未设置 `REGENIC_REPO`，或该仓库不包含 `apps/api/test/personal-api-harness.cjs` 时，集成测试会跳过。

## 版本

本项目遵循[语义化版本](https://semver.org/lang/zh-CN/)。重要变更记录在 [CHANGELOG.md](CHANGELOG.md)。发布包为 npm 上的 [`@regenic-ai/regenic-agent`](https://www.npmjs.com/package/@regenic-ai/regenic-agent)。

## 贡献与安全

欢迎提交 Issue 和 Pull Request，参见 [贡献指南](CONTRIBUTING.md)。安全漏洞请按 [安全策略](SECURITY.md) 私下报告。

## 许可证

[MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。

### Agent 类型与对话账号

当 Core 为某个 Agent 类型配置了唯一执行池时，助手的执行器选择中会显示该类型。开始新对话时由 Core 选择池内账号，同一对话的后续轮次继续使用原账号。助手保存实际账号绑定并在接收运行结果时核对。池暂时不可用时，对话保持原选择并等待恢复。已有具体执行器的对话继续使用原有选择。群组步骤也可以选择类型，执行与结果核对按实际账号绑定。
