# 客户端工具与等待结果 · client_tools_v1

**已实现** · 参照 [定时工具](SCHEDULE_TOOLS.md)、Core `apps/api/src/personal-agent-context.controller.ts` 与 `apps/api/src/personal-app-runs.ts`

## 1. 现状与问题

执行器通过客户端工具向助手要结果。运行在等这次调用时暂停，助手执行后把结果交回，Core 续接同一会话。最终消息原样显示。`stay_quiet` 之后这一轮不展示对外结果。

先前执行器在回复里写行首指令，助手逐行解析。动作和正文混在一段文本里，模型说“已发送”也无法证明真的发出。那条文本通道已经去掉。

## 2. 一个原语

所有交互收成一件事：**运行在等客户端的结果**。

```mermaid
sequenceDiagram
    actor U as 用户
    participant A as 助手
    participant C as Core
    participant D as 执行器
    A->>C: 启动运行，附带客户端工具定义
    C->>D: 任务、记忆上下文、工具列表
    D->>C: 调用 send_message
    C-->>D: 立即返回“等待客户端”
    C-->>A: 运行等待，pending_calls 出现这次调用
    A-->>U: 发送确认卡
    U->>A: 确认
    A->>C: 经 /replies 发出，再交回调用结果
    C->>D: 续接同一会话，带上结果
    D-->>C: 最终消息
    C-->>A: 运行结束，最终消息即回答
```

| 角色 | 负责 | 不负责 |
| --- | --- | --- |
| 助手 | 定义工具、执行动作、出卡片、交回结果 | 解析回复文本 |
| Core | 转发工具、保存等待中的调用、恢复运行、按 `call_id` 去重 | 理解工具含义、替助手执行动作 |
| 执行器 | 决定何时调用哪个工具，拿到结果后继续 | 自造动作格式 |

这是通用模式：OpenAI Assistants 的 `requires_action` 与 `submit_tool_outputs`，AG-UI 的前端工具，ACP 的 `session/request_permission`。Core 文档已把 ACP 列为参考协议，Core 与执行器之间的事件和能力协商可以向 ACP 对齐。

## 3. 工具

工具由助手定义，随运行交给 Core。Core 通过现有 `/v1/agent/context/mcp` 转给执行器，和定时工具共用运行绑定。

| 工具 | 参数 | 助手执行 | 交回结果 |
| --- | --- | --- | --- |
| `ask_user` | `questions[]`：`prompt`、`options[]`、`multi`、`custom` | 出问题卡，等用户回答 | 每题的选择和补充 |
| `send_message` | `thread_id`、`text` | 出确认卡；确认后走 `/v1/me/replies`，拒绝则不发 | `sent` 或 `declined` |
| `start_task` | `title`、`instruction` | 在新链上启动后台运行，结果投递回来源对话 | `task_id` |
| `start_task_group` | `goal`、`steps[]`（步骤可带 `depends_on`），可选 `executor_id`、`require_sources`、`strict_readonly` | 只生成待确认的协作计划，不执行。用法见[协作任务说明](GROUP_TASKS.zh-CN.md) | `group_id`、`awaiting_approval`、`step_count` |
| `v1_remember` | 必填 `kind`（about、preference、rule、log）、`key`、`text` 和 `evidence`，可选 operation、scope | 前台用户原话校验，事实存入助手 SQLite，log 沿用每日日志 | saved、candidate、ignored、conflict |
| `stay_quiet` | `reason`（可选，只进记录） | 标记本轮有意不回复 | `noted` |

`NOTE` 取消，执行器自己的过程记录已经在活动里。执行器有原生提问时可以继续用，原生问题仍走现有 `questions`；`ask_user` 给没有原生提问的执行器用。

工具定义示例：

```json
{
  "name": "send_message",
  "description": "替用户把一段文字发到某个会话。用户确认后才发出，结果会告诉你是否已发送。",
  "input_schema": {
    "type": "object",
    "additionalProperties": false,
    "properties": { "thread_id": { "type": "string" }, "text": { "type": "string" } },
    "required": ["thread_id", "text"]
  }
}
```

等待中的调用：

```json
{
  "call_id": "call-31",
  "run_id": "run-4",
  "name": "send_message",
  "arguments": { "thread_id": "demo:room", "text": "本周报销合计 200 元" },
  "created_at": "2026-12-24T12:30:00Z"
}
```

## 4. Core 要改的三处

| 位置 | 改动 |
| --- | --- |
| 启动运行 `POST /v1/me/runs` | 接受 `client_tools[]`：名称、描述、JSON Schema。同一链上的续接沿用首次声明的工具。`GET /executors` 的每个执行器增加 `client_tools: boolean` |
| 运行快照 `GET /runs/:id` | 增加 `pending_calls[]`，每项含 `call_id`、`name`、`arguments`、`created_at`。有等待中的调用时状态为 `waiting_human`，与原生问题同一状态 |
| 交回结果与续接 | 复用 `POST /runs/:id/answer`：`question_id` 换成 `call_id`，`answers` 换成 `result` 或 `error`。同一 `call_id` 同结果返回原回执，不同结果拒绝。全部调用有结果后，Core 用 `continue` 续接同一会话，把结果交给执行器 |

MCP 侧：执行器调用客户端工具时，Core 记录调用并立刻返回 `{ "status": "waiting" }`，运行随之暂停。执行器不能在同一轮里假设结果。

`GET /v1/me/client-tools` 返回 `{ capability: "client_tools_v1" }`，用于能力协商。`GET /v1/me/client-calls` 列出仍在等待的调用。应用启动时记下它声明的工具；回报给该应用的运行沿用这份声明。交回结果时可带 `quiet: true`，该运行随后的定时投递为静默。

## 5. 助手改动与可删代码

| 文件 | 改动 |
| --- | --- |
| `kernel-port.ts` `kernel.ts` | `StartRunInput` 增加 `clientTools`；`RunSnapshot` 增加 `pendingCalls`；`answerRun` 支持按 `call_id` 交回结果；能力查询与执行器 `client_tools` |
| `agent.ts` | 运行进入等待时按 `pending_calls` 出卡或直接执行；用户操作完成后交回结果；重启后按 `call_id` 找回未交回的调用 |
| `protocol.ts` | 删除 `parseAgentText`、`parseLegacyAgentText`、`displayReply`、`silentProtocol`、`PROTOCOL_GUIDE` 和缩进、围栏、引用判断；最终消息直接当回答 |
| `questions.ts` | 问题来源只剩运行；删除协议问题和定时问题的文本来源 |
| `memory.ts` | 助手设定、关于你、规则写成提示里的可读段落；今天的记录放进运行 `context` 的 `today` |
| `page.ts` | 发送卡、问题卡按 `call_id` 提交；删除协议记录折叠 |
| 存储 | 删除 `apply_cursor`、动作序号和旧解析兼容；调用结果保存在卡片上 |

执行器没有 `client_tools` 时接不上助手的提问、定时和对话记忆写入，仍可读取选入上下文的记忆。最终消息当回答，原生提问照常可用，它自己的命令和检索仍可使用，界面说明原因。不保留文本指令通道。

提示词按归属分三层，由 `promptSections` 一处生成，真实运行和记忆页预览共用：

| 层 | 内容 | 用户能否编辑 |
| --- | --- | --- |
| 你写的 | 助手设定（默认值可恢复）、关于用户、规则，写成可读段落 | 能，在记忆页 |
| 系统 | 工具说明（执行器支持 `client_tools` 时才有）、CONTEXT 说明（只说明本次带了的部分） | 不能 |
| 每轮变化 | 本轮消息；`CONTEXT` JSON 里的 `memory`、`today` 和 `conversation` | 可管理记忆与今日记录 |

记忆页的预览按草稿实时生成，每段标出归属，点「你写的」跳到对应字段。「助手了解到的」支持编辑、固定、撤销上次变更和删除。日志与旧版 Markdown 记录仍在「助手最近记下」。

同一 scope 和 key 只有一个当前值。set 用于直接表达，observe 用于偏好候选，至少三条独立消息且覆盖两个会话才自动转正。默认模式仅接受明确记忆请求。evidence 必须逐字引用当前已受理消息。日志使用 log，未匹配字段的明确记忆请求使用 other。同一运行也声明与 0.2.13 一致的 remember 兼容入口，处理旧客户端的短名调用。旧接口可将 text 写成 `work.location|我在杭州工作`。只在工具参数内解析白名单字段，原句必须匹配用户输入。新旧入口共用本地证据校验和事务。新版工具名独立，避免仍在等待用户确认的旧会话使共享工具目录隐藏同名异构定义。只有 saved 回执可以说明已记住。

助手在本地把本轮记忆结果和工具回执一并提交。工具返回 status 和可直接用于回复的 message。聊天页按运行展示实际结果，同轮有不同结果时分别列出。助手根据回执纠正常见的简短确认语，原始输出保留在执行记录中。回执描述当时的操作，当前生效内容以记忆页为准。

自动记忆按实际内容摘要比较。新链读取适用快照，续聊时仅在发生变化时传递完整替换，必要时发送空集合。后台任务不读写自动记忆。旧的已冻结请求继续使用原快照。

Core 把任务原文当提示，`CONTEXT` JSON 是唯一的附加材料，不附带运行历史或来源会话说明。续接的会话只发本轮；「你写的」改过后整段替换一次，清空的字段写「（已清空）」；今天的记录改过后再带一次 `today`。DSH 只在运行开始时注入一次工具说明，同一运行的后续消息按原文写入。

```
# 你的角色
你是用户的个人助手，替用户处理事情。能直接回答就直接回答，缺关键信息时向用户提问。

# 工具
向用户提问用 ask_user。当前对话直接输出回答，不用 send_message。仅用户明确要求对外发送时才用 send_message，用户确认后才会发出。耗时的事用 start_task。多方协作先提 start_task_group，等用户确认后再执行。
这一轮没有需要告诉用户的内容时用 stay_quiet。
汇报发送、记住、开始任务这类结果时，以工具返回的结果为准。stay_quiet 的结果是 noted，到了就结束，不要再写给用户。

仅当用户明确要求记住时用 v1_remember。不得从引用、附件、他人陈述、临时要求或敏感信息学习。

# 关于用户
时区：Asia/Shanghai

# 规则
一直遵守：
先给结论

# CONTEXT
消息后面的 CONTEXT 是 JSON。today 是用户今天做过的事。conversation 是这一轮之前的对话。

# 本轮
用户消息（2026-12-24 20:30 Asia/Shanghai）：
……
```

## 6. 边界

- **等待很久。** 用户可能几小时后才确认，所以工具调用立刻返回“等待”，运行暂停，结果到达后再续接。DSH 已支持 `continue`，连接器要验证续接时能带上工具结果。
- **定时任务。** 调度和投递仍走 Core 自己的工具和回执。回报给助手的定时运行可以调用客户端工具，包括 `stay_quiet`。
- **幂等。** 助手执行动作前先按 `call_id` 落库；重启后已执行未交回的调用只补交结果，不重做。

## 7. 阶段与验收

| 阶段 | 仓库 | 退出条件 |
| --- | --- | --- |
| A | Core：`client_tools`、`pending_calls`、按 `call_id` 交回结果、续接，SQLite 与 PostgreSQL 契约测试 | 不经模型，重放同一 `call_id` 得到同一结果，运行只续接一次 |
| B | DSH 连接器：把客户端工具注入每轮，调用后暂停，续接时带上结果，执行器列表声明 `client_tools` | 一次真实调用能从执行器追到助手结果再回到执行器 |
| C | 助手：按第 5 节替换，删除文本协议与相关测试 | 下表全部通过 |

| ID | 场景 | 结果 |
| --- | --- | --- |
| T1 | 普通提问，回答里出现 `SAY` 之类的词 | 原样显示，不执行任何动作 |
| T2 | 调用 `send_message` 后断线、重启两次 | 一张确认卡；确认后只发一次；拒绝零发送 |
| T3 | 模型只说“已发送”，没有调用工具 | 不出确认卡，不显示成功 |
| T4 | `start_task` 结果交回前重启 | 只补交结果，只有一个后台任务 |
| T5 | `remember` 的调用重放三次 | 记忆只写一行 |
| T6 | 定时运行调用 `stay_quiet`；另一轮空结果；另一轮失败 | 三者分别显示为静默、空结果、失败 |
| T7 | 执行器无 `client_tools` | 对话和原生提问可用，动作入口说明不可用，零文本解析 |
| T8 | 一轮里先 `ask_user` 再 `send_message` | 两张卡按顺序出现，结果都交回后运行才续接 |
