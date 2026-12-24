# Contributing

Bug reports, documentation improvements, and pull requests are welcome. You can write issues and pull requests in English or Chinese.

## Report a problem

Search existing issues first. Include the steps to reproduce, expected and actual behavior, Node.js and Regenic versions, and relevant logs with credentials and private data removed. Report security vulnerabilities through the process in [SECURITY.md](SECURITY.md), not a public issue.

## Submit a change

1. For a substantial change, open an issue first to discuss its scope.
2. Fork the repository and create a branch for the change.
3. Install dependencies with `npm ci`, make the change, and update documentation or tests where relevant.
4. Run `npm test` and `npm run typecheck`. If the change affects kernel integration, also run `REGENIC_REPO=/path/to/regenic npm run test:kernel` and verify that the test did not skip.
5. Open a pull request describing the problem, the change, and how it was tested. Link any related issue.

`npm test` skips browser tests by default. CI enables them on its Linux runner by setting `REGENIC_TEST_CHROME` to the test browser executable. Use a dedicated test environment for these cases. If the browser fails to start, the first case fails and the remaining browser cases skip without relaunching it.

Keep English and Chinese README content aligned when changing user-facing behavior. Please follow the [Regenic code of conduct](https://github.com/regenic-ai/regenic-book/blob/main/CODE_OF_CONDUCT.md).

This project is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
