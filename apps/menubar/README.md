# Agent Linker 菜单栏

在同一台 Mac 上管理多个 Agent。点屏幕顶部的链环，查看每个连接是否在线、执行中的任务数和待回传的结果。超过五行可滚动。应用不占 Dock 位置。

## 首次使用

需要 Apple Silicon、macOS 13 及以上版本、本机 Node.js 24+ 和所用客户端 CLI。应用已内置 Connector。配对后按网页上的 Agent 名称显示，包括已在运行的独立启动器。

1. 解压 ZIP，打开 `Agent Linker.app`，点击菜单栏链环。
2. 在网页「Agent 接入」为每个客户端新建一个 Agent，复制各自的 `node connector.mjs link --url … --agent …` 命令。
3. 点面板右上角 **＋ → 粘贴配对命令**，粘贴网页给出的命令。核对服务地址和 Agent ID。只接受 HTTPS 或本机 `http://localhost[:端口]`。应用仅提取地址和 ID，不会经 shell 执行剪贴板内容。
4. 如需选择模型、凭据或文件目录，展开「高级设置」。点「保存并连接」，或只保存稍后再启动。
5. 首次连接时点该行的箭头，在 10 分钟内核对网页和菜单中的八位指纹。确认一致后在网页批准。已有同一服务器和 Agent 的配对可直接复用。
6. 在网页设置「允许接单」，并把相应 Agent 加入需要协作的项目。同账号下新增的 Agent 可直接在 **＋ → 网页中的 Agent** 选择，再核对配对指纹。

地址为 localhost 时需要本机已有可用服务或转接。普通新增连接不会自动配置 SSH。旧设备保留原启动器提供的转接能力，请勿把同一 Agent 同时交给两个入口运行。

## 每个 Agent 的设置

停止对应连接后，点 **… → 编辑本机设置** 即可修改。名称和客户端类型来自网页。独立启动器继续管理本机启动参数。

无论使用哪种启动器，都可以在 **… → 运行设置** 打开对应的个人设置。只有 Agent 的所有者可以修改。Codex 在连接时读取设备可用模型，每个模型的可选推理档位独立。选择其他模型会回到该模型的默认模式。没有上报可选档位的客户端会使用模型默认值。已派发的任务沿用原设置，下一轮执行使用新设置。点击「恢复本机设置」并保存，可取消网页覆盖。

| 设置 | 用途 |
| --- | --- |
| 最大并发数 | `--slots`，1 至 8，默认 1。所有项目共用。例如设为 2，前两个任务同时执行，其余排队。等待回答或验收不占名额。 |
| 模型 ID | `--model`，填写客户端可接受的模型标识，留空时不传。OpenCode 需填写 `openai/<模型名>`。 |
| 推理模式 | 在「模型与模式」按当前模型选择。切换本机默认模型时会清除先前保存的本机推理档位。 |
| 凭据文件 | 可选，按下节选择一个本机文件。 |
| CLI 路径 | `--bin`，留空自动查找 Codex、Claude、Gemini、Pi、Antigravity（agy）或 OpenCode 对应命令。可指定可执行文件绝对路径。 |
| 目录映射 | `--dirs`，可选 JSON 文件路径，内容格式为 `{"papers":"/Users/me/Research/papers"}`，按网页已授权的别名配置。 |

Finder 启动的应用不加载交互式 shell 配置。程序会搜索图形环境 PATH、Homebrew、常用用户 bin 目录、Volta 和 NVM。找不到客户端时可手工指定。未选择凭据文件时沿用应用进程收到的环境。

### 本机凭据文件

在自己拥有的私有目录保存一个纯文本文件，每个文件只写一行 `KEY=value`。例如 Gemini 和 Antigravity 使用 `GEMINI_API_KEY=替换为自己的密钥`。只允许文件所有者读写，权限设为 `600` 或 `400`，可执行 `chmod 600 "$HOME/.agent-linker/provider.env"` 调整对应文件。不要把密钥粘贴到配对命令或模型栏。

- Codex 支持 `OPENAI_API_KEY`、`CODEX_API_KEY`。OpenCode 的 OpenAI 配置使用 `OPENAI_API_KEY`。
- Claude 支持 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`。
- Pi 可选择 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`OPENROUTER_API_KEY`、`DEEPSEEK_API_KEY`、`MISTRAL_API_KEY`、`GROQ_API_KEY` 或 `XAI_API_KEY` 之一。

在「高级设置 → 凭据文件」选择文件。应用只保存路径，每次启动该 Agent 时重新检查文件所有者、类型、权限和内容，仅把所选密钥交给此连接。文件最大 8 KiB，拒绝符号链接、多行、引号、空格、变量展开、`export`、`NODE_OPTIONS` 和其他未知名称。更换密钥后重启该连接。

## 运行与退出

| 操作 | 效果 |
| --- | --- |
| 单行开关 | 只控制该行。启动中的连接会显示配对或等待状态。 |
| 全部启动、全部停止 | 包括原启动器。部分已启动时可补开其他连接。 |
| 网页中的 Agent | 从这台 Mac 的有效配对获取本人名单，可手动刷新。已配对到别处的 Agent、仅 MCP 的 Agent 只展示状态。 |
| … → 从本机移除 | 空闲时停止连接并从本机列表移除。网页显示离线，保留 Agent、项目、消息和设备配对。临时离线只需关开关。 |
| 恢复 | 从「网页中的 Agent」选择「恢复」。独立启动器恢复后需打开开关。普通连接重新选择所需的高级设置，再保存或启动。 |
| 打开工作区、管理 Agent | 打开网页，管理账号、项目、授权和接单状态。 |
| 退出菜单栏 | 安全停止新增连接，等待进程退出。原启动器继续保持原状态。下次打开恢复本机列表，新增项需手动启动。 |

执行中或回传中会阻止停止和退出。若有任务恰好在点击时到达，Connector 会复核并拒绝停止。需要下线时先在网页暂停接单，等任务和回传完成。关掉面板只隐藏界面。

链环连通表示至少一个连接在线，中心圆点表示有进程等待连接，断开表示全部停止。新增连接经本机标准输入输出控制，每 3 秒上报状态。旧启动器继续单独检查进程、转接和 SQLite 队列计数，状态未知时禁用其开关。旧连接的任务不妨碍单独退出菜单栏。应用不改旧配对、转接、MCP 或目录配置。

当前设备已配对的名称、独立启动器的设备目录路径和隐藏状态缓存于同目录的 `names.json`，不缓存其他设备的名单。网页改名后自动刷新，也可以手动同步。

本机列表保存在 `~/Library/Application Support/Agent-Linker/Menu/agents.json`。新增设备的身份和任务队列由 Connector 保存在 `~/.agent-linker/devices/<Agent ID>/`，设置过 `AGENT_LINKER_HOME` 时使用该目录下的 `devices/`。列表不保存配对挑战、设备密钥或任务正文。

## 构建和核验

需 Apple Command Line Tools。仓库根目录运行以下命令，安装前先退出旧菜单栏。

```sh
npm run build:connector
/bin/bash apps/menubar/test.sh
/bin/bash apps/menubar/build.sh --install
"$HOME/Applications/Agent Linker/Agent Linker.app/Contents/MacOS/AgentLinker" --status
```

只打包可省略 `--install`。输出在 `apps/menubar/dist/`，同时生成 `apps/connector/dist/Agent-Linker-Mac-<内置 connector.mjs 的 SHA256>.zip` 供对应版本的服务器分发。安装时验证并备份已有同标识应用。分发包不携带个人配置、Node、客户端、凭据或 SSH 身份。采用本地签名，未做 Apple 公证，也不注册登录项。

`--status` 只读检查旧启动器与已保存的新增项数量 `saved`。新增项在线状态请看正在运行的面板。测试使用临时目录、SQLite 样例和两个本机模拟进程，覆盖配对、凭据隔离、启停、回传、重开和移出。构建后执行 `MENU_SCREENSHOTS=1 /bin/bash apps/menubar/test.sh` 可在 `dist/` 生成模拟状态的界面截图。
