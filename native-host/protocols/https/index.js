// CONNECT TLS termination with bounded HTTP/1 request framing and WSS routing.
const tls = require("tls");
const { EventEmitter } = require("events");
const { getCertificateForHost } = require("./tls-mitm");
const wsProtocol = require("../ws");
const { logFailedRequest } = require("../../failure-logger");
const { isCorsPreflight, buildCorsPreflightHeaders, applyCorsResponseHeaders } = require("../../core/cors");
const { applyBackpressure } = require("../../core/backpressure");
const { serializeHeaders } = require("../../core/headers");
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const KEEP_ALIVE_IDLE_MS = 60_000;

function parseAuthority(value) {
  // CONNECT uses authority-form, not an arbitrary URL or path.
  if (!/^(?:\[[0-9a-f:.]+\]|[^\s:/?#@]+):\d+$/i.test(value || "")) throw new Error("Invalid CONNECT authority");
  const target = new URL(`https://${value}`);
  const port = Number(value.slice(value.lastIndexOf(":") + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid CONNECT port");
  return { hostname: target.hostname.replace(/^\[|\]$/g, ""), authority: target.host };
}

function attach(server, options) {
  const { relayToExtension } = options;
  // A caller that owns the upgrade emitter (dispatcher) attaches ws to it itself.
  const upgrades = options.upgrades || new EventEmitter();
  if (!options.upgrades && options.relayWsOpen) wsProtocol.attach(upgrades, options);
  server.on("connect", (req, clientSocket, head) => {
    let target, cert;
    try {
      target = parseAuthority(req.url);
    } catch {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    try { cert = getCertificateForHost(target.hostname); }
    catch (err) {
      console.error("[protocols/https] certificate generation failed:", err.message);
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    // CONNECT head is encrypted TLS input, not decrypted HTTP data.
    if (head && head.length) clientSocket.unshift(head);
    let tlsSocket;
    try { tlsSocket = new tls.TLSSocket(clientSocket, { isServer: true, key: cert.keyPem, cert: cert.certPem }); }
    catch { clientSocket.destroy(); return; }
    const state = { phase: "handshake" };
    tlsSocket.on("secure", () => { state.phase = "idle"; });
    tlsSocket.on("error", err => {
      logFailedRequest({ source: "tls-socket", url: `https://${target.authority}`,
        reason: err.message, phase: state.phase });
    });
    handleDecryptedHttpStream(tlsSocket, target.authority, clientSocket, relayToExtension, state, upgrades, options.getTimeouts);
  });
}

// Returns null for incomplete data, or a decoded body and consumed byte count.
// Trailers are consumed but not forwarded as regular request headers.
function readChunked(buffer, offset) {
  const parts = []; let size = 0;
  for (;;) {
    const lineEnd = buffer.indexOf("\r\n", offset);
    if (lineEnd === -1) {
      if (buffer.length - offset > MAX_HEADER_BYTES) throw new Error("Chunk size line too long");
      return null;
    }
    if (lineEnd - offset > MAX_HEADER_BYTES) throw new Error("Chunk size line too long");
    const line = buffer.subarray(offset, lineEnd).toString("latin1");
    if (!/^[0-9a-f]+(?:;[^\r\n]*)?$/i.test(line)) throw new Error("Invalid chunk size");
    const length = Number.parseInt(line.split(";", 1)[0], 16);
    if (!Number.isSafeInteger(length) || size + length > MAX_BODY_BYTES) throw new Error("Request body exceeds limit");
    offset = lineEnd + 2;
    if (length === 0) {
      const trailerStart = offset;
      for (;;) {
        const end = buffer.indexOf("\r\n", offset);
        if (end === -1) {
          if (buffer.length - trailerStart > MAX_HEADER_BYTES) throw new Error("Trailers too large");
          return null;
        }
        if (end - trailerStart > MAX_HEADER_BYTES) throw new Error("Trailers too large");
        if (end === offset) return { bodyBuffer: Buffer.concat(parts, size), consumed: end + 2 };
        const trailer = buffer.subarray(offset, end).toString("latin1");
        if (!/^[!#$%&'*+.^_`|~0-9a-z-]+:[\t\x20-\x7e\x80-\xff]*$/i.test(trailer)) throw new Error("Invalid trailer");
        offset = end + 2;
      }
    }
    if (buffer.length < offset + length + 2) return null;
    if (buffer.toString("latin1", offset + length, offset + length + 2) !== "\r\n") throw new Error("Invalid chunk terminator");
    parts.push(buffer.subarray(offset, offset + length)); size += length;
    offset += length + 2;
  }
}

function parseRequest(buffer) {
  const headerEnd = buffer.indexOf("\r\n\r\n");
  if (headerEnd === -1) {
    if (buffer.length > MAX_HEADER_BYTES) throw new Error("Request headers too large");
    return null;
  }
  if (headerEnd > MAX_HEADER_BYTES) throw new Error("Request headers too large");
  const lines = buffer.subarray(0, headerEnd).toString("latin1").split("\r\n");
  const match = /^([!#$%&'*+.^_`|~0-9a-z-]+) ([^\x00-\x20\x7f]+) HTTP\/(1\.[01])$/i.exec(lines.shift());
  if (!match) throw new Error("Malformed HTTP request line");
  const headers = Object.create(null);
  for (const line of lines) {
    const field = /^([!#$%&'*+.^_`|~0-9a-z-]+):([\t\x20-\x7e\x80-\xff]*)$/i.exec(line);
    if (!field) throw new Error("Malformed HTTP header");
    const name = field[1].toLowerCase(), value = field[2].trim();
    if (headers[name] !== undefined && ["content-length", "transfer-encoding", "host"].includes(name)) throw new Error("Duplicate framing/authority header");
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  const transfer = headers["transfer-encoding"], lengthText = headers["content-length"];
  if (transfer !== undefined && (transfer.toLowerCase() !== "chunked" || lengthText !== undefined)) throw new Error("Unsupported or ambiguous transfer framing");
  if (lengthText !== undefined && !/^\d+$/.test(lengthText)) throw new Error("Invalid Content-Length");
  const length = Number(lengthText || 0), bodyStart = headerEnd + 4;
  if (!Number.isSafeInteger(length) || length > MAX_BODY_BYTES) throw new Error("Request body exceeds limit");
  let parsed;
  if (transfer) parsed = readChunked(buffer, bodyStart);
  else if (buffer.length >= bodyStart + length) parsed = { bodyBuffer: buffer.subarray(bodyStart, bodyStart + length), consumed: bodyStart + length };
  if (!parsed) return { waiting: true, expectContinue: (headers.expect || "").toLowerCase() === "100-continue" };
  return { method: match[1], path: match[2], version: match[3], headers, ...parsed };
}

function wantsKeepAlive(version, headers) {
  const tokens = String(headers.connection || "").toLowerCase().split(",").map((token) => token.trim());
  if (tokens.includes("close")) return false;
  return version === "1.1" || tokens.includes("keep-alive");
}

// Requests on one TLS connection run sequentially. Bytes received during a response
// wait in `buffer` and are parsed only after that response completes.
function handleDecryptedHttpStream(socket, authority, clientSocket, relayToExtension, tlsState, upgrades, getTimeouts) {
  const keepAliveMs = getTimeouts ? getTimeouts().keepAlive : KEEP_ALIVE_IDLE_MS;
  let buffer = Buffer.alloc(0), busy = false, closing = false, continued = false;
  const clientOrigin = `${clientSocket.remoteAddress}:${clientSocket.remotePort}`;
  const expectedOrigin = new URL(`https://${authority}`).origin;

  function closeSocket() {
    if (!socket.destroyed && !socket.writableEnded) socket.end();
  }

  function fail(err) {
    closing = true; buffer = Buffer.alloc(0); socket.removeListener("data", onData);
    logFailedRequest({ source: "https-request", url: `https://${authority}`, reason: err.message, phase: "request" });
    if (busy) socket.destroy();
    else if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  }

  function completeRequest(state) {
    if (state.done) return;
    state.done = true;
    if (state.onClose) socket.removeListener("close", state.onClose);
    busy = false;
    if (!state.keepAlive || closing || socket.destroyed) { closeSocket(); return; }
    tlsState.phase = "idle";
    socket.setTimeout(keepAliveMs);
    processBuffer();
  }

  function dispatch({ method, path, version, headers, bodyBuffer }) {
    const target = new URL(path === "*" ? "/" : path, `https://${authority}`);
    if (target.origin !== expectedOrigin || target.username || target.password || target.hash) throw new Error("Request target differs from CONNECT authority");
    const url = target.href;
    tlsState.phase = "request";
    socket.setTimeout(0);
    if (String(headers.upgrade || "").toLowerCase() === "websocket") {
      if (!upgrades || !upgrades.listenerCount("upgrade")) throw new Error("WebSocket relay unavailable");
      const head = buffer; buffer = Buffer.alloc(0);
      closing = true; socket.removeListener("data", onData);
      upgrades.emit("upgrade", { method, url: target.pathname + target.search, headers, socket,
        tunnelAuthority: authority }, socket, head);
      return;
    }
    busy = true;
    const keepAlive = wantsKeepAlive(version, headers);
    const context = { method, url, origin: clientOrigin, requestHeaders: headers };
    if (isCorsPreflight(url, method, headers)) {
      const fields = { ...buildCorsPreflightHeaders(headers), connection: keepAlive ? "keep-alive" : "close" };
      socket.write(`HTTP/1.1 204 No Content\r\n${Object.entries(fields).map(([k,v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      completeRequest({ keepAlive, done: false });
      return;
    }
    const state = { keepAlive, done: false, started: false, ended: false, noBody: false, flow: null, onClose: null };
    state.onClose = () => { if (state.flow) state.flow.cancel(); };
    socket.once("close", state.onClose);
    Promise.resolve(relayToExtension({ url, method, headers, bodyBuffer,
      onResponseStart(start, flow) { state.started = true; state.flow = flow; writeTlsStreamStart(socket, start, context, state); },
      onResponseChunk(chunk, flow) { writeTlsStreamChunk(socket, chunk, state, flow); },
      onResponseEnd() { finishTlsStream(socket, state); },
    })).then(result => {
      if (!state.started && !result.streamed) writeTlsResult(socket, result, context, state);
      completeRequest(state);
    }).catch(err => {
      logFailedRequest({ source: "proxy-server", method, url, reason: err.message, phase: "request" });
      // A truncated chunked body must close the connection so the client sees the cut.
      if (state.started) state.keepAlive = false;
      else writeTlsResult(socket, { error: err.message, alreadyLogged: true }, context, state);
      completeRequest(state);
    });
  }

  function processBuffer() {
    try {
      while (!busy && !closing && buffer.length > 0) {
        const request = parseRequest(buffer);
        if (!request) return;
        if (request.waiting) {
          if (request.expectContinue && !continued) { continued = true; socket.write("HTTP/1.1 100 Continue\r\n\r\n"); }
          return;
        }
        buffer = Buffer.from(buffer.subarray(request.consumed));
        continued = false;
        dispatch(request);
      }
    } catch (err) { fail(err); }
  }

  function onData(chunk) {
    if (buffer.length + chunk.length > MAX_BODY_BYTES + MAX_HEADER_BYTES) return fail(new Error("Request wire size exceeds limit"));
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  }

  socket.on("data", onData);
  socket.on("timeout", () => { if (!busy) closeSocket(); });
}

function responseHasNoBody(method, status) {
  if (String(method || "").toUpperCase() === "HEAD") return true;
  if (status >= 100 && status < 200) return true;
  return status === 204 || status === 304;
}

function sanitizeHeaders(headers, context) {
  const result = { ...(headers || {}) };
  delete result["content-length"];
  delete result["content-encoding"]; // browser fetch already decoded it
  delete result["transfer-encoding"];
  delete result["connection"];
  applyCorsResponseHeaders(result, context);
  return result;
}

function logHttpStatus(result, context) {
  if (result.status >= 400) {
    logFailedRequest({
      source: "http-status",
      id: result.id,
      method: context.method,
      url: context.url,
      origin: context.origin,
      status: result.status,
      reason: result.statusText,
      phase: "request",
    });
  }
}

function writeTlsStreamStart(tlsSocket, start, context, state) {
  logHttpStatus(start, context);

  const status = start.status || 502;
  const headers = sanitizeHeaders(start.headers, context);
  state.noBody = responseHasNoBody(context.method, status);

  if (!state.noBody) {
    headers["transfer-encoding"] = "chunked";
  }
  headers["connection"] = state.keepAlive ? "keep-alive" : "close";

  const statusLine = `HTTP/1.1 ${status} ${start.statusText || ""}`.trimEnd();
  const headerLines = serializeHeaders(headers);

  tlsSocket.write(`${statusLine}\r\n${headerLines}\r\n\r\n`);
}

function writeTlsStreamChunk(tlsSocket, chunk, state, flow) {
  if (
    state.ended ||
    state.noBody ||
    tlsSocket.destroyed ||
    !chunk ||
    chunk.length === 0
  ) {
    return;
  }

  tlsSocket.write(`${chunk.length.toString(16)}\r\n`);
  tlsSocket.write(chunk);
  applyBackpressure(tlsSocket, flow, tlsSocket.write("\r\n"));
}

// The caller completes the request and closes the socket when keep-alive is off.
function finishTlsStream(tlsSocket, state) {
  if (state.ended || tlsSocket.destroyed) return;
  state.ended = true;

  if (!state.noBody) tlsSocket.write("0\r\n\r\n");
}

// Backward compatibility with the original single-message response format.
function writeTlsResult(tlsSocket, result, context, state) {
  if (result.error) {
    state.keepAlive = false;
    if (!result.alreadyLogged) {
      logFailedRequest({
        source: "extension",
        id: result.id,
        method: context.method,
        url: context.url,
        phase: "request",
        origin: context.origin,
        reason: result.error,
      });
    }

    const body = `Extension fetch failed: ${result.error}\n`;
    tlsSocket.write(
      `HTTP/1.1 502 Bad Gateway\r\nContent-Length: ${Buffer.byteLength(
        body
      )}\r\nConnection: close\r\n\r\n${body}`
    );
    return;
  }

  logHttpStatus(result, context);

  const status = result.status || 502;
  const noBody = responseHasNoBody(context.method, status);
  const responseBody = result.body
    ? Buffer.from(result.body, "base64")
    : Buffer.alloc(0);
  const headers = sanitizeHeaders(result.headers, context);
  if (!noBody) headers["content-length"] = String(responseBody.length);
  headers["connection"] = state.keepAlive ? "keep-alive" : "close";

  const statusLine = `HTTP/1.1 ${status} ${
    result.statusText || ""
  }`.trimEnd();
  const headerLines = serializeHeaders(headers);

  tlsSocket.write(`${statusLine}\r\n${headerLines}\r\n\r\n`);
  if (!noBody) tlsSocket.write(responseBody);
}

module.exports = {
  attach,
  handleDecryptedHttpStream,
  parseAuthority,
  getCertificateForHost,
};
