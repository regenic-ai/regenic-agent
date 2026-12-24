# Schedule tasks from the assistant · 助手自然语言任务编排

**Implemented tool path · 工具链路已实现，验收未全部完成** · [Core #544](https://github.com/regenic-ai/regenic/pull/544) · [Contract and E01–E09](https://github.com/regenic-ai/regenic/blob/766ddec11d5491f0cc80597ac069bb6443960d1a/docs/en/AGENT_SCHEDULE_TOOLS.md) · [中文架构与验收标准](https://github.com/regenic-ai/regenic/blob/766ddec11d5491f0cc80597ac069bb6443960d1a/docs/zh/AGENT_SCHEDULE_TOOLS.md)

## User journey

“Research Regenic every morning.” Ask for the time if no explicit preference applies. On “nine, only when there is news”, the model selects the Core tool. Display the actual schedule, zone, next trigger and original chat from the receipt. When a report arrives, offer follow-up, edit, pause and history on that task. A paused task stays paused when its destination changes.

## Implementation sequence

1. **Route once.** In `src/command-service.ts` and `src/agent.ts` choose a single writer before enqueue. Persist the negotiated mode across retries. With `schedule_tools_v1` send the original utterance through the ordinary run. Bypass `dailyRequest()` and automatic daily creation. Keep explicit legacy commands behind the old mode. A failed tool call never falls through to legacy creation.
2. **Bind context.** The application supplies the origin reference, time zone preference and selected task reference to Core. The model interprets language. Core verifies scope, resolves trusted IDs and injects tool availability on new turns, continued threads and steers. Do not copy tokens or private metadata into model text. Preserve the origin across executor switches.
3. **Consume typed outcomes.** Add a schedule projection module alongside `message-projector.ts`. Extend `kernel-port.ts` and `kernel.ts` with receipt lookup and proposal resolution using the shared schema. Persist operation, proposal/version, task reference, origin, normalized schedule, enabled state and destination. Keep `agent.ts` responsible for coordination. `command-commit.ts` and `receipt-reconciler.ts` persist and reconcile the same operation across restart. No second write from a tool event.
4. **Render one card.** In `page.ts` key the card by operation ID. Deduplicate replayed receipts. Bind answers to the proposal ID and version. Preserve scroll, drafts and expanded activity. Keep the visible report in the message projector and tool activity in the progress view. Model prose alone cannot promote a card to success.
5. **Recover reports.** Reuse `delivery-sync.ts` and `delivery-state.ts`. Resolve legacy destination IDs as before. Persist by delivery key before advancing the page cursor. Defer unknown destinations. A report is separate from setup and a trial. When a report arrives, show the task card with follow-up, edit, pause and history. Quiet results stay in history. Cancellation suppresses late reminders. Follow-ups carry the selected task reference into the next tool-enabled conversation. An open confirmation stays a question until the user chooses; listing operations must not turn it into a saved card.

| Receipt | UI and next action |
| --- | --- |
| `needs_input` / `needs_confirmation` | Ask only for missing fields or show the proposed change and applicable choices. Cancel closes the proposal without creating a task. |
| `checking` | Show “Checking schedule”, query by operation ID and keep the composer available. |
| `committed` | Show title, full recurrence, enabled state, next occurrence and destination as 当前对话 / 原对话 / 其他对话 / 尚未绑定. A kept existing task uses the same snapshot and says it was not created again. Offer 立即试跑, 修改, 暂停 or 恢复, and 执行历史. Those buttons send a natural-language request that names the task reference. |
| `conflict` | Expire the original card, refresh the diff and request a new decision. Disable retry of the stale proposal. |
| `rejected` / `unsupported` | State what did not happen. Offer a correction or the Automations page. Never silently switch to a DSH timer. |

## Verification and rollout

- E01–E03. Extend `test/agent.test.cjs` and `test/command-lifecycle.test.cjs`. Replay alternate phrasing, advice, two open proposals, stale answers, missing receipts and double clicks. Assert one committed task, no duplicate card and zero legacy writes in tool mode.
- E04–E06. Extend `test/kernel-recovery.integration.cjs` with the pinned connector and real Core HTTP. Stop the assistant, trigger the schedule, inspect the feed, reopen twice. Verify A receives one report, B none. Distinguish quiet, failed, truncated and unresolved outcomes.
- E07–E09. Exercise edits from a report, executor switches, reconnect, cancellation, older Core and unavailable tools. Preserve pending drafts and old delivery addresses. Check the desktop visually and record the actual scheduled run independently of a trial.
- Enable only after Core receipts and DSH capability negotiation are available. Roll back new writes independently of reads. Drain persisted operations in their original mode. Retire `daily.ts` routing and `daily-choice.ts` only after old pending actions have drained and old reports still render.

## 中文执行清单

用户说「每天早上帮我做调研」时，缺少时间且没有偏好就追问。补答「九点，有新发现再告诉我」后，由执行器里的模型调用 Core 工具。卡片展示实际生效的时间、时区、下次触发和原对话。用户可从报告继续追问、调整周期、暂停或查看历史。

1. **路由。** 在 `command-service.ts` 和 `agent.ts` 入队前确定工具模式或兼容模式，随命令持久化。工具模式把原话交给模型，绕过固定句式识别。工具失败不能再从旧路径创建。确认按钮提交结构化选择，不能依赖本地化按钮文案。
2. **上下文。** 提交来源引用、时区偏好和选中的任务引用。Core 校验绑定并在新对话、续接和追加时刷新能力。切换执行器不改变原任务去向。不向模型传入令牌。
3. **投影。** 由 `schedule-projector.ts` 把回执投影成任务卡。通过 `kernel-port.ts` 和 `kernel.ts` 查询操作、提交确认。保存操作、方案版本、任务、来源与目标。`command-commit.ts` 和 `receipt-reconciler.ts` 负责重启对账。`agent.ts` 只协调，不再次创建。
4. **交互。** `schedule-card.ts` 展示标题、周期、下次执行、投递位置和试跑、修改、暂停、历史入口。`page.ts` 按操作 ID 更新同一张卡。缺信息先问，待确认展示差异，核对中允许继续聊天，提交成功展示实际配置。冲突使旧卡失效并刷新选择。拒绝或能力缺失提供修正或自动化入口。只有模型口头承诺时标为未确认。保留滚动位置、草稿和展开状态。
5. **补收。** 继续使用 `delivery-sync.ts` 和 `delivery-state.ts`。投递先落库再推进游标，未知归属暂存。创建、试跑、正式报告分开。报告到达后给出追问、修改、暂停和历史入口。无变化不打扰，取消后不补发提醒。后续操作携带选定任务引用，改投不改变暂停状态。待确认回执在用户选择前保持问题卡，查询操作不能把它显示成已保存。

**验收与迁移。** E01–E03 覆盖多种语言、咨询、多卡、防重复和丢回执。E04–E06 用 Core HTTP、指定连接器和助手验证离线、切换会话、重启两次和结果分类。E07–E09 验证改期、暂停、改投、旧版本降级和桌面草稿。真实到点触发单独留证。待 Core 和 DSH 支持后灰度开放；回滚只关闭新写入，保留旧命令对账和历史读取。旧确认消化完毕后再移除专用路由。
