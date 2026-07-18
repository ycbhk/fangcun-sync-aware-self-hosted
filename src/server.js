import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 8787);
const RETENTION_MS = Number(process.env.RETENTION_MS || 3 * 24 * 60 * 60 * 1000);
const MAX_EVENTS_PER_CHANNEL = Number(process.env.MAX_EVENTS_PER_CHANNEL || 500);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 16 * 1024);
const TIME_SKEW_MS = Number(process.env.TIME_SKEW_MS || 5 * 60 * 1000);
const DATA_FILE = process.env.DATA_FILE || "";

const channels = new Map();
const nonceCache = new Map();
const sockets = new Map();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type,x-fc-channel,x-fc-device,x-fc-timestamp,x-fc-nonce,x-fc-signature",
    },
  });
}

function loadStore() {
  if (!DATA_FILE || !existsSync(DATA_FILE)) return;
  try {
    const parsed = JSON.parse(readFileSync(DATA_FILE, "utf8"));
    Object.entries(parsed.channels || {}).forEach(([channelId, events]) => {
      channels.set(channelId, Array.isArray(events) ? events : []);
    });
  } catch (error) {
    console.warn("[同步感知] 载入 DATA_FILE 失败：", error);
  }
}

function saveStore() {
  if (!DATA_FILE) return;
  const data = { channels: Object.fromEntries(channels.entries()) };
  writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function channelSecret(channelId) {
  const specific = process.env[`CHANNEL_SECRET_${channelId}`];
  return specific || process.env.SYNC_AWARE_SECRET || "";
}

function sign(secret, canonical) {
  return createHmac("sha256", secret).update(canonical).digest("base64url");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

function cleanupNonceCache() {
  const now = Date.now();
  for (const [key, at] of nonceCache.entries()) {
    if (now - at > TIME_SKEW_MS) nonceCache.delete(key);
  }
}

function verifySignedRequest({ method, path, body, channelId, deviceId, timestamp, nonce, signature }) {
  if (!channelId || !deviceId || !timestamp || !nonce || !signature) {
    return { ok: false, status: 401, message: "缺少同步感知签名请求头。" };
  }
  const secret = channelSecret(channelId);
  if (!secret) return { ok: false, status: 500, message: "服务端密钥未配置。" };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > TIME_SKEW_MS) {
    return { ok: false, status: 401, message: "签名时间戳超出允许的时钟窗口。" };
  }
  cleanupNonceCache();
  const nonceKey = `${channelId}:${deviceId}:${nonce}`;
  if (nonceCache.has(nonceKey)) return { ok: false, status: 401, message: "该签名随机串已使用过。" };
  const canonical = `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${body || ""}`;
  if (!safeEqual(sign(secret, canonical), signature)) {
    return { ok: false, status: 401, message: "同步感知签名无效。" };
  }
  nonceCache.set(nonceKey, Date.now());
  return { ok: true };
}

async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) throw new Error("请求体过大。");
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function channelEvents(channelId) {
  if (!channels.has(channelId)) channels.set(channelId, []);
  const cutoff = Date.now() - RETENTION_MS;
  const kept = channels.get(channelId).filter((event) => Number(event.createdAt || 0) >= cutoff).slice(-MAX_EVENTS_PER_CHANNEL);
  channels.set(channelId, kept);
  return kept;
}

function eventAfter(events, since, limit) {
  if (!since) return events.slice(-limit);
  const index = events.findIndex((event) => event.id === since);
  return (index >= 0 ? events.slice(index + 1) : events).slice(-limit);
}

function broadcast(channelId, payload) {
  const peers = sockets.get(channelId);
  if (!peers) return;
  const data = JSON.stringify(payload);
  for (const socket of peers) {
    if (socket.readyState === socket.OPEN) socket.send(data);
  }
}

async function handleRequest(request) {
  if (request.method === "OPTIONS") return json({ ok: true });
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/sync/v1/")) return json({ ok: false, message: "未找到" }, 404);

  let body = "";
  try {
    body = request.method === "POST" ? await readBody(request) : "";
  } catch (error) {
    return json({ ok: false, message: error.message }, 413);
  }

  const channelId = request.headers.get("x-fc-channel") || "";
  const auth = verifySignedRequest({
    method: request.method,
    path: url.pathname,
    body,
    channelId,
    deviceId: request.headers.get("x-fc-device") || "",
    timestamp: request.headers.get("x-fc-timestamp") || "",
    nonce: request.headers.get("x-fc-nonce") || "",
    signature: request.headers.get("x-fc-signature") || "",
  });
  if (!auth.ok) return json({ ok: false, message: auth.message }, auth.status);

  if (url.pathname === "/sync/v1/health") {
    return json({ ok: true, service: "fangcun-sync-aware-self-hosted", retentionMs: RETENTION_MS });
  }

  if (url.pathname === "/sync/v1/events" && request.method === "GET") {
    const events = channelEvents(channelId);
    const selected = eventAfter(events, url.searchParams.get("since") || "", Math.min(Number(url.searchParams.get("limit") || 50), 100));
    const cursor = events.length ? events[events.length - 1].id : "";
    return json({ ok: true, events: selected, cursor });
  }

  if (url.pathname === "/sync/v1/events" && request.method === "POST") {
    const event = JSON.parse(body || "{}");
    if (!event.id || event.channelId !== channelId || !event.deviceId || !event.createdAt) {
      return json({ ok: false, message: "同步感知事件无效。" }, 400);
    }
    const events = channelEvents(channelId);
    if (!events.some((item) => item.id === event.id)) {
      events.push({
        id: String(event.id).slice(0, 80),
        kind: event.kind === "test" ? "test" : "sync-complete",
        channelId,
        deviceId: String(event.deviceId).slice(0, 120),
        deviceName: String(event.deviceName || "SiYuan").slice(0, 120),
        createdAt: Number(event.createdAt),
        source: ["siyuan", "manual", "test"].includes(event.source) ? event.source : "siyuan",
      });
      channels.set(channelId, events.slice(-MAX_EVENTS_PER_CHANNEL));
      saveStore();
      broadcast(channelId, { ok: true, events: [events[events.length - 1]], cursor: events[events.length - 1].id });
    }
    return json({ ok: true });
  }

  return json({ ok: false, message: "未找到" }, 404);
}

loadStore();

const server = createServer(async (req, res) => {
  const request = new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : req,
    duplex: "half",
  });
  const response = await handleRequest(request).catch((error) => json({ ok: false, message: error.message }, 500));
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(Buffer.from(await response.arrayBuffer()));
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(`http://${req.headers.host}${req.url}`);
  if (url.pathname !== "/sync/v1/ws") return socket.destroy();
  const channelId = url.searchParams.get("channel") || "";
  const deviceId = url.searchParams.get("device") || "";
  const auth = verifySignedRequest({
    method: "GET",
    path: url.pathname,
    body: "",
    channelId,
    deviceId,
    timestamp: url.searchParams.get("ts") || "",
    nonce: url.searchParams.get("nonce") || "",
    signature: url.searchParams.get("sig") || "",
  });
  if (!auth.ok) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (!sockets.has(channelId)) sockets.set(channelId, new Set());
    sockets.get(channelId).add(ws);
    const events = eventAfter(channelEvents(channelId), url.searchParams.get("cursor") || "", 50);
    ws.send(JSON.stringify({ ok: true, events, cursor: channelEvents(channelId).at(-1)?.id || "" }));
    ws.on("close", () => sockets.get(channelId)?.delete(ws));
  });
});

server.listen(PORT, () => {
  console.log(`[同步感知] 自部署中继已监听端口 :${PORT}`);
});

