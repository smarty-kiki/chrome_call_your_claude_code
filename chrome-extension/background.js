const MENU_ID = "feedback-helper";
const DEFAULT_SERVER = "ws://127.0.0.1:12346";
const KEEPALIVE_ALARM = "keepalive";
const PING_INTERVAL_MS = 30000;
const MAX_RETRIES = 3;
const RETRY_INTERVAL_MS = 15000;

let currentStatus = "disconnected";
let ws = null;
let pendingRequests = new Map();
let retryCount = 0;
let nextRetryAt = null;
let retryTimer = null;
let connecting = false;
let pingTimer = null;

// Suppress WebSocket connection errors in DevTools console
const origConsoleError = console.error;
console.error = (...args) => {
  const msg = args.join(" ");
  if (/WebSocket|ws:/i.test(msg)) return;
  origConsoleError.apply(console, args);
};

// ── badge ──

function updateBadge(status) {
  const map = {
    connected:    { text: "✓", color: "#4CAF50" },
    connecting:   { text: "…", color: "#FF9800" },
    disconnected: { text: "✕", color: "#9E9E9E" },
    error:        { text: "!", color: "#F44336" },
  };
  const { text, color } = map[status] || map.disconnected;
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}

// ── WebSocket ──

async function getServerUrl() {
  const { serverUrl } = await chrome.storage.local.get("serverUrl");
  return serverUrl || DEFAULT_SERVER;
}

function isValidUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "ws:" || parsed.protocol === "wss:";
  } catch {
    return false;
  }
}

function setStatus(status) {
  if (currentStatus === status) return;
  currentStatus = status;
  updateBadge(status);
  broadcastStatus();
}

function broadcastStatus() {
  broadcast({
    type: "status_update",
    status: currentStatus,
    retry: getRetryState(),
  });
}

function getRetryState() {
  return { retryCount, maxRetries: MAX_RETRIES, retryIntervalMs: RETRY_INTERVAL_MS, nextRetryAt };
}

function connect() {
  return new Promise((resolve) => {
    if (ws) {
      if (ws.readyState === WebSocket.OPEN) { resolve(true); return; }
      if (ws.readyState === WebSocket.CONNECTING) { resolve(false); return; }
      try { ws.close(); } catch {}
      ws = null;
    }

    getServerUrl().then((url) => {
      if (!isValidUrl(url)) {
        onConnectFailed();
        resolve(false);
        return;
      }

      setStatus("connecting");

      try {
        ws = new WebSocket(url);

        ws.onopen = () => {
          retryCount = 0;
          nextRetryAt = null;
          connecting = false;
          setStatus("connected");
          startPing();
          resolve(true);
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === "pong") return;
            if (msg.type === "feedback_result" && msg.requestId) {
              const pending = pendingRequests.get(msg.requestId);
              if (pending) {
                pending.resolve(msg);
                pendingRequests.delete(msg.requestId);
              }
            }
          } catch {}
        };

        ws.onclose = () => {
          cancelPing();
          ws = null;
          if (currentStatus === "connected" || connecting) {
            onConnectFailed();
          }
          resolve(false);
        };

        ws.onerror = (e) => { e.preventDefault(); };
      } catch {
        onConnectFailed();
        resolve(false);
      }
    });
  });
}

function onConnectFailed() {
  cancelPing();
  ws = null;
  retryCount++;

  if (retryCount >= MAX_RETRIES) {
    connecting = false;
    nextRetryAt = Date.now() + RETRY_INTERVAL_MS;
    setStatus("disconnected");
    retryTimer = setTimeout(() => {
      retryCount = 0;
      nextRetryAt = null;
      connecting = true;
      setStatus("connecting");
      connect();
    }, RETRY_INTERVAL_MS);
  } else {
    retryTimer = setTimeout(() => {
      connect();
    }, 0);
    broadcastStatus();
  }
}

function cancelRetry() {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  nextRetryAt = null;
}

// ── ping ──

function startPing() {
  cancelPing();
  pingTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "ping" }));
  }, PING_INTERVAL_MS);
}

function cancelPing() {
  if (pingTimer !== null) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

// ── broadcast ──

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

// ── connect helpers ──

async function tryConnect() {
  if (currentStatus === "connected" || connecting) return;
  if (nextRetryAt && nextRetryAt > Date.now()) return;
  cancelRetry();
  connecting = true;
  retryCount = 0;
  nextRetryAt = null;
  setStatus("connecting");
  connect();
}

async function autoConnect() {
  if (currentStatus === "connected" || connecting) return;
  const retry = getRetryState();
  if (retry.nextRetryAt && retry.nextRetryAt > Date.now()) return;
  const url = await getServerUrl();
  if (url) {
    tryConnect();
  }
}

// ── messages ──

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.type) {
    case "get_status": {
      sendResponse({ status: currentStatus, retry: getRetryState() });
      return true;
    }
    case "disconnect": {
      cancelRetry();
      cancelPing();
      connecting = false;
      retryCount = 0;
      nextRetryAt = null;
      if (ws) {
        try { ws.close(); } catch {}
        ws = null;
      }
      setStatus("disconnected");
      break;
    }
    case "check_connection": {
      cancelRetry();
      cancelPing();
      connecting = false;
      retryCount = 0;
      nextRetryAt = null;
      tryConnect();
      break;
    }
    case "submit_feedback": {
      handleFeedbackSubmit(msg.prompt, sendResponse);
      return true;
    }
  }
});

async function handleFeedbackSubmit(prompt, sendResponse) {
  await connect();

  if (!ws || ws.readyState !== WebSocket.OPEN) {
    sendResponse({ ok: false, error: "无法连接到反馈服务" });
    return;
  }

  if (!prompt || typeof prompt !== "string") {
    sendResponse({ ok: false, error: "缺少 prompt" });
    return;
  }

  const requestId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  pendingRequests.set(requestId, { resolve: sendResponse });

  ws.send(JSON.stringify({ type: "feedback", prompt, requestId }));

  setTimeout(() => {
    if (pendingRequests.has(requestId)) {
      pendingRequests.delete(requestId);
      sendResponse({ ok: false, error: "请求超时" });
    }
  }, 10000);
}

// ── install / startup ──

chrome.runtime.onInstalled.addListener(async () => {
  const { serverUrl } = await chrome.storage.local.get("serverUrl");
  if (!serverUrl) {
    await chrome.storage.local.set({ serverUrl: DEFAULT_SERVER });
  }

  chrome.contextMenus.create({
    id: MENU_ID,
    title: "📝 Call Your Claude",
    contexts: ["selection"],
  });

  await ensureAlarm();
  await autoConnect();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  await autoConnect();
});

// ── config change → reconnect ──

chrome.storage.onChanged.addListener(async (changes) => {
  if (changes.serverUrl) {
    cancelRetry();
    cancelPing();
    connecting = false;
    retryCount = 0;
    nextRetryAt = null;
    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }
    await autoConnect();
  }
});

// ── keepalive alarm (15s) ──

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    await autoConnect();
  }
});

async function ensureAlarm() {
  const alarm = await chrome.alarms.get(KEEPALIVE_ALARM);
  if (!alarm) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 15 / 60 });
  }
}

// ── context menu ──

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID && info.selectionText) {
    chrome.tabs.sendMessage(tab.id, {
      type: "SHOW_FEEDBACK",
      selection: info.selectionText,
    });
  }
});
