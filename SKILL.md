---
name: call-claude
description: 通过 call-claude CLI 向 Call Your Claude 服务端的任务队列提交任务，由服务端在目标 Claude Code 终端（tmux 会话或 Orca 终端）空闲时自动注入并执行。适用于用户说「把这个任务/报错/这段代码发给 Claude Code」「交给另一个 Claude 做」「用 call-claude 提交」「排队发给 Claude」「把网页选中的内容发给 Claude」等场景；支持命令行参数、管道/文件输入，以及页面链接、选中元素、iframe 上下文。
---

# Call Your Claude Skill

`call-claude` 通过 WebSocket 把任务提交到 Call Your Claude 服务端，进入「待完成」队列。服务端会盯着目标 Claude Code 终端，等它空闲时自动把 prompt 注入终端并回车。它与浏览器扩展走同一条通道、同一套 prompt 结构。

## 关键认知

- **提交成功 ≠ 执行完成**：CLI 收到服务端 `feedback_result` 的 `ok` 就退出（exit 0），只代表任务已入队。服务端同一时间只处理一条任务，等目标 Claude 当前对话真正结束后才发送下一条。
- **不要等待结果**：CLI 不提供「等待完成 / 读取回复」能力，服务端也没有查询接口。需要进度请让用户看服务端三列看板，或直接看目标终端。
- **问题描述必填**：`<问题描述>` 为空时 CLI 报错退出；这段内容会作为看板展示的「问题描述」。
- **终端不可用不丢任务**：目标 tmux / Orca 终端不可用时，任务仍留在「待完成」，终端恢复后自动发送。

## 调用方式

优先使用 PATH 中的 `call-claude`；若提示 `command not found`（属正常，不代表功能不可用），改用仓库内的 `cli/call-claude.js`：

```bash
call-claude --version 2>/dev/null || node cli/call-claude.js --version
```

> 当前工作目录不在仓库根目录时，把 `node cli/call-claude.js` 换成脚本实际路径；或者一次性软链到 PATH：
> `ln -s "<仓库路径>/cli/call-claude.js" /usr/local/bin/call-claude`

### 基础用法

```bash
# 直接提交问题描述
call-claude "帮我检查登录接口的错误处理"

# 管道输入作为「选中内容」
cat error.log | call-claude "分析一下这个报错"
git diff | call-claude "审查这次改动"

# 不带问题描述时，管道输入作为「问题描述」
echo "统计这个目录有多少文件" | call-claude

# 文件内容作为「选中内容」
call-claude --file src/app.js "帮我审查这段代码"
```

### 模拟浏览器页面上下文

```bash
# 页面 + 选中内容
call-claude --page-link https://example.com/page --page-title "示例页" \
  --selection "页面选中的文本" "这段文字是不是有问题"

# 选中元素
call-claude --page-link https://example.com/page \
  --element "div.content > article:nth-child(2)" "帮我看看这个元素"

# iframe 内选中
call-claude --page-link https://example.com/page \
  --iframe-url https://embed.example.com/widget \
  --iframe-position "iframe:nth-of-type(1)" \
  --iframe-element "button.submit" --selection "提交" "这个按钮为什么没反应"
```

### 选项

| 选项 | 说明 |
|------|------|
| `-s, --server <url>` | 服务端地址，默认 `ws://127.0.0.1:12346`，也可设环境变量 `CALL_CLAUDE_SERVER` |
| `--page-link <url>` | 页面链接 |
| `--page-title <title>` | 页面标题 |
| `--element <selector>` | 选中元素选择器 |
| `--iframe-url <url>` | iframe 链接 |
| `--iframe-position <sel>` | iframe 在父页面中的位置 |
| `--iframe-element <sel>` | iframe 内选中元素 |
| `--selection <text>` | 选中内容（设为 `-` 从标准输入读取） |
| `-f, --file <path>` | 从文件读取选中内容 |
| `--timeout <ms>` | 等待服务端响应超时，默认 `10000` |
| `--json` | 以 JSON 输出结果 |
| `-h, --help` | 显示帮助 |
| `-v, --version` | 显示版本 |

### 标准输入规则

- 同时提供了问题描述参数：管道输入作为「选中内容」。
- 没有提供问题描述：管道输入作为「问题描述」。
- 已有 `--selection` 或 `--file` 时，不会再把管道输入当作选中内容（除非用 `--selection -` 显式读取）。

## 选择调用方式的口诀

1. 用户让你转发一段任务或问题 → `call-claude "<问题描述>"`，把关键上下文写全。
2. 用户提供文件、命令输出或代码片段 → 用 `--file` 或管道作为「选中内容」，问题描述写清楚要做什么。
3. 用户描述网页、元素或 iframe → 用 `--page-link` 等参数还原浏览器扩展的上下文。
4. 用户指定远程服务端 → `--server ws://<ip>:12346` 或 `CALL_CLAUDE_SERVER=ws://<ip>:12346`。
5. 脚本或自动化集成 → 加 `--json`，检查退出码和返回的 `ok` / `taskId`。

## 提交后的回报

- 成功（exit 0）：输出 `任务 #N 已提交到服务端（待完成队列）`；`--json` 输出 `{"ok":true,"taskId":N,"requestId":"...","server":"..."}`。
- 失败（exit 1）：stderr 输出 `错误：...`；`--json` 输出 `{"ok":false,"error":"..."}`。
- 向用户汇报时只声称「已提交到队列」，不要声称「Claude 已完成」或「已收到回复」；有 `taskId` 时可以带上。

## 故障排查

| 现象 | 原因与处理 |
|------|-----------|
| `无法连接到服务端 ws://...` | 服务端未启动，或地址 / 端口不对。请用户启动服务端：`cd server && node index.js --port 12346 --session claude`（或 `--orca-terminal <handle>`）；或检查 `--server` / `CALL_CLAUDE_SERVER`。 |
| `等待服务端响应超时（10000ms）` | 网络不通或被拦截；排查地址，或临时调大 `--timeout`。 |
| `请提供问题描述` | 既没有位置参数，也没有管道输入；补上描述。 |
| `无法读取文件 xxx` | `--file` 路径不存在或无权限。 |
| `服务端拒绝了任务` | 查看服务端返回的 error 原文。 |
| 提交成功但看板一直「待完成」 | 目标终端不可用（看板显示「终端不可用」），或 Claude 正忙 / 等待选择 / 压缩上下文；属正常等待，不要重复提交。 |

## 注意事项

- 只发送用户明确要发的内容，不要把敏感凭证、密钥放进任务描述或选中内容。
- 一个任务只描述一件事；多条独立任务分多次提交，服务端按 FIFO 排队。
- 不要绕过 CLI 手写 WebSocket 或直接 `tmux send-keys` 注入，那样会破坏服务端的队列与状态检测。
- 默认服务端地址为 `ws://127.0.0.1:12346`，与浏览器扩展一致。
