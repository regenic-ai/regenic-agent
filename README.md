# Regenic Agent

[0.3 preview: work center, steering, rerouting and automatic planning, permissions and recovery (Chinese)](docs/GROUP_TASKS.zh-CN.md)

A personal agent app for [Regenic](https://github.com/regenic-ai/regenic). Send tasks from the desktop sidebar, select an installed executor, and follow the resulting work in one place.

[简体中文](README.zh-CN.md)

## Overview

Regenic Agent keeps conversations, tasks, question cards, and memory in its application data directory. It delegates execution to an available Regenic executor and communicates with the kernel over the `/v1/me` HTTP API. A working Regenic installation and a configured executor are required to run tasks. After a collaboration plan is confirmed, the final result can go to the originating conversation, or to a writable external address when the kernel provides one.

The app is installed as `@regenic-ai/regenic-agent`. Its legacy extension ID, `regenic.agent`, is retained for the data directory. The desktop host starts the app using `regenic-extension.json`.

[Architecture and message flow](docs/ARCHITECTURE.md) · [简体中文](docs/ARCHITECTURE.zh-CN.md)

## Conversation memory

Open Memory and choose automatic learning to update facts and preferences during chats. By default the assistant saves a fact only on explicit request. Pausing leaves handwritten settings and daily notes in effect. You can inspect sources, edit, pin, undo the last update, or delete entries. Saving from chat requires an executor with client tool support.

Facts live in the app's local `agent.db`. Selected context passes through Core and the current executor and may reach a remote model. Deleting a fact leaves past requests intact. Start a new conversation after deleting a fact to avoid carrying over earlier chat history.

## Getting started

Requirements: Node.js 22.14 or later and a working Regenic installation. See [Regenic setup](https://github.com/regenic-ai/regenic/blob/main/docs/en/SETUP_AND_CLI.md) for the host.

```bash
git clone https://github.com/regenic-ai/regenic-agent.git
cd regenic-agent
npm ci
npm run build
```

In the Regenic desktop plugin page, choose **Install from directory** and select this directory. The Agent page appears in the sidebar after installation. Configure an executor in Regenic before starting a task.

Alternatively, from a Regenic repository checkout, run:

```bash
pnpm --filter @regenic/local-cli exec regenic-local plugins install --dir /path/to/regenic-agent
```

Add `--link` to link the directory instead of copying it. Build the app before installing; the host starts `dist/main.js`.

## Daily research

Select an executor and send `每天 09:00 调研 Regenic 最近的改进` as a single message. This command schedules daily research on recent Regenic changes. Replace the 24-hour time and topic as needed. The confirmation shows the host's local time zone. Pause or remove the schedule in Automations.

The core and executor must be available to run the task. If the assistant is closed, the core keeps the report. On restart with the same data directory, the assistant retrieves the report and quotes the original request.

## Development

```bash
npm ci
npm test
npm run typecheck
```

The default tests do not require a kernel checkout. To run the kernel integration test against a Regenic checkout:

```bash
REGENIC_REPO=/path/to/regenic npm run test:kernel
```

The integration test is skipped if `REGENIC_REPO` is unset or the checkout does not contain `apps/api/test/personal-api-harness.cjs`.

## Releases

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Notable changes are recorded in [CHANGELOG.md](CHANGELOG.md). Released versions are published to npm as [`@regenic-ai/regenic-agent`](https://www.npmjs.com/package/@regenic-ai/regenic-agent).

## Contributing and security

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE).

### Agent sources and conversation accounts

When Core has exactly one executor pool for an Agent source, the assistant offers that source as a choice. Core selects an account for a new conversation and keeps subsequent turns on the same account. The assistant stores and checks the concrete binding when accepting run results. If pool discovery is unavailable, the existing conversation retains its selection and waits. Conversations bound to a concrete executor retain that selection. Group steps can select a source and record the concrete executor and installation for result verification.
