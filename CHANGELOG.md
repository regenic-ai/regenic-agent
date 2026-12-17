# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[0.2.2]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.2
[0.2.1]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.1
[0.2.0]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.2.0
[0.1.0]: https://github.com/regenic-ai/regenic-agent/releases/tag/v0.1.0
