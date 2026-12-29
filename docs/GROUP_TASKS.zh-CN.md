# 0.3 协作任务 · 手动编排预览

## 使用

在助手输入框选择「协作」，填写交付目标，分配 2–4 个独立步骤，检查汇总执行器后确认。示例：把一份已经获准使用的反馈摘要拆成“找出重复问题”和“核对缺失证据”，由指定执行器输出建议。在步骤中写清所需资料，助手不会自动附加整段对话或个人记忆。

每步收到总目标和自己的指令。汇总执行器收到目标、步骤说明（每步最多 500 字符）和可用结果（每步最多 5000 字符，节选会标明）。只选择有权看到这些内容的执行器。组内不开放助手的客户端工具。**执行器自己的工具和数据权限仍然生效**，当前版本不提供操作系统级只读隔离，也不会验证模型判断是否正确。请使用受信任且已配置相应权限的执行环境。

- 对话内展开每步可查看原始结果、运行编号、尝试次数及可用的证据编号。最终答案只写入发起对话。
- 每组最多并行两步。组任务全局最多四个活动运行，同一执行器同时运行一个组步骤。单组最多启动八次，包含汇总和手工重做。同键回执核对不计入。
- 启动状态不明时显示「核对启动」，使用相同请求重试，最长退避一分钟。未知受理状态不可直接重做。运行结束却无正文时继续同步，90 秒后可以选择重试或部分交付。重做后的旧结果不再参与综合。
- 全部成功自动汇总。部分失败后可以只重试失败项，也可以主动选择「用已有结果汇总」。后者会明确列出缺失步骤。汇总失败可单独重试。来源变更后原汇总失效，确认重新汇总后覆盖同一个答案。
- 停止后不再派发排队任务。已发出的任务需要 Core 核实停止结果，远端失联时可能停留在停止中。关闭页面不影响服务进程。服务退出期间不新增调度，重启后恢复。
- 本次范围为手动建组。自然语言自动拆分、改投、定向追加和跨会话待办入口尚未开放。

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

本地 API 使用与其他页面相同的 page secret。POST /api/task-groups 接收 client_request_id、conversation_id、goal、executor_id 和 steps。每步有 instruction 与 executor_id。GET /api/state 返回 task_groups。POST /api/task-groups/:id/actions 使用 action、client_request_id、expected_version，单步重试还要传 step_key、expected_task_id。动作有 retry、partial、retry_summary、stop。

## 验证

在本仓库构建后运行下列测试。Core 联调使用已构建的相邻 regenic 仓库及临时数据库，HTTP 执行器为本机测试替身。设置 REGENIC_TEST_CHROME 为 Chrome 可执行路径可启用无头浏览器用例。

~~~sh
npm run build
node --experimental-sqlite --test test/group*.test.cjs
REGENIC_REPO="$(cd ../regenic && pwd)" node --experimental-sqlite --test test/group-http.integration.cjs
~~~

回滚前先排空或确认停止活动组，备份 agent.db。旧版助手无法识别组任务归属。此预览的版本号为 0.3.0-alpha.1，尚未对外发布。
