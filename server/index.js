"use strict";

const http = require("http");
const { WebSocketServer } = require("ws");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { render_dashboard, claude_state_label } = require("./dashboard");
const orcaTerminal = require("./orca_terminal");

function parse_arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 && process.argv[idx + 1] !== undefined ? process.argv[idx + 1] : fallback;
}

const PORT = parseInt(parse_arg("port", "12346"), 10);
const HOST = parse_arg("host", "0.0.0.0");
const LOG_DIR = parse_arg("log-dir", null);
const TMUX_TARGET = parse_arg("session", "claude");
const ORCA_TERMINAL = parse_arg("orca-terminal", null);
const ORCA_RUNTIME_FILE = parse_arg("orca-runtime-file", null);
const TARGET_LABEL = ORCA_TERMINAL ? `Orca 终端 ${ORCA_TERMINAL}` : `tmux ${TMUX_TARGET}`;
const POLL_MS = Math.max(300, parseInt(parse_arg("poll", "800"), 10) || 800);

// 任务发出后至少等这么久，期间的「空闲」不判定为完成（等 Claude 真正开始处理）
const SEND_GRACE_MS = 8000;
// 发送失败 / 注入未生效后，暂停自动发送的冷却时间
const RETRY_COOLDOWN_MS = 12000;
// 「空闲」（无 spinner 且输入框可见）要在屏幕上稳定这么久才算真处理完：
// 处理中偶尔有几帧看不到 spinner（工具调用切换、等待后台 agent 等），
// 只要屏幕内容还在变化（计时、工具输出、子 agent 进度），就仍算处理中
const IDLE_STABLE_MS = Math.max(4000, POLL_MS * 4);

// 前台 TTY 时显示看板；非 TTY（管道、CI）退回纯日志模式
const USE_DASHBOARD = Boolean(process.stdout.isTTY) && process.argv.indexOf("--no-dashboard") === -1;

// ── 日志 ──

const log_path = LOG_DIR ? path.resolve(LOG_DIR, `server-${date_stamp()}.log`) : null;

function date_stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function log(line) {
  const entry = `${new Date().toISOString()} ${line}`;
  if (!USE_DASHBOARD) console.log(entry);
  if (!log_path) return;
  try {
    fs.appendFileSync(log_path, entry + "\n", "utf-8");
  } catch {
    try {
      fs.mkdirSync(path.dirname(log_path), { recursive: true });
      fs.appendFileSync(log_path, entry + "\n", "utf-8");
    } catch {
      // 日志写不进去不影响主流程
    }
  }
}

// ── 任务队列与 Claude 状态 ──

const state = {
  pending: [], // 待完成，FIFO
  processing: null, // 处理中（同一时间只有一个，Claude 单对话）
  done: [], // 已完成，最新在前
  claude: "unknown", // idle | working | waiting_selection | compacting | unavailable | unknown
  next_task_id: 1,
  cooldown_until: 0,
  last_event: "",
  ticking: false,
  last_screen_sig: null, // 上一帧终端画面（用于判断画面是否还在变化）
  screen_changed_at: Date.now(),
};

function set_event(text) {
  state.last_event = text;
  log(`[event] ${text}`);
}

// 从插件拼好的 prompt 中取出用户填写的「问题描述」，看板上只展示这段
function extract_description(prompt) {
  const raw = String(prompt);
  const match = raw.match(/问题描述[:：][ \t]*\n?([\s\S]*)$/);
  const desc = (match ? match[1] : raw).trim();
  if (desc) return desc;
  const fallback = raw
    .replace(/\[Call Your Claude\][^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return fallback || raw.trim();
}

function enqueue_task(prompt) {
  const task = {
    id: state.next_task_id++,
    prompt,
    description: extract_description(prompt),
    created_at: Date.now(),
  };
  state.pending.push(task);
  return task;
}

function finish_task(processing) {
  state.processing = null;
  state.done.unshift({
    id: processing.id,
    description: processing.description,
    created_at: processing.created_at,
    sent_at: processing.sent_at,
    done_at: Date.now(),
  });
  if (state.done.length > 200) state.done.length = 200;
  set_event(`任务 #${processing.id} 已完成`);
}

function revert_task(processing, reason) {
  state.processing = null;
  state.pending.unshift({
    id: processing.id,
    prompt: processing.prompt,
    description: processing.description,
    created_at: processing.created_at,
  });
  state.cooldown_until = Date.now() + RETRY_COOLDOWN_MS;
  set_event(reason);
}

// ── 终端读写（Orca 终端 / tmux） ──

let last_orca_capture_error = "";

async function capture_orca_screen() {
  try {
    const screen = await orcaTerminal.captureScreen(ORCA_TERMINAL, ORCA_RUNTIME_FILE);
    last_orca_capture_error = "";
    return screen;
  } catch (err) {
    if (last_orca_capture_error !== err.message) {
      last_orca_capture_error = err.message;
      log(`[orca] 读取终端失败: ${err.message}`);
    }
    return null;
  }
}

function capture_pane() {
  if (ORCA_TERMINAL) return capture_orca_screen();
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn("tmux", ["capture-pane", "-p", "-J", "-t", TMUX_TARGET]);
    } catch {
      resolve(null);
      return;
    }
    child.stdout.on("data", (data) => (out += data));
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? out : null));
  });
}

function send_to_tmux(prompt) {
  if (ORCA_TERMINAL) return orcaTerminal.sendPrompt(ORCA_TERMINAL, prompt, ORCA_RUNTIME_FILE);
  return new Promise((resolve, reject) => {
    const load = spawn("tmux", ["load-buffer", "-"]);
    load.stdin.on("error", () => {});
    load.stdin.write(prompt);
    load.stdin.end();

    load.on("close", (code) => {
      if (code !== 0) return reject(new Error(`tmux load-buffer exited with code ${code}`));

      const paste = spawn("tmux", ["paste-buffer", "-t", TMUX_TARGET]);
      paste.on("close", (code) => {
        if (code !== 0) return reject(new Error(`tmux paste-buffer exited with code ${code}`));

        const enter = spawn("tmux", ["send-keys", "-t", TMUX_TARGET, "Enter"]);
        enter.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`tmux send-keys exited with code ${code}`));
        });
        enter.on("error", (err) => reject(new Error(`无法执行 tmux: ${err.message}`)));
      });
      paste.on("error", (err) => reject(new Error(`无法执行 tmux: ${err.message}`)));
    });

    load.on("error", (err) => reject(new Error(`无法执行 tmux: ${err.message}`)));
  });
}

// ── Claude 对话状态检测（抓终端底部 UI 区域） ──

// 选择/确认弹窗底部的按键提示（Trust 弹窗、权限确认、提问选项等）
const DIALOG_HINT_RE = /Esc to cancel|Tab to amend|Enter to (select|confirm)|Tab\/Arrow keys to navigate/i;
// spinner 行：✻ Garnishing… (1m 20s · ↓ 10.2k tokens)，有计时器说明 Claude 正在处理
const SPINNER_TIMER_RE = /^\s*\S{1,2}\s+.*…\s*\(\d/m;
// 旧版本忙碌提示
const WORKING_RE = /esc to interrupt/i;
// 输入框上下边框
const BORDER_RE = /^─{10,}$/;

function detect_state(screen) {
  if (screen == null) return "unavailable";
  const lines = screen.replace(/\r/g, "").split("\n");

  // 去掉底部空白行：弹窗画面下方会留大片空白，不裁剪会看不到提示行
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  const trimmed = lines.slice(0, end);

  // 选择类弹窗：弹窗专属的按键提示会出现在屏幕最底部
  // 只看最底部几行非空行，避免对话内容里提到这些文字时被误判
  const tail_nonempty = [];
  for (let i = trimmed.length - 1; i >= 0 && tail_nonempty.length < 8; i--) {
    if (trimmed[i].trim() !== "") tail_nonempty.unshift(trimmed[i]);
  }
  if (tail_nonempty.slice(-3).some((line) => DIALOG_HINT_RE.test(line))) return "waiting_selection";

  // 输入框：上下两条长横线夹着 ❯ 输入行
  let bottom_border = -1;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    if (BORDER_RE.test(trimmed[i].trim())) {
      bottom_border = i;
      break;
    }
  }
  let top_border = -1;
  if (bottom_border !== -1) {
    for (let i = bottom_border - 1; i >= 0; i--) {
      if (BORDER_RE.test(trimmed[i].trim())) {
        top_border = i;
        break;
      }
    }
  }
  const has_input_box =
    top_border !== -1 &&
    trimmed.slice(top_border + 1, bottom_border).some((line) => /^\s*❯/.test(line));

  // 状态区：输入框上边框上方的毗邻几行（spinner / Tip），对话区文本不参与判断
  const status_block = top_border !== -1 ? trimmed.slice(Math.max(0, top_border - 8), top_border) : trimmed.slice(-8);
  const spinner_lines = status_block.filter((line) => SPINNER_TIMER_RE.test(line));

  if (spinner_lines.some((line) => /compacting/i.test(line))) return "compacting";
  if (status_block.some((line) => /^\s*\S{1,2}\s+compacting/i.test(line))) return "compacting";
  if (spinner_lines.length > 0 || status_block.some((line) => WORKING_RE.test(line))) return "working";
  if (has_input_box) return "idle";
  return "unknown";
}

// 判断终端画面是否还在变化：忽略 \r 与行尾空白，避免无意义的抖动
function screen_signature(screen) {
  if (screen == null) return null;
  return screen.replace(/\r/g, "").replace(/[ \t]+$/gm, "").trimEnd();
}

// 发送后确认 Claude 确实收到了这条消息（屏幕上出现了 prompt 的开头）
function screen_has_prompt(screen, prompt) {
  const needle = String(prompt).replace(/\s+/g, " ").trim().slice(0, 24);
  if (!needle) return false;
  return screen.replace(/\s+/g, " ").includes(needle);
}

// ── 调度 ──

async function start_next_task() {
  const task = state.pending[0];
  if (!task) return;

  state.processing = {
    id: task.id,
    prompt: task.prompt,
    description: task.description,
    created_at: task.created_at,
    sent_at: Date.now(),
    saw_working: false,
    prompt_seen: false,
  };
  state.pending.shift();
  render();

  try {
    await send_to_tmux(task.prompt);
    set_event(`任务 #${task.id} 已发送给 Claude`);
  } catch (err) {
    state.processing = null;
    state.pending.unshift(task);
    state.cooldown_until = Date.now() + RETRY_COOLDOWN_MS;
    set_event(`任务 #${task.id} 发送失败：${err.message}`);
  }
}

async function tick() {
  if (state.ticking) return;
  state.ticking = true;
  let finished_this_tick = false;

  try {
    const screen = await capture_pane();
    const now = Date.now();

    const screen_sig = screen_signature(screen);
    if (screen_sig !== state.last_screen_sig) {
      state.last_screen_sig = screen_sig;
      state.screen_changed_at = now;
    }

    const detected = detect_state(screen);
    // 处理中检测到「空闲」但屏幕还在变化：Claude 其实仍在处理（这一帧只是没看到 spinner），
    // 不能据此判定完成，也避免状态在看板上乱跳
    const idle_unstable =
      detected === "idle" && Boolean(state.processing) && now - state.screen_changed_at < IDLE_STABLE_MS;
    const claude = idle_unstable ? "working" : detected;
    if (claude !== state.claude) {
      state.claude = claude;
      set_event(`Claude 状态：${claude_state_label(claude)}`);
    }

    if (state.processing) {
      const processing = state.processing;
      if (claude === "working" && !idle_unstable) processing.saw_working = true;
      if (!processing.prompt_seen && screen && screen_has_prompt(screen, processing.prompt)) {
        processing.prompt_seen = true;
      }

      // 只有明确回到空闲（且屏幕已稳定）才算处理完成；等待选择、压缩上下文等状态一律不算
      if (claude === "idle") {
        const settled = now - processing.sent_at >= SEND_GRACE_MS;
        if (processing.saw_working || (settled && processing.prompt_seen)) {
          // 见过处理态再回空闲，或宽限期后确认 Claude 已收到 prompt，都算完成
          finish_task(processing);
          finished_this_tick = true;
        } else if (settled) {
          revert_task(processing, `任务 #${processing.id} 发出后未检测到 Claude 接收，退回待完成`);
        }
      }
    }

    const can_send =
      !finished_this_tick &&
      !state.processing &&
      state.pending.length > 0 &&
      claude === "idle" &&
      now >= state.cooldown_until;

    if (can_send) await start_next_task();
  } catch (err) {
    log(`[调度] 异常: ${err.message}`);
  } finally {
    state.ticking = false;
    render();
  }
}

// ── HTTP 状态页 + WebSocket（共用同一端口） ──

const STATUS_HTML_PATH = path.join(__dirname, "status.html");

// 状态页只暴露描述与时间字段，不返回完整 prompt
function public_task(task) {
  return {
    id: task.id,
    description: task.description,
    created_at: task.created_at,
    sent_at: task.sent_at || null,
    done_at: task.done_at || null,
  };
}

function build_status_payload() {
  return {
    now: Date.now(),
    ws: `ws://${HOST}:${PORT}`,
    target: TARGET_LABEL,
    claude: { state: state.claude, label: claude_state_label(state.claude) },
    pending: state.pending.map(public_task),
    processing: state.processing ? public_task(state.processing) : null,
    done: state.done.map(public_task),
    event: state.last_event,
  };
}

function handle_http(req, res) {
  let pathname = "/";
  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch {
    // 非法 URL 按根路径处理
  }

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    fs.readFile(STATUS_HTML_PATH, "utf-8", (err, html) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`无法读取状态页: ${err.message}`);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(html);
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/state") {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(build_status_payload()));
    return;
  }

  if (pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found");
}

const httpServer = http.createServer(handle_http);
const wss = new WebSocketServer({ server: httpServer });

httpServer.on("error", (err) => {
  if (USE_DASHBOARD) leave_dashboard();
  console.error(`启动失败: ${err.message}`);
  process.exit(1);
});

wss.on("error", (err) => log(`[WebSocket] 服务错误: ${err.message}`));

httpServer.listen(PORT, HOST);

wss.on("connection", (ws) => {
  set_event("WebSocket 客户端已连接");

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "消息不是合法 JSON" }));
      return;
    }

    switch (msg.type) {
      case "ping":
        ws.send(JSON.stringify({ type: "pong" }));
        break;

      case "feedback": {
        const { requestId } = msg;
        if (!msg.prompt || typeof msg.prompt !== "string") {
          ws.send(JSON.stringify({ type: "feedback_result", requestId, ok: false, error: "缺少 prompt" }));
          return;
        }
        const task = enqueue_task(msg.prompt);
        log(`[feedback] #${task.id} 已入队，描述: ${JSON.stringify(task.description).slice(0, 200)}`);
        set_event(`收到任务 #${task.id}，进入待完成`);
        ws.send(JSON.stringify({ type: "feedback_result", requestId, ok: true, taskId: task.id }));
        render();
        break;
      }

      default:
        ws.send(JSON.stringify({ type: "error", error: `未知消息类型: ${msg.type}` }));
    }
  });

  ws.on("close", () => set_event("WebSocket 客户端已断开"));
  ws.on("error", (err) => log(`[WebSocket] 连接错误: ${err.message}`));
});

// ── 看板 ──

let last_frame = "";

function enter_dashboard() {
  process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H");
}

function leave_dashboard() {
  process.stdout.write("\x1b[?25h\x1b[?1049l");
}

function render() {
  if (!USE_DASHBOARD) return;
  const frame = render_dashboard({
    width: process.stdout.columns || 120,
    height: process.stdout.rows || 32,
    host: HOST,
    port: PORT,
    tmuxTarget: TARGET_LABEL,
    claudeState: state.claude,
    pending: state.pending,
    processing: state.processing,
    done: state.done,
    event: state.last_event,
  });
  if (frame === last_frame) return;
  last_frame = frame;
  process.stdout.write(frame);
}

function shutdown() {
  if (USE_DASHBOARD) leave_dashboard();
  try {
    wss.close();
    httpServer.close();
  } catch {
    // 忽略
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdout.on("resize", () => {
  last_frame = "";
  render();
});

// ── 启动 ──

if (USE_DASHBOARD) enter_dashboard();

log(`[server] 已启动: ws://${HOST}:${PORT} · 状态页 http://${HOST}:${PORT}/`);
log(`[server] 目标: ${TARGET_LABEL}`);
state.last_event = "已启动，等待任务";
render();

setInterval(tick, POLL_MS);
tick();
