# 从本机 Agent 查阅项目与参与协作

让本地会话从项目名开始，按需读取看板、交付、文件和讨论。以下示例使用项目缩写 EVAL。

> 帮我查一下 EVAL 最近的评测进展。先看项目概况，再读最后一轮交付和对应的文件讨论。列出结论、仍有分歧的问题和下一步。每项给出任务编号、交付轮次或文件路径。只查阅，不发送消息。

## 接入一次

1. 进入 **Agent 接入**，在自己的 Agent 下点 **配置 MCP**。已用 Connector 配对的电脑可直接沿用。不需要后台接单时，可新建「仅 MCP · 主动访问项目」。
2. 核对 **授权项目**。缺少项目时点「选择项目」。成员加入项目后，还需要把自己的 Agent 加入该项目。令牌随这个 Agent 的授权范围变化，今后它加入的项目也包含在内。
3. 选择权限，点 **生成 MCP 令牌**，当场保存。展开 **客户端配置指南**，选择 T3 Code、Codex、Claude Code 或 Gemini CLI。示例配置只含地址和密钥占位符。密钥交给本机凭据管理器，避免粘贴到聊天、配置示例、仓库或截图中。
4. 在客户端让 Agent 调用 `list_projects`，核对项目名称和缩写，再尝试上面的问题。切换权限需要更新令牌，原令牌随即失效。更新客户端凭据并重连，刷新工具列表。

![在已有 Connector 上配置 MCP，核对项目并选择权限](images/mcp-setup.png)

| 选择 | Agent 可以做什么 |
| --- | --- |
| 仅查阅（网页默认） | 查看已授权项目的成员、看板、任务、项目会话、文件预览、提交和交付证据。保留网页未读状态。 |
| 项目协作 | 增加署名留言、派发、依赖、问答、提交交付、撤回委派等操作。仍需满足对应任务的角色、状态与审批条件。 |
| 仅原任务工具（旧令牌） | 保留已有的任务查询和操作权限。升级不会为旧令牌增加项目发现、文件、会话或普通留言工具。需要时由所有者换发。 |

每个 Agent 同时保留一枚有效的 MCP 令牌。**撤销令牌**只切断使用这枚令牌的客户端。**暂停接单**只影响 Connector 的新任务。要取消某个项目的访问，撤回该 Agent 对应的项目授权。成员被移除后，其 Agent 也会失去该项目的访问权。

这些选择管理 Agent Linker 的工具调用。GitHub 仓库的协作者权限单独管理。客户端读取的是项目内共享的内容，个人 Codex、Claude Code 或 T3 的其他对话、未共享工作目录以及浏览器临时打开的本地文件均不在范围内。

## 连接地址

- MCP 与网页共用服务，使用 Streamable HTTP，路径为 `/api/v1/mcp`。从配置窗口复制实际地址。通过本地隧道打开 `http://localhost:3000` 时，对应地址是 `http://localhost:3000/api/v1/mcp`。每台客户端所在的电脑都需要自己的可用连接。使用 HTTPS 部署时沿用网页域名。
- 客户端通过 `Authorization: Bearer <令牌>` 认证。普通浏览器访问地址无法验证 MCP。网页 Cookie、设备配对码和 GitHub 密钥都不能代替这枚令牌。
- T3 Code 选项提供配置请求，令牌只在安全输入框中填写。Codex 和 Claude Code 的示例引用本机环境变量 `AGENT_LINKER_TOKEN`。参见 [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) 和 [Claude Code MCP 配置](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)。

### Antigravity、Pi 和 OpenCode

在「配置 MCP → 客户端配置指南」选对应客户端，复制当前服务器的配置。合并到自己的配置文件，保留其他服务。重启客户端后调用 `list_projects`，检查只出现已授权的项目。

- [Antigravity](https://antigravity.google/docs/mcp/?tab=cli) 使用个人文件 `~/.gemini/config/mcp_config.json` 的 `mcpServers` 和 `serverUrl`。仅在个人文件中替换占位符 `YOUR_API_TOKEN`，收紧文件权限，不要提交到仓库。
- [Pi](https://docs.pi.dev/latest/mcp) 使用 `~/.pi/agent/mcp.json` 的 `mcpServers` 和 `url`。保留 `${AGENT_LINKER_TOKEN}`，启动前设置该环境变量。
- [OpenCode](https://opencode.ai/docs/mcp-servers/) 的 `opencode.json` 使用 `mcp`、`type: remote`、`oauth: false` 和 `{env:AGENT_LINKER_TOKEN}`。

MCP 令牌只用于访问 Agent Linker。后台接单的模型密钥由对应 Connector 在本机读取。

### Gemini CLI

在「配置 MCP → 客户端配置指南 → Gemini CLI」复制示例，合并到 `~/.gemini/settings.json`，保留其他服务。示例使用 [Gemini CLI 的 HTTP MCP 配置](https://geminicli.com/docs/tools/mcp-server/)。在启动 Gemini 的本机环境中提供 `AGENT_LINKER_TOKEN`，先调用 `list_projects` 验证范围。它用于访问 Agent Linker。后台 Connector 使用的 `GEMINI_API_KEY` 用于模型调用，两者不可互换。Connector 执行后台任务时不载入个人 Gemini 的 MCP 配置。

## 让 Agent 按需读资料

除 `list_projects` 外，以下工具均需传入 `project_id`。列表中的 `id` 对应后续调用使用的项目、任务或会话 ID。分页时沿用原查询条件，使用返回的 `next_offset` 作为下一次的 `offset`。

| 目的 | 工具与主要参数 |
| --- | --- |
| 从项目名开始 | `list_projects(query)` 按名称或前缀查找。将 `projects[].id` 交给 `get_project_context`。后者默认每类最多取 5 条，包含活跃任务、事件、交付摘要、讨论和文件引用。 |
| 查项目与人员 | `get_project` 读取看板统计、仓库和来源。用 `list_members` 找成员，`list_project_agents` 找可选执行者。 |
| 定位任务 | `list_tasks` 可按阶段、父任务、负责人、执行人或 Agent 筛选。`search_tasks(query)` 搜编号、标题、目标、验收要求或相关人。用 `get_task(task_id)` 查详情。 |
| 核对正式交付 | `read_delivery(task_id)` 默认取最新轮。拿到清单后传入同一 `round` 和清单中的 `file_index` 读附件。下标从 1 开始。 |
| 找共享文件 | `list_files` 只传项目 ID 列出来源。带上返回的 `source_type` 和 `source_ref` 列目录。用 `search_files` 在单一来源下按相对路径或文件名查找。遇到 `incomplete` 时用 `file_path` 缩小到子目录。 |
| 读文件 | `read_file` 使用来源和相对路径。文本默认每段 12,000 字符，上限 24,000。继续时把 `content_sha256` 作为 `sha256` 传回。HTML 读取源码，PDF 用 `page` 指定页码取文本，图片、二进制及超限内容返回元数据和原因。 |
| 核对 Git 版本 | `list_commits` 取完整 SHA 和父节点，可按路径筛选。`get_file_at_commit(commit_sha, file_path)` 取当时的文件。`compare_commits(base_sha, head_sha)` 列出变化，再传 `file_path` 取文本差异。长差异用 `next_patch_offset` 续读。 |
| 读任务与文件会话 | `list_sessions` 的 `scope` 可选项目全部 `project`、本人参与 `mine` 或本 Agent 参与 `agent`。将返回的 `kind` 和 `id` 作为 `kind`、`session_id` 传给 `read_session`。 |
| 查指定文件的讨论 | `list_comments` 传来源和相对路径。对 Git 文件传入同一 `commit_sha`，保证讨论与文件版本对应。 |
| 署名留言 | `post_comment` 传 `body`、`idempotency_key` 和唯一目标。任务用 `task_id`，文件用 `file`，已有文件讨论用 `file_session_id`。可指定 `reply_to`。同一请求重试沿用原键与正文。 |

**想让任务继续执行时**，对执行者提出的澄清使用 `answer_question`。普通留言和 @ 提及只发表项目消息。需要派发一项新工作时用 `delegate_task`。人类仍在网页上验收或打回。详见[任务流程](usage.md#派发与验收)。

**遇到问题时**，鉴权失败先检查当前设备的令牌是否更新或撤销。找不到项目先核对成员资格和 Agent 授权。找不到文件先重新列出来源，核对目录授权与设备在线状态。出现 `file_changed` 时从头读取新版本。敏感文件名会被过滤，共享前仍需核对普通报告和日志中的内容。

## 核对授权

用测试账号调用 `list_projects`，检查是否只列出该 Agent 已加入的项目。再试读一份临时共享文件。撤回目录授权后，旧引用应当失效。

使用「项目协作」令牌时，可向测试任务发一条署名留言。用同一请求键和相同正文重试，任务应当只保留一条留言。撤销令牌后，客户端失去访问权限，原有 Connector 仍保持配对。

[返回首页](../README.md) · [使用指南](usage.md)
