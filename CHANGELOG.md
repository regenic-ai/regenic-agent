# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Record new collaboration messages in one log, and keep groups created before the log on their old inbox and decision records until they finish.
- Let a step or the coordinator propose an outbound message. Messages that do not go to the originating conversation wait for the user to approve, edit, or reject them, and a failed send can be retried without sending the successful ones again.
- Let a collaboration deliver to a writable external address chosen by display name. External sends go through the core outbox, keep the same message id while a receipt is checked, and mark structured content that the address does not accept.
- Keep a sent external delivery unchanged when the summary later changes, and ask the user to send the new text as a separate message. If the user rejects or abandons that delivery, the group asks where to send it instead of staying in summary.
- Treat an unknown kernel send outcome as still checking, reject structured content until an address declares a format, and tell steps to propose outbound messages instead of sending them.

- When merging step worktrees hits a conflict, name the step and the conflicting files, keep the steps that already merged, and let the user abandon or keep only the rest. The summary step no longer gets its own worktree.

- Show kernel worktree branches on group steps, open a read-only diff, and ask the user to merge or abandon those checkouts after delivery. Keeping the checkouts leaves a later merge or abandon action on the card, and a redo after merge or abandon starts a new worktree.
- Let the user save the kernel git workspace root from the plan card, so isolated checkouts can start. A refused worktree start now shows why.
- Let isolated group steps edit files in their own worktree.
- Keep worktree diffs on the delivered group card, including while the steps are folded, so the merge decision can be reviewed.
- After a group is stopped, ask the user to merge, abandon, or keep any isolated worktrees that are still open.
- Let auto coordination deliver partially inside the approved scope while the group is still running. A summary request with a step still missing goes back to the coordinator instead of opening an empty gate.
- Move recovered group attempts to the new origin through the answer port, and keep worker question options in their own mail column.
- Render worker questions with the shared question card, including any options the executor offered.
- Render group decision gates with the shared question card, and keep the chosen option across refreshes.
- Show a timed activity stream on the group card, with short worker reports and the coordinator's decision reasons.
- Let the user follow up a finished group step with the original assignment and last result, resuming the same executor when it can continue.
- Keep a coordinated group in progress while the coordinator can still handle a worker failure or question, and ask the user only when a person is needed.
- Carry the previous assignment and last result into a reworked group step, and resume the same executor when it supports continuation.
- Read group execution state through a read model and run group scheduling on its own loop.
- Warn when parallel steps share a workspace, let the user serialize them, and keep reported files on the step result until the kernel can isolate worktrees.
- Let the coordinator follow up finished steps, add work inside an approved envelope, and run in auto mode with a larger start budget.
- Wake a coordinator on worker questions and step failures. In assisted mode it may answer or retry once, and otherwise opens a decision gate for the user.
- Let plan steps declare dependencies, start them after their inputs finish and hand them the upstream results.
- Give tool-capable group workers report, question and progress tools, record every report in a group inbox and let users answer worker questions.
- Move task groups into an orchestration module behind a facade. The core routes planner calls, projection ownership and answer writes through ports, with architecture tests guarding the boundary.
- Return steps that differ only in punctuation or filler words to the planner. Hint at likely summary or dependent steps on the approval card without changing the plan.

### Fixed

- The assistant appears in the sidebar again when startup recovery takes longer than the host's health check. The app listens and answers `/health` before recovery and the first poll finish, and the page shows 助手正在启动… until it is ready. A failed start is retried in the same process. ([#29](https://github.com/regenic-ai/regenic-agent/issues/29))

## [0.3.0-alpha.12] - 2026-12-30

- Use actual cancellation status in attempt history and diagnostics.
- Offer scoped, budgeted impact analysis with the original planner, manual overrides and a local fallback.
- Rotate group dispatch priority and flag unsupported remote cancellation during intervention.

## [0.3.0-alpha.11] - 2026-12-30

- Prioritize explicit preservation over incidental formatting matches. Preserve access restrictions and scope worker responses to their assigned step.

## [0.3.0-alpha.10] - 2026-12-30

- Preview explicit scoped instruction replacements and separate inherited background from the latest worker assignment.

## [0.3.0-alpha.9] - 2026-12-30

- Preview local impact suggestions, revise active work or synthesis, and recover pending replacements across restarts.
- Restore undelivered groups with a missing origin by explicit selection. Open available source threads and clear superseded result excerpts.

## [0.3.0-alpha.8] - 2026-12-30

- Support stopping or excluding a branch, explicit partial delivery, group snapshots and step action receipts.

## [0.3.0-alpha.7] - 2026-12-30

- Reuse unaffected results across goal revisions and retain pinned version history.
- Add source navigation, explicit evidence review, partial coverage and unread delivery hints.
- Hold offline starts, reroute queued summaries, guard active conversations and reject unsupported strict read-only requests.

## [0.3.0-alpha.6] - 2026-12-30

- Add a single-task option, shared acceptance requirements and an approval budget preview.
- Show collapsible steps, attempt history and delivery diagnostics in the work center.
- Gate new groups and automatic executor selection while preserving recovery of existing groups.

## [0.3.0-alpha.5] - 2026-12-29

- Keep an in-flight addition bound to its step and run when a sibling finishes.
- Separate approval from the delivery goal and suppress stale planning status in the final answer.

## [0.2.14] - 2026-12-28

### Added

- The assistant keeps local memory for facts and preferences. Automatic learning is opt-in. By default a fact is saved only when you ask. You can inspect sources, edit, pin, undo the last update, or delete an entry.
- A continued session receives memory again only after the selected facts change.

### Fixed

- Chat shows the local memory receipt. If the executor confirms a different result, the reply is corrected from that receipt.

## [0.2.13] - 2026-12-27

### Changed

- Waiting feedback stays on the conversation whose executor and chain are actually running.
- A queued turn starts its clock when it is dispatched. The original message time stays as written.
- Free text submitted while a client question is still open waits for the next turn, even if the executor can take follow-up input.

### Fixed

- Answered question cards and the messages attached to them show before the final reply. Stored order is unchanged.
- Table cells keep escaped pipes and inline code.
- Unsubmitted question answers stay with the conversation they were typed in.

## [0.2.12] - 2026-12-26

### Added

- Chat messages can be copied, and a user message can be filled back into the composer. Code blocks and tables have their own copy action.
- A finished turn shows how long it took.

### Fixed

- A reply the Agent writes after you answer its question shows under that question. It used to be stored as an unbound source line and hidden from the chat.
- Accepted follow-ups stay with their original turn. Earlier replies from matching executor turns can be expanded separately from the final answer.
- Reading a conversation or an expanded execution log no longer jumps back to the start when older steps arrive or you return from another chat or Memory.
- Tool steps that arrive after the answer stay with that turn's execution record, instead of appearing as a second record under the reply.

## [0.2.11] - 2026-12-26

### Fixed

- An open question stays answerable when the same turn also calls stay_quiet. A card whose call has already ended closes instead of failing the next click. An unreadable client-call list does not close those cards.

## [0.2.10] - 2026-12-26

### Added

- A live chat turn has a 停止 button. The turn ends when the kernel confirms the stop, and shows 正在停止 until then.
- Each turn links to its execution session when one is available.
- Failed turns offer an editable draft on the original Agent. Restoring the draft does not send it.

### Changed

- Unbound source records keep their native type and thread status. The chat no longer infers running or failed from age.
- Turns stay on the Agent and conversation they started on, including delayed desktop delivery and journal replay.
- Front turns send client tools. A later completion claim can end a turn that still looked busy.
- Revised source steps stay on the turn where they first appeared. The chat fold counts tool steps only.
- Progress uses observed states and timestamps.

### Fixed

- Decision cards wait until a bound request has its first update.
- The executor selector waits until it is mounted before checking its value.

## [0.2.9] - 2026-12-25

### Added

- Question cards show the kernel's unified fields: card title and detail, approval or plan-review presentation, each question's detail, option descriptions, and the suggested option. A question marked skippable can be submitted unanswered.
- Each conversation remembers the agent it talks to. Opening a conversation restores that agent, and a new conversation starts on the last agent used if it is still available.
- After a stall or a dead executor process, the front message is retried once and the chat says the previous turn did not finish. A working turn with no activity update for 3 minutes is labeled as possibly stuck.

## [0.2.8] - 2026-12-25

### Changed

- The published package now matches main, including the client-tools assistant.

## [0.2.7] - 2026-12-25

### Added

- The assistant declares client tools on each run: ask the user, send a message, start a task, remember a line, and stay quiet. Core forwards the calls, and the same session continues after the result.
- The memory page can edit the role, preview the unsaved draft with each section labeled, and undo a line the assistant just remembered.

### Changed

- Replies are shown as written. The text action protocol is no longer parsed.
- The prompt is assembled from the user's role, about, and rules, then system tool and context notes, then the current turn. A continued session gets the user layer again only after it changes.
- An executor without client tools can still chat. Sending a message, starting a background task, and remembering need a client-tools executor.

## [0.2.6] - 2026-12-24

### Added

- Each topic stays in its own conversation. The sidebar lists conversations, starts a new one, and lets you rename or archive one.
- Executor sessions that belong to no turn are listed under 执行记录 and open as a read-only timeline.
- Replies render a small Markdown subset, with local times.

### Changed

- History written before this change moves into one default conversation.
- The chat shows the conversation. Run and session ids stay in the record.
- Status labels and notices use shorter wording, and the page follows a minimal light and dark style.

### Fixed

- A failed daily schedule notice stays in the conversation that asked for it.

## [0.2.5] - 2026-12-24

### Added

- Executor-owned sessions appear as runs. A fired reminder, its steps, and the report it produced stay together.
- Reports in those sessions are readable text, with links, copy, and a one-line preview. The raw schedule prompt and low-level steps stay folded.
- The chat can jump back to the latest message.

### Changed

- The page opens on the latest report.

### Fixed

- A finished latest run that left no report is marked as finished. An active latest run stays running.

## [0.2.4] - 2026-12-24

### Added

- Daily research can be scheduled from a single assistant message. The confirmation shows the host time zone, and the report returns to the original request.
- When Core offers schedule tools, a spoken schedule request shows a confirmation or task card with the actual recurrence, next run, destination, and pause state.
- If the assistant is closed when a scheduled report is ready, the report is recovered after restart from the same data directory.

### Changed

- The license is MIT + NO CLAUDE (MITNC-1.0).
- A finished run can still deliver its answer after execution status has moved on. A later revision replaces the visible message.
- Scheduled report text uses the same visible-reply parsing as chat, so protocol notes stay out of the bubble.

### Fixed

- Ordinary starts, continues, and background tasks are saved before the network call and recovered after a lost receipt, an offline executor, or a restart.
- Sending the same daily command again, including for a paused task, asks for confirmation instead of creating another schedule.
- After a destination change, a stale confirmation expires and the assistant asks again.

## [0.2.3] - 2026-12-18

### Added

- The chat shows whether a turn is starting, working, or waiting for an answer.

### Fixed

- A plain reply that comes before a NOTE directive is kept. Replies the previous parser hid are restored once.
- An unfinished run keeps its previous parse positions after the parser change.
- When the kernel cannot confirm that a task started, the chat says to check the executor before trying again.

## [0.2.2] - 2026-12-17

### Changed

- The Chinese name is now 助手. The sidebar, the app card, and the first greeting use the same name.

## [0.2.1] - 2026-12-17

### Fixed

- A chat message is still sent when the desktop host cannot store its outgoing journal. The app keeps the message itself.

### Changed

- A failed send can be retried from under the message.
- Starter cards use the assistant layout, and the composer grows with the draft.
- The chat page follows the desktop chrome.

## [0.2.0] - 2026-12-17

### Added

- Apps-page metadata that classifies the app as a task workspace, including English and Chinese summaries, capabilities, and data use.

### Changed

- The chat page has a clearer layout, an empty state when no executor is installed, and a dark theme when the host requests one.
- Enter sends a message. Shift+Enter inserts a new line.
- The conversation stays near the latest message while it is being followed.

## [0.1.0] - 2026-12-17

### Added

- Initial release of the Regenic personal agent application.
- Conversations, tasks, question cards, and memory stored in the application data directory.
- Task execution delegated to an installed Regenic executor through the kernel `/v1/me` API.
- A sidebar chat page, including a first-open greeting with suggestions taken from recent conversations.
- Installation, contribution, and security documentation in English and Chinese.
- MIT license.

[0.2.9]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.9
[0.2.8]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.8
[0.2.7]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.7
[0.2.6]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.6
[0.2.5]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.5
[0.2.4]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.4
[0.2.3]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.3
[0.2.2]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.2
[0.2.1]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.1
[0.2.0]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.0
[0.1.0]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.1.0
