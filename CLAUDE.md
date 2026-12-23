# CLAUDE.md

## 项目简介

Call Your Claude — 浏览器划词，一键直达 Claude Code。

用户选中网页内容（划词 / `Cmd+/` 元素选择模式）→ 面板填写问题描述 → Enter 发送；也可以用命令行工具 `cli/call-claude.js` 直接把任务交给服务端 → 服务端把要求放进取队列，等 Claude Code 空闲时经 tmux `paste-buffer` 或 Orca 终端 `terminal.send` 注入终端并自动回车。

服务端是**前台看板进程**：直接 `node index.js` 启动后终端里显示三列看板（待完成 / 处理中 / 已完成），同时盯着 Claude Code 的终端画面（tmux pane 或 Orca 终端）——只有对话真正结束（回到输入框空闲，而非等待选择、上下文压缩等状态）才自动发送下一条；Claude 开始处理时任务进入「处理中」，回复结束回到空闲后进入「已完成」。

## 项目结构与关键文件

```
├── SKILL.md                # AI 助手 Skill 定义（call-claude），面向使用 CLI 提交任务的 Agent
├── chrome-extension/       # Chrome 插件（MV3，直接以"加载已解压的扩展程序"方式加载，无构建步骤）
│   ├── manifest.json       # 插件配置与版本号（唯一入口，改动后到 chrome://extensions 点刷新即可）
│   ├── background.js       # Service Worker — WebSocket 客户端、重连、消息路由
│   ├── content.js          # 注入脚本 — 面板 UI、元素选择器、划词捕获（含 iframe 处理）
│   ├── feedback.css        # 面板样式
│   ├── popup.{html,js}     # 插件弹窗 — 连接状态、修改服务端地址
│   └── options.{html,js}   # 配置页
├── cli/
│   └── call-claude.js      # 命令行客户端（可执行，无依赖）— 同 WebSocket 协议提交任务，prompt 结构与插件一致
└── server/                 # WebSocket 服务端（express + ws）
    ├── index.js            # 队列调度 + 抓终端画面检测 Claude 状态 + HTTP 状态页 /api/state + WebSocket 接收任务（共用端口）
    ├── orca_terminal.js    # Orca 终端后端：通过 Orca runtime unix 套接字读屏 / 发送输入
    ├── status.html         # HTTP 状态页（只读三列看板，轮询 /api/state）
    └── dashboard.js        # 前台看板渲染（三列、描述两行、中间省略、CJK 宽度处理）
```

## 常用命令

```bash
# 前台启动服务端：终端里直接显示三列看板（待完成 / 处理中 / 已完成），Ctrl+C 退出
cd server && node index.js --port 12346 --session claude

# 非 TTY 环境（管道、CI）自动退回按行输出日志，也可显式 --no-dashboard

# 浏览器查看任务状态页（与 WebSocket 共用 --port，默认 http://127.0.0.1:12346/）
curl -s http://127.0.0.1:12346/api/state

# 插件修改后无需构建，chrome://extensions → 重新加载扩展即可

# CLI 提交任务（默认连 ws://127.0.0.1:12346，可用 --server / CALL_CLAUDE_SERVER 覆盖）
node cli/call-claude.js "帮我检查登录接口"
cat error.log | node cli/call-claude.js "分析这个报错"
node cli/call-claude.js --file src/app.js --json "审查这段代码"
```

服务端参数：`--host`（默认 `0.0.0.0`）、`--port`（默认 `12346`）、`--session`（默认 `claude`，可写 `会话:窗口`）、`--orca-terminal`（Orca 终端 handle；传入后读写走 Orca runtime 而非 tmux）、`--orca-runtime-file`（可选，Orca 的 `orca-runtime.json` 路径，默认 `$ORCA_USER_DATA_PATH/orca-runtime.json` 或 `~/.config/orca/orca-runtime.json`）、`--log-dir`（可选，日志文件目录）、`--poll`（轮询 Claude 画面的间隔，默认 800ms）、`--no-dashboard`（不启用看板）。

HTTP 状态页与 WebSocket 复用同一端口：`GET /` 返回只读看板页面（`server/status.html`），`GET /api/state` 返回 JSON；接口只暴露任务 id、描述和时间，不返回完整 prompt，也不改变队列状态。插件和 CLI 的 ws 连接地址不变。

## 任务调度规则

- 插件发来的 `feedback` 消息直接入队「待完成」，WebSocket 立刻回 `ok`（表示已受理，不代表已发给 Claude）
- 服务端每 `--poll` 毫秒抓一次目标终端（tmux pane 或 Orca 终端渲染屏幕）的可见画面，按底部 UI 识别 Claude 状态：
  - 空闲（输入框 `❯` 可见且上方状态区没有 spinner 计时行）→ 才允许发送队列里的下一条
  - 处理中（状态区出现 spinner 计时行，如 `✻ Garnishing… (1m 20s · ↓ 10.2k tokens)`；旧版为 `esc to interrupt`）、等待选择（底部出现弹窗按键提示：`Esc to cancel` / `Tab to amend` / `Enter to confirm` / `Tab/Arrow keys to navigate`）、上下文压缩（spinner 行含 `Compacting`）、未知状态 → 都视为未完成，不发送下一条
  - 状态区只取输入框上边框上方毗邻几行，弹窗提示只看屏幕最底部非空行，避免对话内容里提到这些文字被误判；底部空白行需先裁掉
- 同一时间只有一个「处理中」任务；发送后要求先观察到 Claude 实际开始处理（或屏幕上出现 prompt 开头），回到空闲才判定完成
- 处理中检测到「空闲」时，还要求终端画面稳定 `IDLE_STABLE_MS`（默认 `max(4000, poll×4)`）没有变化才算真正完成：Claude 在工具调用切换、等待后台 agent 等阶段偶尔会有几帧看不到 spinner，只要画面仍在变化（计时、工具输出、子 agent 进度）就视为仍在处理中，不判定完成也不改变状态；避免任务没跑完就被标成「已完成」
- 发送失败或发出后一直检测不到接收，任务退回「待完成」并进入冷却，不会丢任务
- 终端不可用（tmux 目标不存在 / Orca 终端已退出或连接失败）时状态显示「终端不可用」，任务留在「待完成」等待恢复

## 版本号维护规则（每次迭代必须遵守）

版本号格式 `X.Y.Z`（major.minor.patch），**两处来源必须同步更新**：

| 文件 | 说明 |
| --- | --- |
| `chrome-extension/manifest.json` | 浏览器插件版本（Chrome 商店版本号，**只增不减**，务必同步） |
| `server/package.json` | WebSocket 服务端 |

> 本项目只有上述 2 处版本号（`cli/call-claude.js --version` 直接读取 `chrome-extension/manifest.json`，CLI 没有单独的 package.json），不要凭空补第 3、4 处（勿参照其他项目的 dist/manifest.json 之类说明）。

### 什么时候升哪一位

- **每次修改**（代码、文档、配置的任何改动）：`patch`（第三位）+1
  - 同一次会话内多次修改：每改一次 +1（1.0.0 → 1.0.1 → 1.0.2 → …）
- **每次 commit 前**：`minor`（第二位）+1，且 `patch` 归零（1.0.3 → 1.1.0）
- **major**（第一位）：**只有用户人工明确要求时**才 +1，不要自行推断
- 用户明确说「只改版本号 / bump 版本」时，按用户指定，不走上述自动规则

### 操作流程

1. 任何改动落地后，立刻同步更新上述 2 处版本号
2. commit 前再次核对 2 处版本号一致，且已按规则升到 `Y+1.0`
3. 若改动涉及插件（大概率涉及），`chrome-extension/manifest.json` 必须同步——漏掉会导致 Chrome 商店上传失败或扩展不更新

### 示例

- 修复一个 bug（改动一次）：1.0.0 → 1.0.1（2 处同步）
- 同一批工作又改了两次：1.0.1 → 1.0.2 → 1.0.3
- commit 前：1.0.3 → 1.1.0
- 用户说「升级大版本」：1.1.0 → 2.0.0

## 开发注意点（踩过的坑）

- **iframe**：content.js 通过 `all_frames: true` 注入，iframe 内的划词 / 元素选择也要能工作，改动时不要破坏。
- **IME 合成**：中文输入法合成期间按 Enter 不应提交面板（已修过），保持对 `isComposing` 的判断。
- **选中内容非必填**：面板允许只有问题描述没有选中内容。
- **连接状态**：background.js 有重连逻辑，图标绿点 = 已连接、灰点 / 橙闪 = 未连接，改动 WebSocket 逻辑时保持此交互。
- **日志目录**：`--log-dir` 的目录名注意与其他插件/服务区分（已为此改过一次），勿复用通用名。
- **CLI 与插件同协议**：`cli/call-claude.js` 发的是同一种 `feedback` 消息，prompt 里保留 `问题描述:` 段落供看板提取，改动插件 prompt 结构或 WebSocket 协议时要同步 CLI；`feedback_result` 里的 `taskId` 供 CLI 展示（插件可忽略）。
- **SKILL.md 同步**：修改 CLI 参数、标准输入规则、默认服务端地址或默认端口时，同步根目录 `SKILL.md` 的用法与选项表；SKILL.md 不单独写版本号，沿用上述 2 处版本号。
