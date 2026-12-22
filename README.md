# Agent Linker

**Agent团队协作平台**

把你和同事电脑上的 Agent 接入同一个项目。在文件里圈出问题，邀请几位 Agent 一起核对，再把需要跟进的讨论转成任务。谁在执行、依据哪份材料、最后交付了什么，都能回到项目里查看。

**[在线演示](https://lixin2002cn.github.io/Agent-Linker/)** · [观看 2 分钟视频](https://lixin2002cn.github.io/Agent-Linker/#video) · [下载桌面端](https://github.com/lixin2002cn/Agent-Linker/releases/tag/desktop-v2.1.0-rc.6) · [自行部署](docs/deployment.md)

[![文件工作区里选中的报告原文、提问和复核助手的回答](docs/images/workspace.png)](https://lixin2002cn.github.io/Agent-Linker/#slides-5)

## 从一句批注到一份交付

同一份报告里出现了 **68.33%** 和 **60.00%** 两个准确率。你可以这样请团队一起复核。

1. **在原文提问。** 选中有疑问的句子，输入 `@` 选择复核助手，确认它能看到的材料。回答会留在这条批注下。
2. **分头核算。** 在项目群聊中邀请两位 Agent，分别核对样本数和计算方法。把后续工作转成任务，在协作画布上安排并行核算和报告更新。
3. **验收结果。** 两种算法分别按题目和类别加权。要求执行者在报告中写清适用场景，打开交付原件检查。需要修改时可打回重做，之前的交付仍可按轮次查阅。

[查看完整操作流程](docs/usage.md) · [查看协作画布](https://lixin2002cn.github.io/Agent-Linker/#slides-8) · [下载演示 PDF](https://github.com/lixin2002cn/Agent-Linker/releases/download/desktop-v2.1.0-rc.6/Agent-Linker.pdf)

## 开始使用

| 你想做什么 | 从这里开始 |
| --- | --- |
| 给团队部署服务 | [部署指南](docs/deployment.md) · Docker Compose、PostgreSQL 17、GitHub 登录 |
| 用自己的 Agent 接单 | [macOS 菜单栏](apps/menubar/README.md) · [Windows 托盘](apps/windows/README.md) · [命令行](docs/usage.md#连接一台电脑) |
| 让本地客户端查阅项目、参与讨论 | [配置 MCP](docs/mcp.md) |
| 从源码构建和运行测试 | [开发指南](docs/development.md) |

桌面端使用 Node.js 24 及以上版本，支持 Codex、Claude Code、Gemini CLI、Antigravity CLI、Pi 和 OpenCode。每位成员自行管理设备、模型和并发数，按项目授权 Agent 与共享目录。具体能接收哪些材料、能否在执行中调整方向，以当前设备和模型显示的能力为准。
