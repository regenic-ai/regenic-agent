# regenic-agent

个人代理。本仓库是一个 [Regenic 应用](https://github.com/regenic-ai/regenic/blob/main/docs/zh/PERSONAL_AGENT.md)：内核按插件安装本目录，桌面端按 `regenic-extension.json` 拉起进程，侧栏名称来自声明里的「代理」。

插件 ID 是 `@regenicapi/regenic-agent`，版本写在 `package.json`，类型是 `app`。扩展 ID `regenic.agent` 记在 `legacyIds` 里，数据目录仍按这个 ID 存放。`regenic-extension.json` 仍保留，当前桌面端靠它启动。

应用只通过 HTTP 调用内核的 `/v1/me`。它不引用内核仓库里的包，内核也不把这份源码嵌进来，也不在进程里 import 本包。

## 安装

发布到应用市场之后，在桌面端「插件 → 应用市场」里安装。开发时在插件页点「从目录安装」，选本仓库目录。命令行对应：

```bash
pnpm --filter @regenic/local-cli exec regenic-local plugins install --dir /path/to/regenic-agent
```

加上 `--link` 时按链接安装，否则复制一份。安装前先在本目录执行 `npm run build`，桌面端启动的是 `dist/main.js`。装好后不用重启内核，侧栏出现「代理」。

## 开发

需要 Node.js 22.14 或更高版本（用到 `node:sqlite`）。本包没有第三方运行时依赖。

```bash
npm install
npm test
```

对着一份内核检出跑真实执行器的问题卡集成测试：

```bash
REGENIC_REPO=/path/to/regenic npm run test:kernel
```

未设置 `REGENIC_REPO`，或该检出里没有 `apps/api/test/personal-api-harness.cjs` 时，这组测试跳过。默认的 `npm test` 不依赖内核。
