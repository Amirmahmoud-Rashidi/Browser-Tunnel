// background.js — browsertunnel bridge (Manifest V3 service worker)
//
// Response streaming protocol sent to the native host:
//   { id, stream: "start", status, statusText, headers }
//   { id, stream: "data", body }          // body is base64
//   { id, stream: "end" }
//   { id, stream: "error", error }
//
// Ordinary requests and application streams have separate timeout policies.
// Queue time is independent. There is no total response lifetime limit: after
// the first body chunk, only a lack of new data can expire the body timer.

const NATIVE_HOST_NAME = "com.rashidi.browsertunnel";
const extensionApi = chrome;
const SESSION_KEY_CONNECTED = "browsertunnel_connected";
const SETTINGS_KEY = "browsertunnel_settings";
const DEFAULT_SETTINGS = Object.freeze({ listening: true, route: "chrome", port: 8765 });
const DEFAULT_TIMEOUTS = Object.freeze({
  queue: 45000, normalHeaders: 45000, normalFirst: 45000, normalIdle: 45000,
  streamHeaders: 180000, streamFirst: 180000, streamIdle: 90000,
  directIdle: 60000, relayFallback: 60000, relayGrace: 15000,
  wsHandshake: 45000, wsIdle: 120000, backpressure: 120000,
  cookieCapture: 500, hostControl: 5000, reconnect: 2000, listenRetry: 500,
  sniff: 10000, keepAlive: 60000, alarm: 60000,
});
const LANGUAGES = new Set(["en", "fa", "es", "fr", "de", "zh"]);
let operationalSettings = { concurrency: 6, timeouts: { ...DEFAULT_TIMEOUTS } };
const ROUTES = new Set(["chrome", "direct"]);
const LOG_NAMES = new Set(["requests", "host", "folder"]);
let hostState = null;
let hostError = null;
const pendingRequests = new Map();
let nextRequestId = 1;

// Wire helpers mirror native-host/chunking.js.
const CHUNK_THRESHOLD_BYTES = 800 * 1024;
const CHUNK_SIZE_BYTES = 700 * 1024;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_CHUNKS = 512;

// Budget the serialized string, including JSON escaping. Envelope overhead
// remains well below the headroom between 700 KiB and Chrome's 1 MiB limit.
function splitNativeMessage(message, prefix, byteLength) {
  const json = JSON.stringify(message);
  if (byteLength(json) > MAX_MESSAGE_BYTES) throw new Error("Native message exceeds 64 MiB reassembly limit");
  if (byteLength(json) <= CHUNK_THRESHOLD_BYTES) return [message];
  const chunkId = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const parts = [];
  for (let start = 0; start < json.length;) {
    let lo = 1, hi = Math.min(CHUNK_SIZE_BYTES, json.length - start), count = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (byteLength(JSON.stringify(json.slice(start, start + mid))) <= CHUNK_SIZE_BYTES) {
        count = mid; lo = mid + 1;
      } else hi = mid - 1;
    }
    parts.push(json.slice(start, start + count));
    start += count;
  }
  if (parts.length > MAX_CHUNKS) throw new Error("Too many native message chunks");
  return parts.map((data, seq) => ({ chunkId, seq, total: parts.length, data }));
}

function createBoundedReassembler(byteLength) {
  const buffers = new Map();
  let bufferedBytes = 0;
  function drop(id) {
    const entry = buffers.get(id);
    if (entry) bufferedBytes -= entry.bytes;
    buffers.delete(id);
  }
  function handle(message) {
    if (!message || !Object.prototype.hasOwnProperty.call(message, "chunkId")) return message;
    const { chunkId, seq, total, data } = message;
    if (typeof chunkId !== "string" || !chunkId || chunkId.length > 200 ||
        !Number.isInteger(total) || total < 1 || total > MAX_CHUNKS ||
        !Number.isInteger(seq) || seq < 0 || seq >= total || typeof data !== "string") {
      drop(chunkId); return null;
    }
    const size = byteLength(data);
    if (size > 1024 * 1024) { drop(chunkId); return null; }
    let entry = buffers.get(chunkId);
    if (entry && entry.parts.length !== total) { drop(chunkId); return null; }
    if (!entry) {
      if (buffers.size >= 50) drop(buffers.keys().next().value);
      entry = { parts: new Array(total).fill(null), count: 0, bytes: 0 };
      buffers.set(chunkId, entry);
    }
    if (entry.parts[seq] !== null) {
      if (entry.parts[seq] !== data) drop(chunkId);
      return null;
    }
    if (bufferedBytes + size > MAX_MESSAGE_BYTES) { drop(chunkId); return null; }
    entry.parts[seq] = data; entry.count++; entry.bytes += size; bufferedBytes += size;
    if (entry.count !== total) return null;
    drop(chunkId);
    try { return JSON.parse(entry.parts.join("")); } catch { return null; }
  }
  return { handle };
}

const nativeEncoder = new TextEncoder();
const nativeByteLength = text => nativeEncoder.encode(text).byteLength;
const incomingReassembler = createBoundedReassembler(nativeByteLength);

function getHeader(headers, name) {
  const entry = Object.entries(headers || {}).find(
    ([key]) => key.toLowerCase() === name
  );
  return entry ? String(entry[1]) : "";
}

function isStreamingContentType(value) {
  const type = String(value || "").split(";", 1)[0].trim().toLowerCase();
  return ["text/event-stream", "application/x-ndjson", "application/json-seq"].includes(type);
}

function withoutHeader(headers, name) {
  return Object.fromEntries(
    Object.entries(headers || {}).filter(([key]) => key.toLowerCase() !== name)
  );
}

// fetch() drops the forbidden `cookie` request header, so a scoped session rule
// supplies it. Requests with the same URL and cookie share the rule.
const cookieRules = new Map(); // "type url" -> rule
let nextCookieRuleId = 1;

// Rules left by a previous service worker must not keep injecting cookies.
const sessionRulesReset = extensionApi.declarativeNetRequest.getSessionRules()
  .then((rules) => extensionApi.declarativeNetRequest.updateSessionRules({
    removeRuleIds: rules.map((rule) => rule.id),
  }))
  .catch((err) => {
    console.warn("Could not clear stale session rules:", err);
    return err;
  });

// DNR rules match by pattern, so one rule per URL keeps differing cookies on one host independent.
function exactUrlFilter(href) {
  return `^${href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
}

async function acquireCookieRule(url, cookie, resourceType) {
  const href = new URL(url).href;
  const key = `${resourceType} ${href}`;
  let rule = cookieRules.get(key);
  while (rule && rule.cookie !== cookie) {
    await rule.released;
    rule = cookieRules.get(key);
  }
  if (rule) {
    rule.count += 1;
    try {
      await rule.ready;
    } catch (err) {
      await releaseCookieRule(rule);
      throw err;
    }
    return rule;
  }

  let done;
  const released = new Promise((resolve) => { done = resolve; });
  const id = nextCookieRuleId++;
  rule = { key, cookie, id, count: 1, released, done, ready: null };
  cookieRules.set(key, rule);
  rule.ready = (async () => {
    await sessionRulesReset;
    await extensionApi.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "cookie", operation: "set", value: cookie }],
        },
        condition: {
          regexFilter: exactUrlFilter(href),
          initiatorDomains: [new URL(extensionApi.runtime.getURL("")).hostname],
          resourceTypes: [resourceType],
        },
      }],
    });
  })();
  try {
    await rule.ready;
  } catch (err) {
    if (cookieRules.get(key) === rule) cookieRules.delete(key);
    await releaseCookieRule(rule).catch(() => {});
    throw err;
  }
  return rule;
}

async function releaseCookieRule(rule) {
  rule.count -= 1;
  if (rule.count > 0) return;
  if (cookieRules.get(rule.key) === rule) cookieRules.delete(rule.key);
  try {
    await extensionApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: [rule.id] });
  } finally {
    rule.done();
  }
}

// Set-Cookie is hidden from fetch() and WebSocket, so webRequest reads it for this
// extension's requests. A call is matched to its request by method and URL the first
// time webRequest reports it; two identical requests in flight could swap cookies.
const extensionBaseUrl = new URL(extensionApi.runtime.getURL(""));
const EXTENSION_ORIGIN = `${extensionBaseUrl.protocol}//${extensionBaseUrl.host}`;
const EXTENSION_REQUEST_FILTER = { urls: ["<all_urls>"], types: ["xmlhttprequest", "websocket", "other"] };
const pendingCaptures = [];
const capturesByRequest = new Map(); // webRequest requestId -> capture

function beginCapture(method, href) {
  let notify;
  const seen = new Promise((resolve) => { notify = resolve; });
  const capture = {
    key: `${String(method).toUpperCase()} ${href}`,
    requestId: null,
    headersSeen: false,
    cookies: [],
    seen,
    notify,
  };
  pendingCaptures.push(capture);
  return capture;
}

function endCapture(capture) {
  const index = pendingCaptures.indexOf(capture);
  if (index !== -1) pendingCaptures.splice(index, 1);
  if (capture.requestId !== null) capturesByRequest.delete(capture.requestId);
}

// webRequest can report the response after fetch() resolves, so wait briefly for it.
async function collectSetCookies(capture, waitMs) {
  if (capture.requestId !== null && !capture.headersSeen) {
    let timer;
    const grace = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
    await Promise.race([capture.seen, grace]);
    clearTimeout(timer);
  }
  endCapture(capture);
  return [...capture.cookies];
}

extensionApi.webRequest.onBeforeRequest.addListener((details) => {
  if (details.initiator !== EXTENSION_ORIGIN) return;
  const key = `${details.method} ${details.url}`;
  const capture = pendingCaptures.find((c) => c.requestId === null && c.key === key);
  if (!capture) return;
  capture.requestId = details.requestId;
  capturesByRequest.set(details.requestId, capture);
}, EXTENSION_REQUEST_FILTER);

// Redirect hops share one requestId, so the Set-Cookie of every hop is kept.
extensionApi.webRequest.onHeadersReceived.addListener((details) => {
  const capture = capturesByRequest.get(details.requestId);
  if (!capture) return;
  for (const { name, value } of details.responseHeaders || []) {
    if (name.toLowerCase() === "set-cookie") capture.cookies.push(value);
  }
  capture.headersSeen = true;
  capture.notify();
}, EXTENSION_REQUEST_FILTER, ["responseHeaders", "extraHeaders"]);

// Detect intent BEFORE fetch(), because response Content-Type arrives too late
// to choose the response-header deadline. Do not classify every chunked HTTP
// transfer (downloads, JSON, etc.) as an application stream.
function getRequestType({ url, headers, body }) {
  const acceptsStream = getHeader(headers, "accept").split(",").some((value) => {
    const excluded = /;\s*q\s*=\s*0(?:\.0*)?\s*(?:;|$)/i.test(value);
    return !excluded && isStreamingContentType(value);
  });
  if (acceptsStream) return "stream";

  try {
    const target = new URL(url);
    if (
      target.searchParams.get("alt")?.toLowerCase() === "sse" ||
      /^(true|1)$/i.test(target.searchParams.get("stream") || "") ||
      /:streamGenerateContent$/i.test(target.pathname)
    ) {
      return "stream";
    }
  } catch {
    // fetch() reports malformed URLs through the normal error path.
  }

  const contentType = getHeader(headers, "content-type").split(";", 1)[0].trim().toLowerCase();
  if (body && (!contentType || contentType === "application/json" || contentType.endsWith("+json"))) {
    try {
      const payload = JSON.parse(new TextDecoder().decode(base64ToUint8Array(body)));
      if (payload && payload.stream === true) return "stream";
    } catch {
      // Classification must not change, reject, or reserialize the request body.
    }
  }
  return "normal";
}

let port = null;
let connectInFlight = false;

const pendingResponses = [];
const MAX_PENDING_RESPONSES = 200;
// Requests whose buffered messages overflowed while offline; each gets one error on reconnect.
const pendingFailures = new Map();
// In-flight responses by request id, targeted by native pause, resume, and cancel.
const activeResponses = new Map();

let activeFetchCount = 0;
const fetchQueue = [];

function runWithConcurrencyLimit(task, onQueueTimeout, queueTimeoutMs) {
  const entry = { task, timer: null, expiresAt: null, onQueueTimeout };
  if (activeFetchCount < operationalSettings.concurrency && fetchQueue.length === 0) {
    startFetchTask(entry);
  } else {
    entry.expiresAt = Date.now() + queueTimeoutMs;
    entry.timer = setTimeout(() => {
      const index = fetchQueue.indexOf(entry);
      if (index === -1) return;
      fetchQueue.splice(index, 1);
      onQueueTimeout();
    }, queueTimeoutMs);
    fetchQueue.push(entry);
  }
}

function startFetchTask(entry) {
  while (entry) {
    if (entry.timer) clearTimeout(entry.timer);
    // A slot can open in the same event-loop turn as the queue timer expires.
    // Check the absolute deadline before dispatch so an expired POST never runs.
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      entry.onQueueTimeout();
      entry = fetchQueue.shift();
      continue;
    }
    activeFetchCount++;
    // Body streaming is bounded by relay backpressure, so an open body must not hold a slot.
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      activeFetchCount--;
      drainFetchQueue();
    };
    entry.task(releaseSlot).finally(releaseSlot);
    return;
  }
}

function drainFetchQueue() {
  while (activeFetchCount < operationalSettings.concurrency && fetchQueue.length) {
    startFetchTask(fetchQueue.shift());
  }
}

// ---- WebSocket sessions ----------------------------------------------------
//
// One entry per active WebSocket connection. Keyed by the relay id. The
// session is removed on close (from either side). Inbound messages from
// the upstream server are forwarded to the native host as
// { id, wsMessage, isBinary }. Upstream close becomes { id, wsClose }.
const wsSessions = new Map();
const wsHandshakeTails = new Map();
const wsBlockedUrls = new Set();
let creatingWsDocument = null;
const wsManagedHeaders = new Set([
  "host", "connection", "upgrade", "content-length", "transfer-encoding",
  "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate",
  "te", "trailer", "trailers",
]);

function reserveWsHandshake(href) {
  const previous = wsHandshakeTails.get(href);
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  wsHandshakeTails.set(href, done);
  return {
    previous,
    release() {
      if (wsHandshakeTails.get(href) === done) wsHandshakeTails.delete(href);
      release();
    },
  };
}

function webSocketRequestHeaders(headers) {
  return Object.entries(headers).flatMap(([name, value]) => {
    const lower = name.toLowerCase();
    if (wsManagedHeaders.has(lower) || lower.startsWith("sec-")) return [];
    return [{ header: lower, operation: "set", value: String(value) }];
  });
}

async function ensureWsDocument() {
  if (!creatingWsDocument) {
    creatingWsDocument = (async () => {
      const documentUrl = extensionApi.runtime.getURL("ws-offscreen.html");
      const exists = extensionApi.runtime.getContexts
        ? (await extensionApi.runtime.getContexts({
          contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [documentUrl],
        })).length > 0
        : (await clients.matchAll()).some((client) => client.url === documentUrl);
      if (!exists) {
        await extensionApi.offscreen.createDocument({
          url: "ws-offscreen.html",
          reasons: ["BLOBS"],
          justification: "Read binary WebSocket Blob messages in the background.",
        });
      }
    })().finally(() => { creatingWsDocument = null; });
  }
  await creatingWsDocument;
}

// DNR does not modify WebSocket handshakes initiated by a service worker.
// The offscreen document opens the socket and relays its events through a port.
class OffscreenWebSocket {
  constructor(url, protocols) {
    this.readyState = WebSocket.CONNECTING;
    this.protocol = "";
    this.port = extensionApi.runtime.connect({ name: "browsertunnel-websocket" });
    this.port.onMessage.addListener((message) => {
      if (message.kind === "open") {
        this.readyState = WebSocket.OPEN;
        this.protocol = message.protocol;
        if (this.onopen) this.onopen();
      } else if (message.kind === "message") {
        const data = message.isBinary ? base64ToUint8Array(message.data).buffer : message.data;
        if (this.onmessage) this.onmessage({ data });
      } else if (message.kind === "error") {
        if (this.onerror) this.onerror({ message: message.message });
      } else if (message.kind === "close") {
        this.readyState = WebSocket.CLOSED;
        if (this.onclose) this.onclose({ code: message.code, reason: message.reason });
        this.port.disconnect();
      }
    });
    this.port.onDisconnect.addListener(() => {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.CLOSED;
      if (this.onerror) this.onerror({ message: "WebSocket background document disconnected." });
      if (this.onclose) this.onclose({ code: 1006, reason: "" });
    });
    this.port.postMessage({ kind: "open", url, protocols });
  }

  send(data) {
    const isBinary = typeof data !== "string";
    this.port.postMessage({
      kind: "send", isBinary, data: isBinary ? uint8ArrayToBase64(data) : data,
    });
  }

  close(code, reason) {
    this.readyState = WebSocket.CLOSING;
    this.port.postMessage({ kind: "close", code, reason });
  }
}

function closeBrowserSocket(ws, { code, reason } = {}) {
  const legalCode = Number.isInteger(code) && (code === 1000 || (code >= 3000 && code <= 4999)) ? code : 1000;
  // Browser close reasons have a 123-byte UTF-8 limit; preserve code points.
  let text = "";
  for (const char of String(reason || "")) {
    if (nativeByteLength(text + char) > 123) break;
    text += char;
  }
  try { ws.close(legalCode, text); }
  catch (err) {
    try { ws.close(); } catch { console.error("[browsertunnel] ws close failed:", err); }
  }
}

async function handleWebSocketOpen(message) {
  const { id, url, headers = {} } = message;

  if (typeof WebSocket === "undefined") {
    sendToNative({ id, wsError: "WebSocket API is not available in this context." });
    return;
  }

  // The native host has already vetted the URL is wss:// or ws://, but
  // we double-check here so a malformed message can't trick us.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    sendToNative({ id, wsError: `Invalid WebSocket URL: ${url}` });
    return;
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    sendToNative({
      id,
      wsError: `Refusing to open WebSocket with non-ws(s) protocol: ${parsed.protocol}`,
    });
    return;
  }

  // We allow only ws:// and wss://; the URL host is required.
  if (!parsed.host) {
    sendToNative({ id, wsError: "WebSocket URL has no host." });
    return;
  }

  // Serialize all same-URL handshakes, including those without custom headers.
  const session = { ws: null, cancelled: false };
  wsSessions.set(id, session);
  const lock = reserveWsHandshake(parsed.href);
  let capture = null;
  let ruleId = null;
  let cleanup;
  const endHandshake = () => {
    if (cleanup) return cleanup;
    if (capture) endCapture(capture);
    cleanup = (async () => {
      try {
        if (ruleId !== null) {
          await extensionApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
        }
      } catch {
        wsBlockedUrls.add(parsed.href);
        console.error("[browsertunnel] failed to remove WebSocket header rule");
        if (wsSessions.has(id)) {
          sendToNative({ id, wsError: "Failed to remove WebSocket header rule." });
          wsSessions.delete(id);
          if (session.ws) closeBrowserSocket(session.ws);
        }
      } finally {
        lock.release();
      }
    })();
    return cleanup;
  };

  try {
    if (lock.previous) await lock.previous;
    const resetError = await sessionRulesReset;
    if (resetError || wsBlockedUrls.has(parsed.href)) throw new Error("Session rules are unavailable");
    if (session.cancelled) {
      await endHandshake();
      return;
    }
    const requestHeaders = webSocketRequestHeaders(headers);
    if (requestHeaders.length) {
      ruleId = nextCookieRuleId++;
      await extensionApi.declarativeNetRequest.updateSessionRules({
        addRules: [{
          id: ruleId,
          priority: 1,
          action: { type: "modifyHeaders", requestHeaders },
          condition: {
            regexFilter: exactUrlFilter(parsed.href),
            isUrlFilterCaseSensitive: true,
            initiatorDomains: [new URL(extensionApi.runtime.getURL("")).hostname],
            resourceTypes: ["websocket"],
          },
        }],
      });
    }
    await ensureWsDocument();
    if (session.cancelled) {
      await endHandshake();
      return;
    }
  } catch {
    await endHandshake();
    if (wsSessions.has(id)) {
      wsSessions.delete(id);
      sendToNative({ id, wsError: "Failed to prepare WebSocket handshake." });
    }
    return;
  }

  capture = beginCapture("GET", parsed.href);
  // Pass through subprotocols if the client sent one.
  const subprotocols = getHeader(headers, "sec-websocket-protocol");
  let ws;
  try {
    if (subprotocols) {
      // The header is a comma-separated list per RFC 6455. Pass it as
      // the second arg so the API picks one that the server supports.
      const list = subprotocols
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      ws = new OffscreenWebSocket(url, list.length > 0 ? list : undefined);
    } else {
      ws = new OffscreenWebSocket(url);
    }
  } catch (err) {
    endHandshake();
    wsSessions.delete(id);
    sendToNative({
      id,
      wsError: `Failed to construct WebSocket: ${err && err.message ? err.message : err}`,
    });
    return;
  }
  session.ws = ws;

  ws.binaryType = "arraybuffer"; // Keep binary and text event delivery in order.

  ws.onopen = () => {
    const setCookies = [...capture.cookies];
    endHandshake();
    // Report accepted. The native host writes the 101 to the client and
    // starts relaying bytes in both directions.
    //
    // Note: the browser WebSocket API doesn't expose the response
    // status code or headers to JS — they are part of the internal
    // browser pipeline that fetch() also uses. The browser will reject
    // non-101 handshakes by firing onerror before onopen ever fires,
    // so the absence of an "error" means a successful 101.
    const acceptedHeaders = ws.protocol ? { "sec-websocket-protocol": ws.protocol } : {};
    if (setCookies.length > 0) acceptedHeaders["set-cookie"] = setCookies;
    sendToNative({ id, wsAccepted: true, headers: acceptedHeaders });
  };

  ws.onmessage = (event) => {
    if (!wsSessions.has(id)) return;
    const data = event.data;
    let payload;
    let isBinary = false;
    if (data instanceof ArrayBuffer) {
      payload = uint8ArrayToBase64(new Uint8Array(data));
      isBinary = true;
    } else if (ArrayBuffer.isView(data)) {
      payload = uint8ArrayToBase64(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      isBinary = true;
    } else if (typeof Blob !== "undefined" && data instanceof Blob) {
      // Binary blob — read it and forward as base64.
      data
        .arrayBuffer()
        .then((buf) => {
          if (!wsSessions.has(id)) return;
          sendToNative({
            id,
            wsMessage: uint8ArrayToBase64(new Uint8Array(buf)),
            isBinary: true,
          });
        })
        .catch((err) => {
          console.error("[browsertunnel] ws blob read failed for", id, err);
        });
      return;
    } else {
      // String message.
      const text = String(data);
      payload = uint8ArrayToBase64(nativeEncoder.encode(text)); // UTF-8 safe
      isBinary = false;
    }
    sendToNative({ id, wsMessage: payload, isBinary });
  };

  ws.onerror = (event) => {
    endHandshake();
    // We can't read the actual error reason from the service-worker
    // side — browsers intentionally hide that. Report a generic
    // message; details are only visible in the chrome://extensions
    // service-worker console.
    const reason =
      (event && event.message) ||
      "WebSocket failed to connect (the upstream may be down, the URL may be wrong, or the host is unreachable through the configured proxy).";
    if (wsSessions.has(id)) {
      sendToNative({ id, wsError: reason });
      wsSessions.delete(id);
    }
  };

  ws.onclose = (event) => {
    endHandshake();
    if (wsSessions.has(id)) {
      const code = typeof event.code === "number" ? event.code : 1005;
      const reason = typeof event.reason === "string" ? event.reason : "";
      sendToNative({ id, wsClose: { code, reason } });
      wsSessions.delete(id);
    }
  };
}

// ---- Keep-alive -----------------------------------------------------------
const KEEP_ALIVE_ALARM = "browsertunnel-keep-alive";
extensionApi.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 1 });
extensionApi.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEP_ALIVE_ALARM) ensureConnected();
});
extensionApi.runtime.onStartup.addListener(ensureConnected);
extensionApi.runtime.onInstalled.addListener(ensureConnected);

// ---- Settings and popup ---------------------------------------------------
function isValidPort(value) {
  return Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function validTimeouts(value) {
  return value && typeof value === "object" &&
    Object.keys(value).length === Object.keys(DEFAULT_TIMEOUTS).length &&
    Object.keys(DEFAULT_TIMEOUTS).every((key) =>
      Number.isInteger(value[key]) && value[key] >= (key === "alarm" ? 30000 : 100) &&
      value[key] <= 3600000);
}

async function loadSettings() {
  const stored = (await extensionApi.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return {
    listening: typeof stored.listening === "boolean" ? stored.listening : DEFAULT_SETTINGS.listening,
    route: ROUTES.has(stored.route) ? stored.route : DEFAULT_SETTINGS.route,
    port: isValidPort(stored.port) ? stored.port : DEFAULT_SETTINGS.port,
    language: LANGUAGES.has(stored.language) ? stored.language : "fa",
    concurrency: Number.isInteger(stored.concurrency) && stored.concurrency >= 1 && stored.concurrency <= 64 ? stored.concurrency : 6,
    timeouts: validTimeouts(stored.timeouts) ? stored.timeouts : { ...DEFAULT_TIMEOUTS },
  };
}

const settingsReady = loadSettings().then((settings) => {
  operationalSettings = settings;
  extensionApi.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: settings.timeouts.alarm / 60000 });
});

function sendControl(message) {
  if (!port) return false;
  try {
    port.postMessage(message);
    return true;
  } catch (err) {
    console.error("[browsertunnel] control send failed:", err);
    return false;
  }
}

// Resolves with the host reply that carries the same id; times out so the popup never hangs.
function askHost(control, fields = {}, timeoutMs = operationalSettings.timeouts.hostControl) {
  if (!port) return Promise.resolve({ ok: false, error: "Chrome native host is not connected." });
  const id = `ctl-${nextRequestId++}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      resolve({ ok: false, error: "The native host did not reply." });
    }, timeoutMs);
    pendingRequests.set(id, { resolve, timer });
    if (!sendControl({ id, control, ...fields })) {
      clearTimeout(timer);
      pendingRequests.delete(id);
      resolve({ ok: false, error: "Could not send the request to the native host." });
    }
  });
}

function handleControlReply(message) {
  const entry = pendingRequests.get(message.id);
  if (entry) {
    clearTimeout(entry.timer);
    pendingRequests.delete(message.id);
    entry.resolve(message);
  } else if (message.ok === false) {
    hostError = message.error;
  }
  if (message.ok === true) hostError = null;
}

async function sendSettingsToHost() {
  const settings = await loadSettings();
  operationalSettings = settings;
  extensionApi.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: settings.timeouts.alarm / 60000 });
  sendControl({ control: "setSettings", ...settings });
}

async function currentState() {
  return { settings: await loadSettings(), timeoutDefaults: DEFAULT_TIMEOUTS, host: hostState, error: hostError, connected: port !== null };
}

async function handlePopupMessage(message) {
  if (message.type === "setSettings") {
    const next = await loadSettings();
    if (typeof message.listening === "boolean") next.listening = message.listening;
    if (ROUTES.has(message.route)) next.route = message.route;
    if (message.port !== undefined) {
      if (!isValidPort(message.port)) return { ...(await currentState()), error: "Port must be between 1024 and 65535." };
      next.port = message.port;
    }
    if (message.language !== undefined) {
      if (!LANGUAGES.has(message.language)) return { ...(await currentState()), error: "Unknown language." };
      next.language = message.language;
    }
    if (message.concurrency !== undefined) {
      if (!Number.isInteger(message.concurrency) || message.concurrency < 1 || message.concurrency > 64) return { ...(await currentState()), error: "Concurrency must be between 1 and 64." };
      next.concurrency = message.concurrency;
    }
    if (message.timeouts !== undefined) {
      if (!validTimeouts(message.timeouts)) return { ...(await currentState()), error: "Invalid timeout settings." };
      next.timeouts = { ...message.timeouts };
    }
    if (message.language !== undefined && Object.keys(message).every((key) => key === "type" || key === "language")) {
      await extensionApi.storage.local.set({ [SETTINGS_KEY]: next });
      return currentState();
    }
    const reply = await askHost("setSettings", next);
    if (!reply.ok) return { ...(await currentState()), error: reply.error };
    await extensionApi.storage.local.set({ [SETTINGS_KEY]: next });
    operationalSettings = next;
    extensionApi.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: next.timeouts.alarm / 60000 });
    drainFetchQueue();
    hostState = reply.state || hostState;
    hostError = null;
  } else if (message.type === "getMonitor") {
    const reply = await askHost("getMonitor");
    return reply.ok ? { monitor: reply.monitor } : { error: reply.error };
  } else if (message.type === "listPorts") {
    const reply = await askHost("listPorts");
    return reply.ok ? { busy: reply.busy, current: reply.current } : { error: reply.error };
  } else if (message.type === "checkPort") {
    if (!isValidPort(message.port)) return { error: "Port must be between 1024 and 65535." };
    const reply = await askHost("checkPort", { port: message.port });
    return reply.ok ? { port: reply.port, free: reply.free, ours: reply.ours } : { error: reply.error };
  } else if (message.type === "openLog") {
    if (!LOG_NAMES.has(message.name)) return { error: "Unknown log." };
    const reply = await askHost("openLog", { name: message.name });
    if (!reply.ok) return { ...(await currentState()), error: reply.error };
  } else if (message.type !== "getState") {
    return { error: "Unknown message." };
  }
  return currentState();
}

let settingsChanges = Promise.resolve();
extensionApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const request = message || {};
  const result = request.type === "setSettings"
    ? settingsChanges.then(() => handlePopupMessage(request))
    : handlePopupMessage(request);
  if (request.type === "setSettings") settingsChanges = result.then(() => undefined, () => undefined);
  result.then(sendResponse, (err) => sendResponse({ error: String(err) }));
  return true;
});

// ---- Native messaging connection ----------------------------------------
async function ensureConnected() {
  await settingsReady;
  if (port) return;
  if (connectInFlight) return;

  connectInFlight = true;
  try {
    // Session storage is diagnostic, not proof this worker owns a live port.
    connect();
  } finally {
    connectInFlight = false;
  }
}

function connect() {
  try {
    port = extensionApi.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    console.error("[browsertunnel] connectNative threw:", err);
    port = null;
    return;
  }

  extensionApi.storage.session.set({ [SESSION_KEY_CONNECTED]: true });
  port.onMessage.addListener(handleNativeMessage);
  port.onDisconnect.addListener(() => {
    const err = extensionApi.runtime.lastError;
    console.warn(
      "[browsertunnel] native port disconnected",
      err ? err.message : ""
    );
    port = null;
    hostState = null;
    extensionApi.storage.session.set({ [SESSION_KEY_CONNECTED]: false });
    setTimeout(ensureConnected, operationalSettings.timeouts.reconnect);
  });

  console.log("[browsertunnel] connected to native host:", NATIVE_HOST_NAME);
  flushPendingResponses();
  sendSettingsToHost();
}

function flushPendingResponses() {
  if (pendingResponses.length === 0 && pendingFailures.size === 0) return;
  console.log(
    `[browsertunnel] flushing ${pendingResponses.length} buffered response(s) after reconnect`
  );
  const toSend = pendingResponses.splice(0, pendingResponses.length);
  for (const [id, error] of pendingFailures) toSend.push({ id, stream: "error", error });
  pendingFailures.clear();
  for (const message of toSend) sendToNative(message);
}

// ---- Message handling -----------------------------------------------------
async function handleNativeMessage(message) {
  if (!message || typeof message !== "object") {
    console.warn("[browsertunnel] ignoring malformed message:", message);
    return;
  }

  if (message.control === "state") {
    hostState = message.state;
    return;
  }
  if (message.control === "reply") {
    handleControlReply(message);
    return;
  }

  if (Object.prototype.hasOwnProperty.call(message, "chunkId")) {
    const complete = incomingReassembler.handle(message);
    if (complete !== null) return handleNativeMessage(complete);
    return;
  }

  const { id, ping, url, method, headers, body } = message;

  if (ping) {
    sendToNative({ id, pong: true, time: Date.now() });
    return;
  }

  // ---- WebSocket control plane ------------------------------------------
  //
  // A live WebSocket session is identified by the relay id. The native
  // host sends three kinds of follow-up messages for an open session:
  //   { id, wsSend: { payload, isBinary, kind } }   — client→server frame
  //   { id, wsClose: { code, reason } }             — client closed
  //
  // We route them to the live WebSocket stored in wsSessions[id].
  if (id && message.wsSend && wsSessions.has(id)) {
    const session = wsSessions.get(id);
    const { payload, isBinary, kind } = message.wsSend;
    const bytes = base64ToUint8Array(payload || "");
    if (session.ws && session.ws.readyState === WebSocket.OPEN) {
      try {
        // The host answers control pings locally. Never turn them into data.
        if (kind !== "ping" && kind !== "pong") {
          session.ws.send(isBinary ? bytes : new TextDecoder().decode(bytes));
        }
      } catch (err) {
        console.error("[browsertunnel] ws send failed for", id, err);
      }
    }
    return;
  }

  if (id && message.wsClose && wsSessions.has(id)) {
    const session = wsSessions.get(id);
    const { code, reason } = message.wsClose || {};
    try {
      if (session.ws && (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING)) {
        closeBrowserSocket(session.ws, { code, reason });
      } else if (!session.ws) {
        session.cancelled = true;
        wsSessions.delete(id);
      }
    } catch (err) {
      console.error("[browsertunnel] ws close failed for", id, err);
    }
    return;
  }

  if (id && (message.wsSend || message.wsClose)) return;

  if (id && message.flow) {
    handleFlowControl(id, message.flow);
    return;
  }

  if (!url) {
    sendToNative({ id, error: "Missing 'url' in request message." });
    return;
  }

  // ---- WebSocket handshake ---------------------------------------------
  //
  // The native host has seen a client HTTP Upgrade: websocket. It asks
  // us to open a real WebSocket to the upstream server (which is the
  // only path that will pick up the user's VPN/proxy extension in
  // Chrome). The handshake response code + headers we observe are
  // forwarded back to the host, which writes the 101 to the client.
  if (message.kind === "ws-open") {
    handleWebSocketOpen(message);
    return;
  }

  const receivedAt = Date.now();
  let requestType = getRequestType(message);
  const timeouts = { ...operationalSettings.timeouts };
  const policies = {
    normal: { headersMs: timeouts.normalHeaders, firstChunkMs: timeouts.normalFirst, idleMs: timeouts.normalIdle },
    stream: { headersMs: timeouts.streamHeaders, firstChunkMs: timeouts.streamFirst, idleMs: timeouts.streamIdle },
  };

  // Progress messages carry the active deadline to the native watchdog. They
  // are sent only on phase changes, not as heartbeats that could hide a stall.
  sendToNative({ id, progress: "queued", requestType, timeoutMs: timeouts.queue });

  runWithConcurrencyLimit(async (releaseSlot) => {
    let fetchStartedAt = Date.now();
    const queueMs = fetchStartedAt - receivedAt;
    let policy = policies[requestType];
    let headersMs = null;
    const controller = new AbortController();
    const flow = { paused: false, cancelled: false, wake: null, controller };
    activeResponses.set(id, flow);
    let timeoutHandle = null;
    let timeoutMs = policy.headersMs;
    let timeoutPhase = "waiting for response headers";
    let streamStarted = false;
    let capture = null;
    let cookieRule = null;

    function armTimeout(ms, phase) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      timeoutMs = ms;
      timeoutPhase = phase;
      timeoutHandle = setTimeout(() => controller.abort(), ms);
    }

    try {
      // Redirects stay on "follow": redirect "manual" returns an opaqueredirect that hides Location.
      const fetchOptions = {
        method: method || "GET",
        headers: withoutHeader(headers, "cookie"),
        signal: controller.signal,
      };

      if (body) fetchOptions.body = base64ToUint8Array(body);

      // Waiting on another request's cookie rule is not response time, so the budget starts after it.
      const cookie = getHeader(headers, "cookie");
      if (cookie) cookieRule = await acquireCookieRule(url, cookie, "xmlhttprequest");
      // The response-header budget starts when this fetch starts, so time in
      // the queue cannot consume the stream's larger startup allowance.
      fetchStartedAt = Date.now();
      armTimeout(policy.headersMs, "waiting for response headers");
      sendToNative({
        id, progress: "fetching", requestType, timeoutMs: policy.headersMs, queueMs,
      });
      capture = beginCapture(fetchOptions.method, new URL(url).href);
      let response;
      try {
        response = await fetch(url, fetchOptions);
      } finally {
        if (cookieRule) await releaseCookieRule(cookieRule);
      }
      headersMs = Date.now() - fetchStartedAt;
      releaseSlot();
      const setCookies = await collectSetCookies(capture, timeouts.cookieCapture);

      const responseHeaders = {};
      for (const [key, value] of response.headers.entries()) {
        responseHeaders[key] = value;
      }
      if (setCookies.length > 0) responseHeaders["set-cookie"] = setCookies;

      // Servers may reveal a stream only in their response. This upgrades body
      // timeouts; only request-side hints can extend the earlier header wait.
      if (isStreamingContentType(getHeader(responseHeaders, "content-type"))) {
        requestType = "stream";
        policy = policies.stream;
      }

      // Headers can arrive before the model generates its first output. Give
      // that first body chunk its own startup allowance, then use idleMs.
      armTimeout(policy.firstChunkMs, "waiting for first response chunk");
      streamStarted = true;
      sendToNative({
        id,
        stream: "start",
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
        requestType,
        timeoutMs: policy.firstChunkMs,
        queueMs,
        headersMs,
      });

      // A response with no body (HEAD/204/etc.) is complete immediately.
      if (!response.body) {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        sendToNative({ id, stream: "end" });
        return;
      }

      const reader = response.body.getReader();

      while (true) {
        if (flow.paused) {
          // Client backpressure is not server silence, so the body deadline is suspended.
          if (timeoutHandle) clearTimeout(timeoutHandle);
          while (flow.paused && !flow.cancelled) await waitForFlowChange(flow);
          if (flow.cancelled) return;
          armTimeout(policy.idleMs, "waiting for next response chunk");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (flow.cancelled) return;

        if (value && value.byteLength > 0) {
          armTimeout(policy.idleMs, "waiting for next response chunk");
          // Forward each browser response chunk immediately instead of first
          // buffering the entire response into response.arrayBuffer().
          sendToNative({
            id,
            stream: "data",
            body: uint8ArrayToBase64(value),
            timeoutMs: policy.idleMs,
          });
        }
      }

      if (timeoutHandle) clearTimeout(timeoutHandle);
      sendToNative({ id, stream: "end" });
    } catch (err) {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (flow.cancelled) return;

      const aborted =
        controller.signal.aborted || (err && err.name === "AbortError");
      const timing = `type=${requestType}; queueMs=${queueMs}; ` +
        `headersMs=${headersMs === null ? "pending" : headersMs}; ` +
        `fetchMs=${Date.now() - fetchStartedAt}`;
      const errorMessage = aborted
        ? `Extension fetch timed out: ${timeoutPhase} (limitMs=${timeoutMs}; ${timing}).`
        : `${err && err.message
          ? err.message
          : String(err)} (${timing})`;

      console.error("[browsertunnel] fetch failed for", url, errorMessage);

      if (streamStarted) {
        sendToNative({ id, stream: "error", error: errorMessage });
      } else {
        sendToNative({ id, error: errorMessage });
      }
    } finally {
      activeResponses.delete(id);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (capture) endCapture(capture);
    }
  }, () => {
    sendToNative({
      id,
      error: `Request timed out while waiting in extension fetch queue ` +
        `(type=${requestType}; limitMs=${timeouts.queue}; queueMs=${Date.now() - receivedAt}).`,
    });
  }, timeouts.queue);
}

function handleFlowControl(id, action) {
  const flow = activeResponses.get(id);
  if (!flow) return;
  if (action === "pause") flow.paused = true;
  else if (action === "resume") flow.paused = false;
  else if (action === "cancel") {
    flow.cancelled = true;
    flow.paused = false;
    flow.controller.abort();
  } else return;
  const wake = flow.wake;
  flow.wake = null;
  if (wake) wake();
}

function waitForFlowChange(flow) {
  return new Promise((resolve) => { flow.wake = resolve; });
}

function bufferPendingMessage(message) {
  if (pendingFailures.has(message.id)) return;
  pendingResponses.push(message);
  while (pendingResponses.length > MAX_PENDING_RESPONSES) {
    failOfflineResponse(pendingResponses[0].id);
  }
}

// Dropping one message would hand the client a silently incomplete body, so the whole response fails.
function failOfflineResponse(id) {
  for (let i = pendingResponses.length - 1; i >= 0; i--) {
    if (pendingResponses[i].id === id) pendingResponses.splice(i, 1);
  }
  pendingFailures.set(id, "Response failed: native port was disconnected and the extension buffer was full.");
  console.error("[browsertunnel] pending response buffer full, failing request:", id);
  handleFlowControl(id, "cancel");
}

function sendToNative(message) {
  if (!port) {
    console.warn(
      "[browsertunnel] native port not connected, buffering response:",
      message.id
    );
    bufferPendingMessage(message);
    ensureConnected();
    return;
  }

  try {
    for (const part of splitNativeMessage(message, "ext", nativeByteLength)) port.postMessage(part);
  } catch (err) {
    console.error("[browsertunnel] native send failed:", err);
    // Keep retry buffering bounded by the same individual-message budget.
    if (nativeByteLength(JSON.stringify(message)) <= MAX_MESSAGE_BYTES) bufferPendingMessage(message);
  }
}

// ---- base64 <-> Uint8Array helpers ---------------------------------------
function uint8ArrayToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

ensureConnected();
