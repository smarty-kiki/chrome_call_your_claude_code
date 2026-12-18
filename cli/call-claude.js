#!/usr/bin/env node
"use strict";

// Call Your Claude CLI：与浏览器扩展走同一条 WebSocket 通道，把任务提交到服务端队列。

const fs = require("fs");
const path = require("path");

const DEFAULT_SERVER = "ws://127.0.0.1:12346";
const DEFAULT_TIMEOUT_MS = 10000;

// ── 版本 ──

function read_version() {
  try {
    const file = path.join(__dirname, "..", "chrome-extension", "manifest.json");
    return JSON.parse(fs.readFileSync(file, "utf-8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

// ── 帮助 ──

function help_text() {
  return `Call Your Claude CLI — 把任务提交到服务端队列（与浏览器扩展相同通道）

用法：
  call-claude [选项] <问题描述>

示例：
  call-claude "帮我看看这个报错是什么意思"
  cat error.log | call-claude "分析一下这个报错"
  call-claude --page-link https://example.com --selection "页面选中文本" "这里是不是有问题"
  call-claude --file src/app.js "帮我审查这段代码"
  call-claude --server ws://192.168.1.10:12346 "远程任务"

选项：
  -s, --server <url>            服务端地址（默认 ${DEFAULT_SERVER}，也可设环境变量 CALL_CLAUDE_SERVER）
      --page-link <url>         页面链接
      --page-title <title>      页面标题
      --element <selector>      选中元素选择器
      --iframe-url <url>        iframe 链接
      --iframe-position <sel>   iframe 在父页面中的位置
      --iframe-element <sel>    iframe 内选中元素
      --selection <text>        选中内容（设为 - 可从标准输入读取）
  -f, --file <path>             从文件读取选中内容
      --timeout <ms>            等待服务端响应超时，默认 ${DEFAULT_TIMEOUT_MS}
      --json                    以 JSON 输出结果
  -h, --help                    显示帮助
  -v, --version                 显示版本

标准输入：
  带问题描述参数时，管道输入会作为「选中内容」；
  不带问题描述参数时，管道输入会作为「问题描述」。
`;
}

// ── 参数解析 ──

function parse_args(argv) {
  const options = {
    server: process.env.CALL_CLAUDE_SERVER || DEFAULT_SERVER,
    json: false,
    help: false,
    version: false,
    timeout: DEFAULT_TIMEOUT_MS,
  };
  const positional = [];

  const value_options = {
    "-s": "server",
    "--server": "server",
    "--page-link": "pageLink",
    "--page-title": "pageTitle",
    "--element": "element",
    "--iframe-url": "iframeUrl",
    "--iframe-position": "iframePosition",
    "--iframe-element": "iframeElement",
    "--selection": "selection",
    "-f": "file",
    "--file": "file",
    "--timeout": "timeout",
  };

  let end_of_options = false;
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    if (end_of_options) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      end_of_options = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      options.version = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }

    let name = arg;
    let inline_value;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      name = arg.slice(0, eq);
      inline_value = arg.slice(eq + 1);
    }

    if (Object.prototype.hasOwnProperty.call(value_options, name)) {
      const key = value_options[name];
      let value = inline_value;
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new Error(`选项 ${name} 缺少参数值`);
        value = argv[++i];
      }
      options[key] = value;
      continue;
    }

    if (arg.startsWith("-") && arg !== "-") {
      throw new Error(`未知选项：${arg}（使用 --help 查看用法）`);
    }
    positional.push(arg);
  }

  return { options, positional };
}

// ── 输入读取 ──

function read_stdin() {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

async function collect_input(options, positional) {
  if (options.selection !== undefined && options.file !== undefined) {
    throw new Error("不能同时使用 --selection 和 --file");
  }

  const stdin_is_piped = !process.stdin.isTTY;
  let stdin_consumed = false;
  let description = positional.join(" ").trim();

  let selection;
  if (options.file !== undefined) {
    try {
      selection = fs.readFileSync(path.resolve(options.file), "utf-8");
    } catch (err) {
      throw new Error(`无法读取文件 ${options.file}: ${err.message}`);
    }
  } else if (options.selection === "-") {
    if (!stdin_is_piped) throw new Error("--selection - 需要从标准输入读取内容");
    selection = await read_stdin();
    stdin_consumed = true;
  } else if (options.selection !== undefined) {
    selection = options.selection;
  }

  if (!description) {
    if (stdin_is_piped && !stdin_consumed) {
      description = (await read_stdin()).trim();
      stdin_consumed = true;
    }
    if (!description) throw new Error("请提供问题描述（命令行参数或标准输入）");
  }

  if (selection === undefined && stdin_is_piped && !stdin_consumed) {
    selection = await read_stdin();
  }

  selection = selection === undefined ? undefined : selection.trim();
  const input = {
    description,
    selection: selection || undefined,
    pageLink: options.pageLink,
    pageTitle: options.pageTitle,
    element: options.element,
    iframeUrl: options.iframeUrl,
    iframePosition: options.iframePosition,
    iframeElement: options.iframeElement,
  };
  return input;
}

// ── Prompt 拼装（与浏览器扩展保持一致的结构，便于看板提取问题描述） ──

function build_prompt(input) {
  const is_iframe = Boolean(input.iframePosition || input.iframeElement);
  const lines = [];

  if (is_iframe) {
    lines.push("[Call Your Claude] 请帮我看看这个网页上的问题（iframe 内选中）：");
    lines.push("");
    lines.push(`页面链接: ${input.pageLink || input.iframeUrl || ""}`);
    lines.push(`iframe 链接: ${input.iframeUrl || ""}`);
  } else if (input.pageLink) {
    lines.push("[Call Your Claude] 请帮我看看这个网页上的问题：");
    lines.push("");
    lines.push(`页面链接: ${input.pageLink}`);
  } else {
    lines.push("[Call Your Claude] 请帮我处理下面的任务：");
  }

  if (input.pageTitle) lines.push(`页面标题: ${input.pageTitle}`);
  if (is_iframe) {
    if (input.iframePosition) lines.push(`iframe 在父页面中的位置: ${input.iframePosition}`);
    if (input.iframeElement) lines.push(`iframe 内选中元素: ${input.iframeElement}`);
  } else if (input.element) {
    lines.push(`选中元素: ${input.element}`);
  }

  if (input.selection) {
    lines.push("");
    lines.push("选中内容:");
    lines.push("```");
    lines.push(input.selection);
    lines.push("```");
  }

  lines.push("");
  lines.push("问题描述:");
  lines.push(input.description);
  return lines.join("\n");
}

// ── WebSocket 提交 ──

function normalize_server_url(raw) {
  let url = String(raw || "").trim() || DEFAULT_SERVER;
  if (/^http:\/\//i.test(url)) url = "ws://" + url.slice(7);
  else if (/^https:\/\//i.test(url)) url = "wss://" + url.slice(8);
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = "ws://" + url;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`服务端地址不合法：${raw}`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`服务端地址需为 ws:// 或 wss://：${raw}`);
  }
  return url;
}

function get_websocket_impl() {
  if (typeof WebSocket === "function") return WebSocket;
  try {
    return require("ws");
  } catch {
    // 退回服务端依赖的 ws（Node 22 以下无内置 WebSocket 时）
    try {
      return require(path.join(__dirname, "..", "server", "node_modules", "ws"));
    } catch {
      throw new Error("当前 Node 版本没有内置 WebSocket，请升级到 Node 22+ 或在 server 目录执行 npm install");
    }
  }
}

function submit_task(server_url, prompt, timeout_ms) {
  return new Promise((resolve, reject) => {
    const WebSocketImpl = get_websocket_impl();
    let ws;
    try {
      ws = new WebSocketImpl(server_url);
    } catch (err) {
      reject(new Error(`无法连接服务端 ${server_url}：${err.message}`));
      return;
    }

    const request_id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    let settled = false;
    const timer = setTimeout(() => {
      finish(reject, new Error(`等待服务端响应超时（${timeout_ms}ms）`));
    }, timeout_ms);

    function finish(fn, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // 忽略
      }
      fn(value);
    }

    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ type: "feedback", prompt, requestId: request_id }));
      } catch (err) {
        finish(reject, new Error(`发送失败：${err.message}`));
      }
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        const text = typeof event.data === "string" ? event.data : String(event.data);
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.type === "feedback_result" && msg.requestId === request_id) {
        if (msg.ok) finish(resolve, msg);
        else finish(reject, new Error(msg.error || "服务端拒绝了任务"));
        return;
      }
      if (msg.type === "error") {
        finish(reject, new Error(msg.error || "服务端返回错误"));
      }
    };

    ws.onerror = () => {
      finish(reject, new Error(`无法连接到服务端 ${server_url}（请确认服务端已启动且地址正确）`));
    };

    ws.onclose = (event) => {
      if (settled) return;
      const detail = event && event.code ? `code=${event.code}` : "连接关闭";
      finish(reject, new Error(`连接在收到响应前关闭（${detail}）`));
    };
  });
}

// ── 主流程 ──

async function main() {
  let options;
  let positional;
  try {
    ({ options, positional } = parse_args(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`错误：${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    process.stdout.write(help_text());
    return;
  }
  if (options.version) {
    process.stdout.write(`call-claude ${read_version()}\n`);
    return;
  }

  try {
    const timeout_ms = parseInt(options.timeout, 10);
    if (!Number.isFinite(timeout_ms) || timeout_ms <= 0) {
      throw new Error(`--timeout 需为正整数（毫秒）：${options.timeout}`);
    }
    const server_url = normalize_server_url(options.server);
    const input = await collect_input(options, positional);
    const prompt = build_prompt(input);
    const result = await submit_task(server_url, prompt, timeout_ms);

    if (options.json) {
      process.stdout.write(
        JSON.stringify({ ok: true, taskId: result.taskId ?? null, requestId: result.requestId, server: server_url }) + "\n",
      );
    } else if (result.taskId != null) {
      process.stdout.write(`任务 #${result.taskId} 已提交到服务端（待完成队列）\n`);
    } else {
      process.stdout.write("任务已提交到服务端（待完成队列）\n");
    }
  } catch (err) {
    if (options.json) {
      process.stdout.write(JSON.stringify({ ok: false, error: err.message }) + "\n");
    } else {
      process.stderr.write(`错误：${err.message}\n`);
    }
    process.exitCode = 1;
  }
}

main();
