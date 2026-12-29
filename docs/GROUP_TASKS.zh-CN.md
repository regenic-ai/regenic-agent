# 0.3 协作任务 · 工作中心与多执行器协作预览

## 在对话中自动规划

例如向主助手发送“请分两路并行核查本周反馈和发布记录，最后汇总成三条建议”。当主助手调用 start_task_group 时，原消息下会出现协作计划。确认前不会创建任何子任务或启动综合。用户可以选择以下操作。

- **确认并开始**。助手重新核对执行器是否可用，然后派发步骤。重启和重复点击都沿用原计划。
- **调整计划**。修改总目标、各步指令、执行器或汇总人，在表单里确认最后一版。
- **放弃**。保留已放弃记录，不再调度这份计划。

需要 Core 的 client_tools_v1 和支持客户端工具的前台执行器。自动拆解由当前模型按请求判断，是否触发取决于模型的工具调用。前台每轮获得最多 16 个可交互执行器的 ID、名称和所声明的能力。模型指定的执行器必须在该轮清单中，未指定的步骤按计划内已分配的数量均衡分配，默认由主执行器综合。后台任务和定时任务不声明规划工具。模型无法通过该工具自行授权。执行器原生工具仍受各自环境管理。

## 手动创建

在助手输入框选择「协作」，填写交付目标，分配 2–4 个独立步骤，检查汇总执行器后确认。示例：把一份已经获准使用的反馈摘要拆成“找出重复问题”和“核对缺失证据”，由指定执行器输出建议。在步骤中写清所需资料，助手不会自动附加整段对话或个人记忆。

每步收到总目标和自己的指令。汇总执行器收到目标、步骤说明（每步最多 500 字符）和可用结果（每步最多 5000 字符，节选会标明）。只选择有权看到这些内容的执行器。组内不开放助手的客户端工具。**执行器自己的工具和数据权限仍然生效**，当前版本不提供操作系统级只读隔离，也不会验证模型判断是否正确。请使用受信任且已配置相应权限的执行环境。

- 对话内展开每步可查看原始结果、运行编号、尝试次数及可用的证据编号。最终答案只写入发起对话。
- 每组最多并行两步。组任务全局最多四个活动运行，同一执行器同时运行一个组步骤。单组最多启动八次，包含汇总和手工重做。同键回执核对不计入。
- 启动状态不明时显示「核对启动」，使用相同请求重试，最长退避一分钟。未知受理状态不可直接重做。运行结束却无正文时继续同步，90 秒后可以选择重试或部分交付。重做后的旧结果不再参与综合。
- 全部成功自动汇总。部分失败后可以只重试失败项，也可以主动选择「用已有结果汇总」。后者会明确列出缺失步骤。汇总失败可单独重试。来源变更后原汇总失效，确认重新汇总后覆盖同一个答案。
- 停止后不再派发排队任务。已发出的任务需要 Core 核实停止结果，远端失联时可能停留在停止中。关闭页面不影响服务进程。服务退出期间不新增调度，重启后恢复。

## 跨会话工作中心

从侧栏打开「工作中心」，按待我处理、工作中或已结束筛选。协作组按组显示，另列独立后台任务和待回复或待发送的对话卡片。搜索会话标题、目标、步骤说明或组内执行器名称。点击条目回到原会话，操作前核对目标和当前执行器。待确认计划和需要决策的失败组都计入待办。

- **追加要求**可用于支持追加的运行中分支。DSH 收到追加后先完成当前轮，再用同一执行器开启一次修订，保留原要求、追加说明和最多 5000 字初稿。只将修订结果用于汇总，消耗一次尝试预算。初稿缺失时沿用 90 秒等待窗口，超时后仅带要求重做。其他执行器使用原生追加接口。「已受理」指执行器接受了输入，仍应核对成品是否采纳要求。丢失回执时先按原运行和请求编号查询。
- **改投 / 返工**允许在首次汇总前修改分支的完整指令，或选择另一台执行器。新尝试只带总目标和该步完整指令，之前的补充要求需手动写入。每次改投消耗一次尝试预算，含尚未启动的排队项。旧结果退出汇总，其他分支保留。
- 正在运行时先请求取消，等待原运行结束再重新派发。未声明取消能力时等自然结束。如果取消请求被明确拒绝，请检查原运行后再操作。启动回执未知时先核对，遇到问题卡时先处理问题。改投无法撤销原执行器已产生的外部效果。
- **改投汇总**在汇总失败后可用。选择有权读取所有入选资料的新执行器并确认，无需重跑分支。操作核对期间暂停综合。停止整组会取消待处理的改投。


## 模块与恢复

组内业务尝试由 group_attempts 作为专用派发队列。避免前台命令恢复和组队列同时重放同一请求。GroupLoop 在建组、操作和 poll 后推进。SQLite 事务保护步骤指针、任务与请求冻结、回执绑定、综合快照和交付。网络请求在事务外通过 ExecutionRuntime 的 background 通道发出。复用原 tasks、runs、问题卡、观察循环、结果游标与 collectResults。worker 与 synthesis 的正文由组卡和最终答案消费，MessageProjector 不另发气泡。

| 写入时机 | 恢复依据 |
| --- | --- |
| 创建组 | request_key + 请求指纹，重复提交返回原编号 |
| 启动前 | tasks.start_request 固定请求；group_attempts.dispatch 区分排队、核对和已受理 |
| 收到结果 | 当前 task、run、版本、证据，空内容不视作结论 |
| 开始综合 | group_summaries 的 generation 和 manifest_hash 冻结有效输入 |
| 最终交付 | 稳定的 group-answer-组编号和原会话，发布与组状态在同一事务 |
| 用户操作 | group_actions 记录请求键和参数指纹，版本冲突返回 409 |

本地 API 使用与其他页面相同的 page secret。POST /api/task-groups 接收 client_request_id、conversation_id、goal、executor_id 和 steps。每步有 instruction 与 executor_id。GET /api/state 返回 task_groups。POST /api/task-groups/:id/actions 使用 action、client_request_id、expected_version，单步重试还要传 step_key、expected_task_id。动作包括 approve、decline、retry、partial、retry_summary、stop、steer、reroute。steer 和 reroute 还须携带 step_key、expected_task_id 和 expected_run_id（未启动时为 null）。追加使用 text，改投使用 executor_id，可用 text 覆盖完整指令。汇总改投指定 __summary，沿用综合模板。group_controls 记录每次干预及回执，重启后继续核对。approve 可选 plan 对象，内含最终的 goal、executor_id 和 steps。计划和工具回执在同一事务写入，待确认组不会进入编排循环。数据库触发器禁止未确认组写入派发队列。

## 验证

在本仓库构建后运行下列测试。Core 联调使用已构建的相邻 regenic 仓库及临时数据库，HTTP 执行器为本机测试替身。设置 REGENIC_TEST_CHROME 为 Chrome 可执行路径可启用无头浏览器用例。

~~~sh
npm run build
node --experimental-sqlite --test test/group*.test.cjs
REGENIC_REPO="$(cd ../regenic && pwd)" node --experimental-sqlite --test test/group*.integration.cjs
~~~

### 可选的真实执行器实测

新版 Core 支持通过 REGENIC_CODEX_BIN 和 REGENIC_CLAUDE_BIN 指定 CLI 绝对路径。仅配置已授权的执行器。CLI 用于独立分支和汇总，自动规划需要支持客户端工具的主助手，例如 DSH。详见 Core 的 docs/zh/LOCAL_CLI_EXECUTORS.md。

只运行已配置的 DSH 和 Codex 时，使用下面的双执行器模式。第三步会从排队中的 DSH 改投 Codex，脚本同时核对 DSH 修订结果与汇总中是否保留 VERIFY-A6 标记。

~~~sh
REGENIC_DUAL=1 REGENIC_LIVE=1 node --experimental-sqlite scripts/group-live.cjs dsh codex
~~~

### 三执行器实测

在源码仓库构建后，为本地进程提供 REGENIC_API_ORIGIN 和 REGENIC_PERSONAL_API_KEY。运行下列命令时用实际注册的三个 ID 替换参数。第一条仅预检，第二条会产生真实模型调用、费用和 Core 记录。请仅在授权的测试环境执行。脚本使用临时助手数据库和固定合成题，直接创建手动组，核对并发、DSH 修订结果、排队改投 Claude、Codex 汇总和原会话唯一交付。它不安装执行器，未注册或未返回正确结果时会失败。若中途退出，请在 Core 检查仍活动的运行。

~~~sh
node --experimental-sqlite scripts/group-live.cjs dsh codex claude
REGENIC_LIVE=1 node --experimental-sqlite scripts/group-live.cjs dsh codex claude
~~~

回滚前先放弃所有待确认计划，再排空或确认停止活动组，备份 agent.db。旧版助手无法识别组任务归属。此预览的版本号为 0.3.0-alpha.4，尚未对外发布。
