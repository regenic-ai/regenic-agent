# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.7] - 2026-12-25

问题卡片按内核统一的卡片格式完整显示：卡片标题和说明、审批与计划审阅的标识、每道题的补充说明、选项说明和建议项。允许跳过的题可以不答直接提交。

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

[0.2.6]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.6
[0.2.5]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.5
[0.2.4]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.4
[0.2.3]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.3
[0.2.2]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.2
[0.2.1]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.1
[0.2.0]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.0
[0.1.0]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.1.0
