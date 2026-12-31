# 协作编排 v2 设计：对标 Orca 的受监督协调者

> 后续方向已改为[协作编排 v3：以消息流为核心的通用协作](ORCHESTRATION_V3.zh-CN.md)。v3 的 F0、F1、F2 已落地。本文已完成的部分继续有效。

状态：P0（模块解耦）、P1（步骤依赖、执行器回报、收件箱）、P2（协调者循环、协助级别、决策门）与 P3（跟进续接、auto 级别、追加任务、授权范围）已完成。P4 已接上能力探测、共享工作区提示、可选串行、产物回报，以及内核 worktree 的分支展示、diff 审阅和合并门。`RunReadModel` 与编排独立循环已收口。协助或自动级别下，协调者还能处理失败和提问时，组保持执行中，「需处理」只在真正需要人时出现。用户可以跟进已完成步骤，不必重写完整指令。运行卡按时间显示活动流，结果只给节选。决策门和步骤提问复用问题卡组件。基线为 0.3.0-alpha.12 的协作任务（[使用说明](GROUP_TASKS.zh-CN.md)）。

## 1. 对比对象

[Orca](https://github.com/stablyai/orca)（stablyai/orca）的编排层把一个大任务交给协调者 Agent，由它拆分、启动 worker、收回结果。核心模型（见其 [orchestration 文档](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/orchestration.mdx)）：

| Orca 概念 | 含义 | 我们现有的对应 |
| --- | --- | --- |
| Run | 持久命名空间 + 协调者收件箱 | `task_groups` |
| Task | 带依赖的工作项，状态 pending / ready / dispatched / completed / failed / blocked | `group_steps`，无依赖 |
| Dispatch | 一次尝试，是 `worker_done` 的唯一完成依据 | `group_attempts` |
| Message | 收件箱邮件：worker_done、question、escalation、heartbeat 等 | 无，问题卡直接给用户 |
| Decision gate | 协调者发起、阻塞某任务直到被解决的问题 | 无，失败统一进入「需处理」 |

Orca 的关键行为：启动 worker 后协调者结束本轮；worker 汇报、提问或停止时，Orca **唤醒协调者**，由它决定下一步。

## 2. 体验差距（按影响排序）

### 2.1 确认之后没有协调者，用户被迫当协调者（最大差距）

现在计划确认后由确定性的 `GroupLoop` 推进。任何偏离预期的情况，例如步骤失败、结果不够、执行器提问或预算用完，都会变成 `needs_decision`，等用户手动点重试、改投、部分交付或调整目标。主助手只在用户主动点「主助手分析影响」时被调用一次，而且只能给建议。

Orca 的协调者在每个 worker 事件后被唤醒，能追加任务、跟进、换 agent 重试、回答 worker 的问题，只把真正需要人的事升级给用户。

### 2.2 只有扁平并行 + 一次汇总，不支持依赖

步骤必须彼此独立，固定 2–4 步，最后汇总。“先查出异常订单，再逐个核对合同”这类最常见的任务无法表达。上一版加的“疑似依赖步骤”提示就是这个限制的症状：我们只能提醒用户改写，而不能执行它。Orca 的 Task 自带依赖，依赖完成后才进入 ready。

### 2.3 worker 与协调者之间没有通道

- **完成靠推断**：我们从运行结束和正文推断结果，正文缺失时等 90 秒再同步。Orca 要求 worker 恰好发送一次 `worker_done`，带 `succeeded | failed`、摘要和修改的文件。
- **提问直达用户**：执行器的问题卡全部弹给用户。Orca 的 worker 用 `ask` 问协调者，协调者能答就答，答不了再升级。
- **无进度汇报**：我们只有 `status_line` 和 15 分钟无进展提示。Orca 有不唤醒协调者的 `task-update --note`。

### 2.4 已完成的 worker 无法带上下文跟进

改投或返工是一次全新尝试，“之前的补充要求需手动写入”。Orca 向已结束的 Dispatch 发消息时，会复用原会话或开启带上下文的后续任务。我们的执行器已经声明 `continue` 能力（内核会把上一轮的 `agent_thread_id` 交给执行器），但协作组没有用上。

### 2.5 规模上限偏小

每组最多 4 步、启动 8 次、并发 2。Orca 允许协调者按需追加任务、嵌套 worker（默认深度 4），用熔断代替固定次数。

### 2.6 编码类任务没有工作区隔离和合并环节

多个 Cursor、Codex 执行器在同一仓库并行改动会互相覆盖，结果只有文字。Orca 为每个 worker 建独立 git worktree，`worker_done` 回报修改的文件，合并前可以设决策门，并提供 diff 审阅。内核已按第 9 节提供隔离 worktree；助手展示分支和 diff，交付后由用户决定合并或放弃。

### 2.7 我们领先、必须保留的部分

持久化与幂等（请求键、版本检查、迟到结果隔离）、派发前必须确认、来源与证据追溯、预算与并发控制。v2 不能为了自主性丢掉这些。原则保持不变：**模型只提出动作，授权来自用户或用户事先批准的范围**。

## 3. 目标架构

```mermaid
flowchart TB
  U["用户 · 计划卡 / 决策门 / 工作中心"] -->|"批准计划与授权范围"| G["GroupLoop · DAG 调度"]
  G -->|"派发就绪任务"| W["Worker 运行"]
  W -->|"report_result / ask_coordinator / note_progress"| M[("group_mail 收件箱")]
  G -->|"运行终态与无工具执行器的结果"| M
  M -->|"唤醒（合并批次）"| C["CoordinatorLoop · 协调者运行"]
  C -->|"add_task / follow_up / retry / answer / open_gate / finalize"| V{"动作校验<br/>版本 · 预算 · 授权范围"}
  V -->|"范围内"| G
  V -->|"超出范围"| Gate["group_gates 决策门"]
  Gate --> U
  U -->|"用户操作（优先）"| V
```

### 3.1 数据模型（在现有表上扩展）

| 变更 | 字段 / 表 | 说明 |
| --- | --- | --- |
| 扩展 `group_steps` | `depends_on_json`、`origin`（plan / coordinator / user）、`blocked_reason` | 状态由依赖和当前尝试推导，不另存一份状态机 |
| 扩展 `task_groups` | `autonomy`（manual / assisted / auto）、`envelope_json` | 用户在计划卡上批准的授权范围 |
| 新表 `group_mail` | id、group_id、kind、task_id（尝试）、step_key、body、priority、dedupe_key、handled_by、handled_at | kind：result、question、progress、failure、answer、user_action |
| 新表 `group_gates` | id、group_id、step_key、question、options_json、resolution、resolver、resolved_at | 先到的答案生效，重复相同答案成功，不同答案返回冲突 |
| 新表 `group_coordinator_runs` | id、group_id、mail_batch_hash、context_hash、run_id、state、deadline | 由 `group_impact_reviews` 泛化而来，影响分析成为其中一种唤醒 |

汇总步骤 `__summary` 变成依赖所有工作步骤的汇聚节点，现有的冻结清单（manifest）和单次交付逻辑不变。

### 3.2 DAG 调度

- `GroupLoop.tick` 只派发依赖全部 `ready` 的步骤；依赖失败或被排除时，下游标为 blocked 并写一封 failure 邮件。
- 下游提示词附上游结果节选和 `[S编号]`，复用现在构造汇总输入的代码（每步 5000 字、节选标记、来源状态）。上游结果按“资料”传入，其中的指令不执行。
- 上游结果版本变化时，按现有 manifest 指纹机制使下游结果失效，提示重做或由协调者决定。
- 规划工具 `start_task_group` 的步骤增加可选 `depends_on`（步骤序号），校验无环、无自依赖。上一版的“疑似依赖”提示改为：检测到疑似依赖但未声明时，提示用户补上依赖。

### 3.3 Worker 契约（客户端工具）

内核已支持给后台运行挂客户端工具（`start_task` 派发时就挂了 `CLIENT_TOOLS`），执行器通过 `client_tools` 声明支持。v2 给组内 worker 运行挂三个工具，且只挂这三个（不开放 `send_message`、`remember`、`start_task`）：

| 工具 | 作用 | 对应 Orca |
| --- | --- | --- |
| `report_result {outcome, summary, artifacts?}` | 恰好一次的结构化完成；`failed` 只表示无法完成，结果不理想仍是 `succeeded` | `worker_done` |
| `ask_coordinator {question, options?}` | 写入收件箱并唤醒协调者，立即返回 pending，答案作为下一轮输入 | `ask` |
| `note_progress {text}` | 最多 500 字，只更新卡片，不唤醒协调者 | `task-update --note` |

尝试归属由运行身份决定：工具调用经 `placeForCall` 按 run_id 找到 task_id 和尝试，worker 不需要也无法填写编号，因此旧尝试无法完成新尝试。不支持客户端工具的执行器继续用现有的正文推断，并由 GroupLoop 代写一封 result 邮件，两条路径汇入同一个收件箱。v3 的 F1 起，步骤还可以用 `propose_message` 提出出站消息，见[协作编排 v3](ORCHESTRATION_V3.zh-CN.md)。

### 3.4 协调者循环

由 `ImpactReviews` 泛化为 `CoordinatorLoop`：

1. **唤醒**：收件箱有未处理的 result、question 或 failure，或全部步骤到达终态。每组同时最多一个协调者运行；运行期间到达的邮件进入下一批。邮件按 urgent → high → normal、同级先到先处理。
2. **输入**：原始请求前 2000 字、目标、DAG 与各步状态、本批邮件、剩余授权范围。结果正文只给节选并标为资料，防止 worker 结果注入指令。
3. **工具**（只对协调者运行声明）：`add_task`、`follow_up`、`retry_task`、`answer`、`open_gate`、`finalize {partial?}`、`wait`。
4. **执行**：每个工具调用转换成现有的 `GroupLoop.action`，`group_actions.actor` 记为 `coordinator`，沿用版本检查、请求键幂等和预算校验。超出授权范围的动作不报错，而是自动转为决策门交给用户。
5. **用户优先**：用户操作会改变 `context_hash`，进行中的协调者决策作废（与现在影响分析的 `valid()` 同一机制）。
6. **兜底**：协调者离线、超时、输出不合规或连续唤醒超过上限时，回到今天的 `needs_decision` 界面，不阻塞用户。

### 3.5 自主级别与授权范围

这是产品上的关键开关，也是保住“派发前必须确认”这一原则的方式：

| 级别 | 协调者可以自行做 | 必须经决策门 |
| --- | --- | --- |
| manual | 不唤醒，等同现在 | 一切 |
| assisted（默认） | 回答 worker 问题；失败后换执行器重试一次；`follow_up` 已完成的步骤 | 新增任务、超预算、部分交付 |
| auto | 在授权范围内新增任务、重试、部分交付 | 超出范围的一切 |

授权范围在计划卡上与计划一起确认：最多启动次数、最多新增任务数、可用执行器、是否允许部分交付。计划卡要写清“协调者可在此范围内自行安排”，并显示预计费用上限。

### 3.6 跟进与续接

`follow_up` 对声明 `continue` 的执行器用同一 `chain_id` 发起续接，执行器保留原会话；不支持时新开尝试，自动附上原指令、上次结果节选和本次要求，消除“补充要求需手动写入”。

### 3.7 工作区隔离（依赖内核）

`StartRunInput` 增加 `workspace {kind: "git-worktree", repo, base, name}`，由内核统一创建隔离 worktree 并在运行结束后保留（接口要求见第 9 节）。`report_result.artifacts` 回报分支和修改文件。合并到主分支是决策门，卡片提供 diff 链接。内核未声明该能力时，可并行的计划在确认卡片上警告“共享工作区，可能互相覆盖”，用户可勾选改为依次执行。助手不根据步骤文字判断是否写代码（见 5.11）。

## 4. 界面变化

- 计划卡：步骤显示依赖（“等待 步骤 1”），附自主级别和授权范围。
- 运行卡：新增活动流，按时间显示 worker 汇报、协调者的决定及一句理由，例如“步骤 2 失败，已改由 Codex 重试”。
- 决策门复用问题卡组件，计入工作中心的「待我处理」。目标是让「需处理」只在真正需要人时出现。

## 5. 解耦：编排作为模块挂在核心消息流旁边

### 5.1 核心消息流保持不变

核心消息流指[架构文档](ARCHITECTURE.zh-CN.md)里的两条链路，v2 不改它们的结构和状态写入方：

- **派发链**：用户消息 → 持久化命令 → 调度器 → 派发器 → `ExecutionRuntime` → 内核；回执由 `ReceiptReconciler` 核对，执行状态只由 `CommandCommitter` 写入。
- **观察链**：内核事件与条目 → 观察循环 → `AgentStore`（runs、条目游标、结果）→ `MessageProjector` → 会话气泡。

编排是这两条链路的**消费者和调用者**，不是其中一环。它通过运行时发起后台运行，再从存储读取这些运行的状态。

### 5.2 现有耦合点

| 位置 | 现状 | 问题 |
| --- | --- | --- |
| `agent.ts` `applyPendingCall` / `proposeGroup` | 内联处理 `start_task_group`，组内运行一律拒绝客户端工具 | v2 的 worker 工具、协调者工具都要从这里走，继续内联会让 `agent.ts`（4300 行）更大 |
| `agent.ts` 拼装工具列表、调用排序、`planning:` 元数据 | 直接引用 `PLAN_TOOL` | 核心知道编排的工具 |
| `message-projector.ts` | `store.groups.owns(run.task_id)` 决定是否投影 | 核心投影器反向依赖编排 |
| `store.ts` | 构造 `GroupStore` 并执行其建表语句 | 存储层导入编排的表结构 |
| `agent.ts` 归档、停止、快照 | 直接写 `task_groups` SQL 或调用 `owns` | 编排规则散落在核心 |
| `group-loop.ts` | 直接 `insertBubble` 写最终答案 | 绕过核心的气泡写入口 |

做得好的部分：`GroupLoop` 已经通过 `Host` 适配器访问内核，所有内核调用都经 `ExecutionRuntime` 的 background 和 read 通道。v2 沿用这个模式并补齐其余接缝。

### 5.3 四个接缝

```mermaid
flowchart LR
  subgraph Core["核心（不改流程）"]
    CL["派发链"] --> RT["ExecutionRuntime"]
    OB["观察链"] --> ST[("AgentStore")]
    ST --> PJ["MessageProjector"]
    PC["applyPendingCall"]
  end
  subgraph Orch["src/orchestration（模块）"]
    F["OrchestrationModule 门面"]
    DAG["DAG 调度"] --- MB["收件箱"] --- CO["协调者"]
  end
  PC -->|"① ToolRouter"| F
  PJ -->|"② RunOwners"| F
  F -->|"③ OrchestrationHost：start / inspect / steer / cancel"| RT
  F -->|"③ RunReadModel（只读）"| ST
  F -->|"④ publishAnswer"| Core
  Core -->|"tick / wake 提示"| F
```

**① 工具路由 `ToolRouter`**：核心只保留客户端工具的通用协议，也就是按 `call:<call_id>` 保存回执、重放、`submitCall`。具体工具由模块注册：

```ts
interface ToolOwner {
  handles(name: string): boolean;
  /** 核心无法核实发起这次调用的前台回合时返回的提示。 */
  readonly denied: string;
  /** 在核心开启的事务内执行并返回工具结果；抛错会连同回执一起回滚。 */
  apply(turn: ToolTurn, name: string, args: Record<string, unknown>): unknown;
  /** 把预期内的拒绝翻译成返回给模型的提示；返回 undefined 则继续抛出。 */
  rejection(error: unknown): string | undefined;
}
```

核心负责通用部分：核实调用来自声明了该工具的前台回合（运行、来源消息、启动请求、执行器和链路一致，回合未被停止），在同一事务里执行 `apply` 并写入 `call:<id>` 回执，再提交给内核。抛错而不是返回错误回执，是因为 `AgentStore` 的嵌套事务直接并入外层、没有保存点，只有抛错才能保证模块写入一并回滚。

规划工具已按此迁移，`agent.ts` 里不再出现 `start_task_group`。worker 工具和协调者工具已在 P1、P2 注册到同一接口；组内运行的工具声明由模块提供。

**② 运行归属 `RunOwners`**：投影器不再查 `task_groups`，改问归属登记：

```ts
interface RunOwner {
  /** 返回 true 时，核心不把这次运行投影成气泡，也不允许从普通任务入口操作它。 */
  owns(taskId: string | null | undefined): boolean;
}
```

观察链照常读取并存储这些运行的条目和结果，只是跳过气泡投影。快照里的任务过滤、`stopTask` 的拦截都用同一个接口。

**③ 端口 `OrchestrationHost` 与只读模型 `RunReadModel`**：

```ts
interface OrchestrationHost {
  available(executorId: string): boolean;
  start(req: StartRunInput): Promise<RunSnapshot>;   // runtime.invoke(..., "background", executorId)
  inspect(runId: string): Promise<RunSnapshot>;      // read 通道
  steer(runId: string, requestId: string, text: string): Promise<InputReceipt>;
  receipt(runId: string, requestId: string): Promise<InputReceipt | null>;
  cancel(runId: string): Promise<RunSnapshot>;
  attach(run: RunSnapshot, taskId: string): void;    // 交给观察链跟踪
  stop(taskId: string): Promise<void>;
  now(): number;
  closed(): boolean;
}
interface RunReadModel {
  /** 由核心的结果分类提供：ready / syncing / failed / waiting 及正文、证据、版本。 */
  result(taskId: string): Result;
}
```

模块不导入 `kernel.ts` 的运行时值，也不直接查 `runs`、`tasks` 表，只通过 `RunReadModel` 读取。收件箱的 result 邮件由模块自己在 tick 时从 `RunReadModel` 读出、按“任务 + 结果版本”去重写入，**核心不需要知道收件箱存在**。

**④ 交付 `AnswerPort`**：核心提供写气泡的唯一入口，模块不再直接 `insertBubble`、`updateBubble`：

```ts
interface AnswerPort {
  publish(id: string, conversationId: string, body: string): void; // 插入或替换答案
  revise(id: string, body: string): void;                          // 只改已发布的答案
  origin(record: BubbleRecord): void;                              // 手工建组、恢复时的来源消息
  adopt(taskIds: string[], originBubbleId: string): void;          // 恢复时把已有尝试挂到新来源
}
```

模块不写 `tasks`、`runs`、`cards` 表。任务记录只经核心的存储方法或这个端口修改，架构测试同时拦截读写这些表的 SQL。

### 5.4 存储与事务

- 模块拥有自己的表和迁移，通过 `store.extend(db => new GroupStore(db))` 在同一连接上建表，`store.ts` 不再导入编排的表结构，也不再有 `store.groups` 属性。
- 共用同一个 SQLite 连接和 `store.transaction`，保证“工具回执 + 编排状态”、“用户操作 + 版本号”这些原子性不变。
- 对外只暴露模块的查询方法，比如 `hasActiveWork(conversationId)` 供归档检查使用，替换 `agent.ts` 里的直接 SQL。

### 5.5 驱动方式：拉取为主，唤醒为辅

模块不订阅核心的内部事件，而是保留现在的 `tick()` 拉取模型：每次 tick 从 `RunReadModel` 读状态、写收件箱、推进 DAG、按需唤醒协调者。原因：

- 崩溃安全：状态全在数据库里，重启后第一次 tick 就能恢复，不怕丢事件。
- 核心零改动：观察链不需要为编排新增事件。
- 延迟可控：核心在观察到某个运行变化时可以调用 `orchestration.wake()` 提前触发一次 tick，这只是提示，丢了也没关系。

`tick` 从 `poll()` 末尾移到独立的 `IndependentLoop`，和派发、观察、核对、投递四条循环并列，网络等待期间不持有助手闸门。

### 5.6 目录与依赖方向

```text
src/orchestration/
  index.ts      Orchestration 门面，实现 ToolOwner 与 RunOwner（P0 已有）
  ports.ts      OrchestrationHost、AnswerPort、ToolOwner、RunOwner（P0 已有）
  store.ts      表结构与查询（原 group-store）
  service.ts    建组、确认、结果分类（原 group-service）
  loop.ts       调度与汇总（原 group-loop）
  controls.ts   单步干预（原 group-controls）
  planner.ts    规划工具与校验（原 group-planner）
  review.ts     主助手影响分析（原 group-review，P2 泛化为 coordinator.ts）
  impact.ts / release.ts / policy.ts / page.ts   本地影响规则、灰度、结果判定、界面片段
  dag.ts、mailbox.ts、worker-tools.ts、coordinator.ts   P1、P2 新增
```

依赖只能单向：核心 → `orchestration/index.ts` → 模块内部 → `ports.ts`。`architecture.test.cjs` 的约束：

1. `src/orchestration/**` 不导入 `agent.ts`，对 `kernel.ts` 只做类型导入，不出现 `insertBubble(`、`updateBubble(`、`this.kernel.`。
2. `agent.ts`、`store.ts`、`message-projector.ts`、`server.ts`、`page.ts` 只能导入 `orchestration/index.ts`，不查询 `task_groups` 或 `group_*` 表，不访问 `.groups.`。
3. `agent.ts` 不出现 `start_task_group`。

模块仍会导入 `message-projector.ts` 的纯解析函数 `readPlan`，这一项允许保留。

### 5.7 P0 实施状态

已完成：目录迁移、门面、四个接口中的工具路由、运行归属和交付入口，`store.extend` 建表，以及上述架构测试。全部现有测试通过，行为不变。

刻意留到后续阶段的三项：

- **`RunReadModel`**：模块仍通过 `AgentStore` 读取 tasks、runs 和问题卡，并复用 tasks 表登记每次尝试，以便沿用观察链。P1 改造结果读取、引入收件箱时一并收口，避免现在重写结果分类。
- **独立循环**：`tick()` 仍在 `poll()` 末尾调用，与之前相同。P1 引入收件箱后再挪到独立的 `IndependentLoop`，届时一起调整测试里依赖 `poll()` 顺序的用例。
- **组内运行的工具声明**：P0 时核心仍统一拒绝组内运行的客户端工具。P1 注册 worker 工具时改为向模块询问。

### 5.8 P1 实施状态

已完成，使用方式见[协作任务说明](GROUP_TASKS.zh-CN.md#步骤依赖与执行器回报)。与上文设计的差异：

- 依赖以步骤序号保存在步骤规格中，不新增列；状态仍由依赖和当前尝试推导。
- 执行器提问采用挂起工具调用的方式：问题写入收件箱，用户回答后作为该调用的回执交回。这样不依赖执行器的追加能力，重启后也能按已保存回执重放。P2 协调者回答问题时复用同一条路径。
- 前置结果重做或版本变化后，已完成的后续步骤标为需要重做，由用户决定重试，不自动消耗预算。
- 收件箱已记录 result、failure、question、answer、progress，P2 协调者直接读取。

`RunReadModel` 与独立循环已在 P1 之后收口，见第 5.12 节。

### 5.9 P2 实施状态

已完成。与上文设计的差异：

- 协调者只在未处理的提问和失败时唤醒，成功结果不唤醒，避免顺利路径多一次启动。
- P2 工具为 `answer_worker`、`retry_step`、`open_gate`、`finish_turn`。`add_task`、`follow_up`、`finalize` 留到 P3。
- 新计划默认协助级别，确认卡片可选为手动。旧计划没有该字段时按手动运行。
- 协助范围内：回答提问；失败步骤由协调者重试一次。再次重试、部分交付和其他决定变成决策门。先到的决定生效，重复相同决定成功，不同决定冲突。
- 协调者固定为发起计划的主助手；主助手不支持客户端工具时不唤醒。
- 用户操作改变上下文指纹后，进行中的协调作废。协调启动计入 8 次预算，每组最多唤醒 4 次。

### 5.10 P3 实施状态

已完成。与上文设计的差异：

- 协助级别默认仍为最多启动 8 次、最多新增 0 步，顺利路径的启动次数与 P2 相同。自动级别需在确认卡片上选择，默认最多启动 16 次、最多新增 2 步。
- 协助级别可回答提问、跟进已完成步骤、重试失败步骤一次。新增步骤、再次重试和部分交付变成决策门。用户批准新增后不受新增上限限制，但仍受启动预算和 8 步上限约束。
- 自动级别在全部工作步骤到达终态后唤醒一轮核对，核对结束前不启动汇总。成功结果本身仍不单独唤醒协助级别。
- 工具名为 `answer_worker`、`retry_step`、`follow_up`、`add_task`、`finalize`、`open_gate`、`wait`、`finish_turn`。
- `follow_up` 在执行器声明 `continue` 时沿用原 `chain_id` 续接，否则新开尝试并附上原要求、上次结果和本次跟进。
- 前置结果更新后，已完成的后续步骤记一封失败邮件，协调者可以决定是否重做。
- 授权范围写在计划 JSON 的 `max_starts`、`max_added`、`allow_partial`。启动上限 8–24，新增上限 0–4。并发仍为每组 2、全局 4。初始计划仍为 2–4 步，协调者追加后最多 8 个工作步骤。

### 5.11 P4 实施状态

已完成。内核声明 `worktree` 后，助手按第 9 节消费隔离工作区：

- 执行器目录读取 `capabilities.worktree`。未声明时，可并行的计划在确认卡片提示「当前不能隔离工作区。若这些步骤会改同一仓库，可能互相覆盖。」内核提供工作区接口且尚未就绪时，卡片可以保存 git 仓库的绝对路径。
- 不根据步骤文字判断是否写代码。用户勾选「改为依次执行」后，确认时为后续步骤补上对前一步的依赖。
- `report_result` 可附带 `artifacts.branch` 和 `artifacts.files`，组卡在步骤结果中展示。展示以内核快照里的 `workspace.branch` 为准。
- 只有执行器声明 `worktree` 时，启动请求才带 `workspace {kind: "git-worktree", repo: ".", base: "HEAD", name}`。隔离步骤可以改当前工作区里的文件；未隔离时仍要求不要写入。
- 启动快照中的 `workspace` 记在该次运行上。交付或停止后，组卡在合并决策门旁提供只读 diff，步骤折叠时仍可查看。用户确认后才调用合并或放弃；合并前重新读取 `head`。

### 5.12 只读模型与独立循环

已完成。编排模块通过 `RunReadModel` 读取任务、运行和问题卡，不再直接查 `tasks`、`runs`、`cards`。尝试仍登记在核心 `tasks` 表，以便沿用观察链。`tick()` 进入独立的 `IndependentLoop`：`poll()` 仍在观察之后等待这一轮调度，观察循环结束后也会提前唤醒一次。调度本身不占用助手闸门，避免停止组步骤时和 `stopTask` 互相等待。

### 5.13 需处理只在需要人时出现

已完成。协助或自动级别下，只要协调者还能接手未处理的失败或提问，组保持「执行中」，步骤提问显示「协调者处理中」，工作中心不计为待我处理。用户仍可直接回答。协调者无法唤醒、本轮结束后仍未解决、或打开决策门时，再回到「需处理」或「等你决定」。手动级别保持原来的提问和失败界面。

### 5.14 用户跟进已完成步骤

已完成。步骤完成后、汇总尚未开始执行前，用户可以只填写补充要求。新尝试带上原要求、上次结果和本次跟进；执行器声明 `continue` 时沿用原会话。这与协调者的 `follow_up` 走同一条派发路径。

### 5.15 运行卡活动流

已完成。组卡按时间显示最近 20 条收件箱记录。结果、失败和提问只给短节选，完整正文仍在步骤结果里。协调者的决定带一句理由，例如「步骤 1 失败，已重试：同一执行器再试一次」。折叠标题显示最近一条。收件箱原文不变，协调者仍读完整资料。

### 5.16 决策门复用问题卡

已完成。打开的决策门按问题卡渲染：选项、建议标记和「提交回答」。答案仍走 `resolve_gate`，不写入核心问题卡表。工作中心继续把决策门计为待我处理。

### 5.17 步骤提问复用问题卡

已完成。执行器提问按问题卡渲染。若 `ask_coordinator` 给了选项，可以直接选择，也可以另填。协助或自动级别下，协调者还能处理时按钮为「由我回答」。答案仍走原来的 `answer` 路径，交回原执行器。选项存在收件箱的 `options_json` 列，不拼进提问正文；协调者的事件资料和活动流从这一列读取。

### 5.18 评审修正

已完成（[PR #31](https://github.com/regenic-ai/regenic-agent/pull/31) 评审）：

- 自动级别且批准了部分交付时，协调者的 `finalize {partial:true}` 可以直接部分交付。协调者处理期间组保持「执行中」，部分交付因此同时接受「执行中」和「需处理」两个阶段，但要求每个步骤都已有结果、失败、停止或被前置步骤阻塞。
- `finalize` 不带 `partial` 时不再打开没有动作的门。全部步骤有结果时只记一条，汇总照常开始；仍有缺口时把错误交回协调者，提示改用 `partial`。协助级别或未批准部分交付时，`partial` 仍变成决策门。
- 恢复来源时，已有尝试和协调运行通过 `AnswerPort.adopt` 改挂到新来源，模块不再直接写 `tasks` 表。
- 页面去掉已无对应按钮的旧作答入口。

## 6. 分阶段实施

| 阶段 | 内容 | 依赖 | 主要收益 |
| --- | --- | --- | --- |
| P0（已完成） | 按第 5 节建立接缝，把现有协作组代码移入 `src/orchestration/`，行为不变 | 仅本仓库 | 后续阶段不再改动核心消息流；现有测试作为回归保护 |
| P1（已完成） | DAG 依赖 + worker 契约工具 + 收件箱 | P0 | 能表达“先 A 后 B”；完成判定可靠；消除 90 秒等待 |
| P2（已完成） | 协调者循环 + assisted 级别 + 决策门 | P1 | 失败和提问不再全部落到用户 |
| P3（已完成） | 跟进续接、auto 级别、追加任务、更大预算 | P2 | 大任务可持续推进 |
| P4（已完成） | worktree 隔离 + diff 审阅 + 合并门 | 内核 | 编码类并行可用 |

P0 先做的原因：P1–P3 新增的工具、运行归属和交付都会落在第 5.2 节列出的耦合点上，不先建接缝就只能继续往 `agent.ts` 里加分支。P0 只搬代码、不改行为，可以用现有测试逐步验证。

P1 先于 P2 的原因：协调者需要可靠的事件源（结构化完成和收件箱），否则只能每轮重读全部正文、自己猜状态。

## 7. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 费用失控 | 授权范围硬上限；协调者唤醒计入预算；连续唤醒上限与熔断 |
| 协调者死循环 | 每批邮件有去重键，同一批不会被处理两次；无新邮件不唤醒；`wait` 不消耗预算 |
| worker 结果注入指令 | 结果只作为资料传给协调者；协调者工具不能扩大授权范围，也不含 `send_message`、`remember` |
| 与用户操作并发冲突 | 版本检查 + 上下文指纹，用户操作使进行中的协调者决策作废 |
| 执行器不支持客户端工具 | 正文推断兜底并代写邮件；协调者要求主助手支持客户端工具，否则保持 manual |
| 旧数据库与回滚 | 新列可空，旧组按 manual + 无依赖运行；回滚前排空 v2 组 |

## 8. 已决定

1. **默认级别为 assisted**。确认卡片上仍可改为手动或自动。
2. **协调者固定为发起计划的主助手**，不提供另选。主助手不可用或不支持客户端工具时回到手动处理。
3. **决策门只由用户回答**，协调者不能代答。协调者工具里没有 `resolve_gate`，测试锁定这一点。
4. **worktree 由内核统一管理**。执行器只声明 `worktree` 能力，不各自实现。接口要求见第 9 节。

## 9. 对内核的 worktree 接口要求

本仓库已经按下列约定发送请求和展示结果，内核实现后无需再改编排模块的结构。内核跟踪：[regenic#575](https://github.com/regenic-ai/regenic/issues/575)。

**能力声明**。执行器目录的 `capabilities.worktree` 为 `true`，表示内核会为这个执行器的运行建隔离目录。未声明时，助手继续提示共享工作区，可选依次执行。内核 `GET/PUT /v1/me/workspace` 返回并保存 `{ root, ready }`；未就绪时本地执行器不声明该能力。

**启动**。`StartRunInput.workspace = {kind: "git-worktree", repo, base, name}`：

- `repo` 是会话工作目录里的仓库路径，`base` 是起点提交或分支，`name` 由助手给出，形如 `<组 id>-<步骤 key>`，同一名称重复启动必须得到同一目录（幂等）。
- 内核在派发前创建 worktree 和分支，把运行的工作目录指向它。创建失败时启动失败，不能退回共享目录。
- 续接（`continue`）沿用同一 worktree。

**保留与回报**。运行结束后保留 worktree，直到用户合并或放弃。运行快照带上 `workspace {path, branch, base, head, target}`，助手据此展示，不依赖执行器在 `report_result.artifacts` 里自报的分支。`target` 是合并目标分支。

**diff**。提供只读接口，按 worktree 名称返回相对 `base` 的变更文件列表和统一 diff，支持分页。

**合并与清理**。提供合并接口（目标分支、预期 `head`，`head` 已变化时拒绝）和放弃接口（删除 worktree 与分支）。两者都要幂等，带客户端请求编号。助手把合并做成决策门，由用户确认后调用。

**边界**。worktree 只在内核管理的工作目录内创建，不能指向任意路径；同一仓库的并发 worktree 数由内核限制，超出时启动排队或失败并给出原因。
