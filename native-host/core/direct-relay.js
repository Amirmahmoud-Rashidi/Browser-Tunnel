// core/direct-relay.js — sends requests from the native host itself, without Chrome.
const http = require("http");
const https = require("https");
const net = require("net");
const tls = require("tls");
const { stripHopByHop } = require("./headers");

const IDLE_TIMEOUT_MS = 60_000;
const WS_DROPPED_HEADERS = new Set(["host", "proxy-connection", "proxy-authorization", "proxy-authenticate", "content-length"]);

// Same contract as relay.relayToExtension. Redirects are returned to the client unchanged.
function relayDirect({ url, method, headers, bodyBuffer, onResponseStart, onResponseChunk, onResponseEnd, idleTimeoutMs = IDLE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const outgoing = { ...stripHopByHop(headers), "accept-encoding": "identity" };
    if (bodyBuffer && bodyBuffer.length > 0) outgoing["content-length"] = String(bodyBuffer.length);
    const transport = target.protocol === "https:" ? https : http;
    let cancelled = false;
    const fail = (err) => (cancelled ? resolve({ streamed: true, cancelled: true }) : reject(err));

    const req = transport.request(target, { method: method || "GET", headers: outgoing }, (res) => {
      const flow = {
        pause: () => { res.pause(); return true; },
        resume: () => res.resume(),
        cancel: () => { cancelled = true; req.destroy(); },
      };
      onResponseStart({ status: res.statusCode, statusText: res.statusMessage, headers: res.headers }, flow);
      res.on("data", (chunk) => onResponseChunk(chunk, flow));
      res.on("end", () => { onResponseEnd(); resolve({ streamed: true }); });
      res.on("error", fail);
      res.on("close", () => { if (!res.complete) fail(new Error("Upstream closed the response early.")); });
    });
    req.setTimeout(idleTimeoutMs, () => req.destroy(new Error(`Direct request idle for ${idleTimeoutMs}ms.`)));
    req.on("error", fail);
    req.end(bodyBuffer && bodyBuffer.length > 0 ? bodyBuffer : undefined);
  });
}

// After the client's handshake is forwarded, frames pass through unchanged in both directions.
function relayDirectUpgrade(targetUrl, req, clientSocket, head, { onError = () => {} } = {}) {
  const target = new URL(targetUrl);
  const secure = target.protocol === "wss:";
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const port = Number(target.port) || (secure ? 443 : 80);
  const upstream = secure
    ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
    : net.connect({ host, port });

  upstream.once(secure ? "secureConnect" : "connect", () => {
    const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`];
    for (const [name, value] of Object.entries(req.headers)) {
      if (WS_DROPPED_HEADERS.has(name.toLowerCase())) continue;
      for (const item of [].concat(value)) lines.push(`${name}: ${item}`);
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head && head.length > 0) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });
  upstream.on("error", (err) => {
    onError(err);
    clientSocket.destroy();
  });
  upstream.on("close", () => clientSocket.destroy());
  clientSocket.on("error", () => upstream.destroy());
  clientSocket.on("close", () => upstream.destroy());
}

module.exports = { relayDirect, relayDirectUpgrade };
