# Call Your Claude

浏览器划词，一键直达 Claude Code。

在任意网页上选中内容，弹出面板描述问题，敲一下回车，Claude Code 的终端里就收到了完整的上下文 prompt — 不用离开浏览器，不用手动 copy/paste。

也提供了命令行工具 `call-claude`，可以把终端里的任务/文件内容以同样的方式提交到服务端队列。

## 为什么用它

**零切换。** 看网页时遇到问题，选中、描述、发送，Claude Code 立刻拿到页面链接、选中内容和你的问题描述。不需要切窗口、建文件、手拼 prompt。

**精确定位。** 除了划词，还可以按 `Cmd+/`（Windows `Ctrl+/`）进入元素选择模式，鼠标悬停高亮，点击即选中 DOM 元素，CSS 选择器和内容自动填入面板。Claude 知道你在说页面上的哪个按钮、哪个表格。

**直接注入终端。** 服务端通过 tmux 或 Orca 终端把 prompt 贴进 Claude Code 的交互会话并自动回车，跟你手动打字一样。真正的 "call your claude"。

**跨机器。** 浏览器插件和 WebSocket 服务端分离部署 — 你可以在开发机上跑 Claude Code，在笔记本浏览器上发反馈。

**轻到几乎没有存在感。** 一个 WebSocket relay，一个 Chrome 插件。不启动数据库，不依赖第三方服务。

## 工作流

```
浏览器划词/选元素 → 弹出面板填写描述 → Enter 发送
    ↓
WebSocket ──→ 服务端入队「待完成」
    ↓
服务端盯住 Claude Code 的终端画面（tmux 或 Orca），等它空闲、上一轮对话真正结束
    ↓
tmux paste-buffer / Orca terminal.send → Claude Code 开始处理（处理中）
    ↓
回复结束、回到输入框空闲 → 已完成 → 自动发送队列里的下一条
```

Claude 在等待权限选择、上下文压缩等状态时不算完成，队列会停在「处理中」等它回到空闲，不会插话打断。发送与完成情况都在服务端的看板里实时可见。

## 快速开始

### 1. 启动服务端

在跑着 Claude Code（tmux 会话内）的机器上，前台启动：

```bash
cd server
npm install
node index.js --host 0.0.0.0 --port 12346 --session claude

# 或对接 Orca 终端：--orca-terminal <handle>（handle 来自 orca-ide agent launch / terminal create）
node index.js --host 0.0.0.0 --port 12346 --orca-terminal term_xxx --log-dir /tmp/chrome/
```

启动后终端里直接显示三列看板：

- **待完成**：「待完成」队列，浏览器发来的要求先排在这里
- **处理中**：当前发给 Claude 的任务（同一时间只有一条）
- **已完成**：Claude 回复结束的任务

每个任务只显示问题描述，最多两行，超长时保留开头结尾、中间用省略号。`Ctrl+C` 退出。

浏览器打开 `http://127.0.0.1:12346/`（把 `127.0.0.1` 换成服务端机器 IP 可远程访问）也能看到同一份看板：任务三列、Claude 当前状态和最近事件，每秒自动刷新。状态页与 WebSocket 共用同一个 `--port`，插件和 CLI 仍连接 `ws://127.0.0.1:12346`；页面数据来自只读接口 `GET /api/state`，只返回任务 id、描述和时间，不返回完整 prompt。

参数说明：

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--host` | `0.0.0.0` | 监听地址 |
| `--port` | `12346` | 监听端口 |
| `--session` | `claude` | 目标 tmux session 名，可写 `会话:窗口`（未指定 `--orca-terminal` 时生效） |
| `--orca-terminal` | 无 | 目标 Orca 终端 handle；指定后通过 Orca runtime unix 套接字读屏与发送输入，不再使用 tmux |
| `--orca-runtime-file` | 自动探测 | Orca 的 `orca-runtime.json` 路径；默认读 `$ORCA_USER_DATA_PATH/orca-runtime.json`，回退 `~/.config/orca/orca-runtime.json` |
| `--log-dir` | 无 | 日志文件目录，不指定则不落盘 |
| `--poll` | `800` | 轮询 Claude 画面状态的间隔（毫秒） |
| `--no-dashboard` | 关 | 不显示看板（非 TTY 环境自动关闭，退回按行输出日志） |

### 2. 加载 Chrome 插件

1. 打开 `chrome://extensions/`
2. 开启"开发者模式"
3. 点击"加载已解压的扩展程序"
4. 选择 `chrome-extension/` 目录

### 3. 配置插件连接

插件默认连接 `ws://127.0.0.1:12346`。如果服务端在其他机器上：

- 点击插件图标 → 修改服务端地址为服务端机器 IP → 点"测试连接"
- 或者右键插件图标 → 选项 → 配置地址

连接成功时插件图标显示绿点，否则灰点或橙色闪烁。

## 使用方式

**右键划词发送**
选中网页文本 → 右键 → "Call Your Claude" → 填写问题描述 → Enter 发送

**元素选择模式**
按 `Cmd+/`（Windows `Ctrl+/`）→ 鼠标悬停选择页面元素 → 点击确认 → 填写问题描述 → Enter 发送

面板打开后按 `Esc` 关闭。

### 命令行方式（CLI）

`cli/call-claude.js` 与浏览器扩展走同一条 WebSocket 通道，提交后同样进入服务端「待完成」队列。选择其一加入 `PATH`：

```bash
# 软链到 PATH（推荐）
ln -s "$(pwd)/cli/call-claude.js" /usr/local/bin/call-claude

# 或者直接用 node 运行
node cli/call-claude.js "帮我看看这个报错"
```

使用示例：

```bash
# 直接提交问题描述
call-claude "帮我检查登录接口的错误处理"

# 管道输入会作为「选中内容」
cat error.log | call-claude "分析一下这个报错"

# 不带问题描述时，管道输入作为「问题描述」
echo "统计这个目录有多少文件" | call-claude

# 读文件作为选中内容
call-claude --file src/app.js "帮我审查这段代码"

# 模拟浏览器面板的页面上下文
call-claude --page-link https://example.com --page-title "示例页" \
  --selection "页面选中的文本" "这段文字是不是有问题"

# 连接远程服务端
call-claude --server ws://192.168.1.10:12346 "远程任务"

# JSON 输出（适合脚本集成）
call-claude --json "帮我跑一下测试"
```

选项：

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

配套的 AI Skill 定义在根目录 `SKILL.md`（`name: call-claude`），可软链给 Claude Code 等 Agent 使用：

```bash
mkdir -p ~/.claude/skills
ln -s "$(pwd)" ~/.claude/skills/call-claude
```

## 发送的 Prompt 结构

```
[Call Your Claude] 请帮我看看这个网页上的问题：

页面链接: https://example.com/page
页面标题: Example Page
选中元素: div.content > article:nth-child(2)

选中内容:
```
这里是选中的文本内容...
```

问题描述:
这段文字看起来有个排版问题，帮我看看...
```

## 项目结构

```
├── SKILL.md                # AI 助手 Skill 定义（call-claude）
├── chrome-extension/       # Chrome 插件
│   ├── manifest.json
│   ├── background.js       # Service Worker — WebSocket 客户端、重连、消息路由
│   ├── content.js          # 页面注入脚本 — 面板 UI、元素选择器、划词捕获
│   ├── feedback.css        # 面板样式
│   ├── popup.{html,js}     # 插件弹窗 — 快速查看状态、修改地址
│   └── options.{html,js}   # 配置页
├── cli/
│   └── call-claude.js      # 命令行客户端 — 与插件同协议提交任务到服务端队列
└── server/                 # WebSocket 服务端
    ├── index.js            # 接收反馈 → 拼装 prompt → 通过 tmux / Orca 终端注入 Claude Code
    └── orca_terminal.js    # Orca 终端后端（runtime unix 套接字：terminal.read / terminal.send）
```
