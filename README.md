# Regenic Agent

A personal agent app for [Regenic](https://github.com/regenic-ai/regenic). Send tasks from the desktop sidebar, select an installed executor, and follow the resulting work in one place.

[简体中文](README.zh-CN.md)

## Overview

Regenic Agent keeps conversations, tasks, question cards, and memory in its application data directory. It delegates execution to an available Regenic executor and communicates with the kernel over the `/v1/me` HTTP API. A working Regenic installation and a configured executor are required to run tasks.

The app is installed as `@regenic-ai/regenic-agent`. Its legacy extension ID, `regenic.agent`, is retained for the data directory. The desktop host starts the app using `regenic-extension.json`.

[Architecture and message flow](docs/ARCHITECTURE.md) · [简体中文](docs/ARCHITECTURE.zh-CN.md)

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
