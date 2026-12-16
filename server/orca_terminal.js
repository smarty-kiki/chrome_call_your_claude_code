"use strict";

// 通过 Orca runtime 的本地 unix 套接字读取终端画面、向终端发送输入。
// runtime 信息默认读 $ORCA_USER_DATA_PATH/orca-runtime.json（或 ~/.config/orca/orca-runtime.json）。

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

function resolveRuntimeFile(runtimeFile) {
  if (runtimeFile) return runtimeFile;
  const base =
    process.env.ORCA_USER_DATA_PATH ||
    process.env.ORCA_USER_DATA ||
    path.join(os.homedir(), ".config", "orca");
  return path.join(base, "orca-runtime.json");
}

function runtimeRequest(method, params, runtimeFile) {
  return new Promise((resolve, reject) => {
    const file = resolveRuntimeFile(runtimeFile);
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch (err) {
      reject(new Error(`无法读取 Orca 运行时信息(${file}): ${err.message}`));
      return;
    }
    const transport = Array.isArray(meta.transports)
      ? meta.transports.find((item) => item && item.kind === "unix" && item.endpoint)
      : null;
    if (!transport || !meta.authToken) {
      reject(new Error("Orca 运行时信息缺少 unix 传输或 authToken"));
      return;
    }
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const frame = JSON.stringify({ id, authToken: meta.authToken, method, params });
    if (Buffer.byteLength(frame, "utf8") > 1048576) {
      reject(new Error("Orca 请求超过 1MB 上限"));
      return;
    }
    const socket = net.createConnection(transport.endpoint);
    let buffer = "";
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    timer = setTimeout(() => finish(reject, new Error(`Orca ${method} 超时`)), 10000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${frame}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        // Orca 可能先返回 {"_keepalive":true} 之类的无 id 帧，跳过即可
        if (!msg || typeof msg !== "object" || !Object.prototype.hasOwnProperty.call(msg, "id")) continue;
        if (msg.id !== id) continue;
        if (msg.ok === false) {
          const message = msg.error && msg.error.message ? msg.error.message : `Orca ${method} 失败`;
          finish(reject, new Error(message));
          return;
        }
        finish(resolve, msg.result);
        return;
      }
    });
    socket.on("error", (err) => finish(reject, new Error(`无法连接 Orca 运行时: ${err.message}`)));
    socket.on("close", () => finish(reject, new Error("Orca 运行时在响应前关闭了连接")));
  });
}

async function captureScreen(terminal, runtimeFile) {
  const result = await runtimeRequest(
    "terminal.read",
    { terminal, screen: true, limit: 200 },
    runtimeFile
  );
  const info = result && result.terminal;
  if (!info || !Array.isArray(info.tail) || info.status === "exited") return null;
  return info.tail.join("\n");
}

async function sendPrompt(terminal, prompt, runtimeFile) {
  const result = await runtimeRequest(
    "terminal.send",
    {
      terminal,
      text: prompt,
      enter: true,
      agentPrompt: true,
      client: { id: "orca-cli", type: "desktop" },
    },
    runtimeFile
  );
  if (result && result.send && result.send.accepted === false) {
    throw new Error("Orca 终端拒绝了输入");
  }
}

module.exports = {
  captureScreen,
  sendPrompt,
  resolveRuntimeFile,
};
