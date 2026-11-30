"use strict";

// ── ANSI ──

const ESC = "\x1b[";
const C = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  gray: `${ESC}90m`,
  red: `${ESC}91m`,
  green: `${ESC}92m`,
  yellow: `${ESC}93m`,
  magenta: `${ESC}95m`,
  cyan: `${ESC}96m`,
  white: `${ESC}97m`,
};

const CLAUDE_STATES = {
  idle: { label: "空闲", color: C.green },
  working: { label: "处理中", color: C.cyan },
  waiting_selection: { label: "等待选择", color: C.yellow },
  compacting: { label: "压缩上下文", color: C.magenta },
  unavailable: { label: "tmux 不可用", color: C.red },
  unknown: { label: "状态未知", color: C.gray },
};

function claude_state_label(state) {
  return (CLAUDE_STATES[state] || CLAUDE_STATES.unknown).label;
}

// ── 显示宽度（CJK 按两格算） ──

const WIDE_RANGES = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
];

function char_width(code) {
  if (code < 32) return 0;
  if (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x200d ||
    code === 0xfe0f
  ) {
    return 0;
  }
  for (const [lo, hi] of WIDE_RANGES) {
    if (code >= lo && code <= hi) return 2;
  }
  return 1;
}

function display_width(text) {
  let width = 0;
  for (const ch of text) width += char_width(ch.codePointAt(0));
  return width;
}

function take_head(text, width) {
  let out = "";
  let used = 0;
  for (const ch of text) {
    const cw = char_width(ch.codePointAt(0));
    if (used + cw > width) break;
    out += ch;
    used += cw;
  }
  return out;
}

function take_tail(text, width) {
  const chars = Array.from(text);
  let out = "";
  let used = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = char_width(chars[i].codePointAt(0));
    if (used + cw > width) break;
    out = chars[i] + out;
    used += cw;
  }
  return out;
}

function pad_to(text, width) {
  const used = display_width(text);
  return used >= width ? text : text + " ".repeat(width - used);
}

// 描述最多展示两行；超出两行时保留开头与结尾，中间用省略号连接
function fit_two_lines(raw, width) {
  const text = String(raw == null ? "" : raw)
    .replace(/\s+/g, " ")
    .trim();
  if (!text || width <= 0) return [""];

  const total = display_width(text);
  if (total <= width) return [text];

  if (total <= width * 2) {
    const first = take_head(text, width);
    const rest = text.slice(first.length);
    const second = take_head(rest, width);
    return second ? [first, second] : [first];
  }

  const first = take_head(text, width);
  const tail = take_tail(text, Math.max(0, width - 1));
  return [first, "…" + tail];
}

// ── 渲染 ──

function render_parts(parts, width) {
  let out = "";
  let remain = width;
  for (const part of parts) {
    if (remain <= 0) break;
    const text = take_head(part.text, remain);
    if (!text) continue;
    out += part.color + text + C.reset;
    remain -= display_width(text);
  }
  return out;
}

function paint(text, width, color) {
  return color + pad_to(take_head(String(text || ""), width), width) + C.reset;
}

function build_column_lines(items, col_w, body_rows) {
  const lines = [];
  const max_cards = Math.max(0, Math.floor((body_rows - 1) / 3));
  const visible = items.slice(0, max_cards);

  for (const item of visible) {
    const [first, second] = fit_two_lines(item.description, col_w);
    lines.push(first);
    if (second) lines.push(second);
    lines.push("");
  }

  const hidden = items.length - visible.length;
  if (hidden > 0) lines.push(`… 还有 ${hidden} 条`);
  return lines;
}

function render_dashboard(view) {
  const width = Math.max(24, view.width);
  const height = Math.max(8, view.height);
  const gap = "  ";
  const col_w = Math.max(10, Math.floor((width - gap.length * 2) / 3));

  const claude = CLAUDE_STATES[view.claudeState] || CLAUDE_STATES.unknown;

  const columns = [
    { title: `待完成 (${view.pending.length})`, color: C.yellow, items: view.pending, card: C.white },
    {
      title: `处理中 (${view.processing ? 1 : 0})`,
      color: C.cyan,
      items: view.processing ? [view.processing] : [],
      card: C.cyan,
    },
    { title: `已完成 (${view.done.length})`, color: C.green, items: view.done, card: C.dim + C.green },
  ];

  const rows = [];
  const push = (line) => rows.push(line);

  push(
    render_parts(
      [
        { text: "Call Your Claude", color: C.bold + C.white },
        { text: `  ws://${view.host}:${view.port} · tmux ${view.tmuxTarget} · Claude `, color: C.gray },
        { text: claude.label, color: C.bold + claude.color },
      ],
      width,
    ),
  );

  push(C.gray + "─".repeat(col_w * 3 + gap.length * 2) + C.reset);

  push(columns.map((column) => paint(column.title, col_w, C.bold + column.color)).join(gap));

  push(columns.map(() => C.gray + "─".repeat(col_w) + C.reset).join(gap));

  const body_rows = Math.max(1, height - 5);
  const bodies = columns.map((column) => build_column_lines(column.items, col_w, body_rows));

  for (let row = 0; row < body_rows; row++) {
    push(
      columns
        .map((column, idx) => {
          const raw = bodies[idx][row] || "";
          if (!raw) return " ".repeat(col_w);
          return paint(raw, col_w, raw.startsWith("…") ? C.gray : column.card);
        })
        .join(gap),
    );
  }

  const hint = "Ctrl+C 退出";
  const event_text = view.event ? ` 最近：${view.event}` : "";
  const left_width = Math.max(0, width - display_width(hint) - 1);
  push(C.gray + pad_to(take_head(event_text, left_width), left_width) + hint + C.reset);

  // 最后一行不加换行：否则恰好铺满整个屏幕的帧会把标题行顶出屏幕
  let frame = "\x1b[H";
  for (let i = 0; i < rows.length; i++) {
    frame += "\x1b[2K" + rows[i];
    if (i < rows.length - 1) frame += "\r\n";
  }
  frame += "\x1b[J";
  return frame;
}

module.exports = { render_dashboard, claude_state_label, display_width };
