# 开发与测试

使用 Node.js 24.5+、npm 和 Git。在仓库根目录安装锁定的依赖，构建网页和 Connector，再运行测试。

```sh
npm ci
npm run build
npm test
```

`npm test` 启动临时 PostgreSQL 实例，使用隔离的测试数据。运行实际服务前，按[部署指南](deployment.md#原生运行)单独配置数据库和 GitHub 登录。

## 代码结构

| 目录 | 内容 |
| --- | --- |
| [apps/web](../apps/web) | 网页工作区、项目、阅读器与会话 |
| [apps/server](../apps/server) | API、任务调度、权限和文件服务 |
| [apps/connector](../apps/connector) | 设备配对、客户端适配与任务执行 |
| [apps/menubar](../apps/menubar) 和 [apps/windows](../apps/windows) | Mac 菜单栏和 Windows 托盘 |
| [packages](../packages) 和 [db](../db) | 共享协议与数据库迁移 |
| [scripts](../scripts) 和 [tests](../tests) | 部署、恢复和回归测试 |

## 按改动选择测试

| 命令 | 用途 | 环境 |
| --- | --- | --- |
| `npm run typecheck` | TypeScript 类型检查 | 已安装依赖 |
| `npm run test:onboard` | 邀请、设备配对与重连 | Chrome |
| `npm run test:web` | 项目、会话、文件和权限交互 | Chrome |
| `npm run test:recovery` | 原件、撤权、跨版本升级和在途任务恢复 | PostgreSQL 17 客户端 |
| `npm run probe -- antigravity pi opencode` | 检查指定客户端的本机环境 | 对应 CLI 和模型配置 |

运行网页测试前先构建。涉及真实外部账号的测试单独启用。`LINKER_LIVE_GITHUB=1` 会访问 GitHub 测试仓库，`LINKER_LIVE_CODEX_STEER=1` 会调用已登录的 Codex。

## 验证客户端输入和续接

在 macOS 上用[本地回环脚本](../tests/cli-image-loopback.ts)核对原版 CLI 接收到的文本、图片和文档，以及后续指令是否进入同一个会话。该脚本使用 `/usr/bin/sandbox-exec`、临时配置、占位密钥和本机模拟模型。传入客户端名称、可执行程序或 JS 入口的绝对路径，以及预期的完整版本字符串。下面的命令检查 Codex 0.179.0。

```sh
node --import tsx tests/cli-image-loopback.ts codex "$(command -v codex)" 'codex-cli 0.179.0'
```

脚本支持 `codex`、`claude`、`gemini`、`antigravity`、`pi` 和 `opencode`。使用对应客户端的实际版本字符串。

## 构建桌面端

`npm run build:connector` 在 `apps/connector/dist` 生成 `connector.mjs` 和 Windows 源码启动包。解压后由 `Start.cmd` 在 Windows 本机编译。要打包预编译版本，可先将程序放到 `apps/windows/dist/AgentLinker.exe`，再运行 `npm run build:connector -- --windows-exe`。

在 Apple 芯片 Mac 上生成 Connector 后执行 `/bin/bash apps/menubar/build.sh`。要让 Linux 服务提供对应的 Mac 下载，将生成的 `apps/connector/dist/Agent-Linker-Mac-<摘要>.zip` 同名复制到服务端的相同目录。使用匹配的网页、服务端和 Connector 版本。

[返回首页](../README.md)
