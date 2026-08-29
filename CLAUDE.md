# CLAUDE.md

## 项目简介

Call Your Claude — 浏览器划词，一键直达 Claude Code。

用户选中网页内容（划词 / `Cmd+/` 元素选择模式）→ 面板填写问题描述 → Enter 发送 → WebSocket 服务端拼装 prompt → 通过 tmux `paste-buffer` 注入 Claude Code 终端并自动回车。

## 项目结构与关键文件

```
├── chrome-extension/       # Chrome 插件（MV3，直接以"加载已解压的扩展程序"方式加载，无构建步骤）
│   ├── manifest.json       # 插件配置与版本号（唯一入口，改动后到 chrome://extensions 点刷新即可）
│   ├── background.js       # Service Worker — WebSocket 客户端、重连、消息路由
│   ├── content.js          # 注入脚本 — 面板 UI、元素选择器、划词捕获（含 iframe 处理）
│   ├── feedback.css        # 面板样式
│   ├── popup.{html,js}     # 插件弹窗 — 连接状态、修改服务端地址
│   └── options.{html,js}   # 配置页
└── server/                 # WebSocket 服务端（express + ws）
    ├── index.js            # 接收反馈 → 拼装 prompt → tmux paste-buffer 注入 Claude Code
    └── supervisord.conf    # 生产部署配置（supervisor，默认端口 12346，日志 /tmp/chrome/）
```

## 常用命令

```bash
# 本地调试服务端（默认监听 0.0.0.0:12346，目标 tmux session 默认 claude）
cd server && node index.js --port 12346

# 生产部署：由 supervisord 托管（见 server/supervisord.conf），勿手动改生产配置

# 插件修改后无需构建，chrome://extensions → 重新加载扩展即可
```

服务端参数：`--host`（默认 `0.0.0.0`）、`--port`（默认 `12346`）、`--session`（默认 `claude`）、`--log-dir`（可选，不指定只输出到终端）。

## 版本号维护规则（每次迭代必须遵守）

版本号格式 `X.Y.Z`（major.minor.patch），**两处来源必须同步更新**：

| 文件 | 说明 |
| --- | --- |
| `chrome-extension/manifest.json` | 浏览器插件版本（Chrome 商店版本号，**只增不减**，务必同步） |
| `server/package.json` | WebSocket 服务端 |

> 本项目没有 cli 目录、没有构建产物，插件直接加载源目录 —— 只存在上述 2 处版本号，不要凭空补第 3、4 处（勿参照其他项目的 dist/manifest.json 之类说明）。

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
