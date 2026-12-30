// core/dispatcher.js — the single entry point clients connect to.
//
// This module owns the listening socket and the port-retry/backoff
// housekeeping, and multiplexes incoming connections:
//   1. Accept incoming TCP connection on the outer net.Server.
//   2. Sniff initial bytes via core/sniffer:
//      - SOCKS5 (0x05): routed to protocols/socks5/
//      - HTTP / HTTPS CONNECT / WebSockets: unshifted and emitted to internal http.Server
//   3. Hand it to the matching protocol module in protocols/<name>/.
//
// Adding support for a new request type later means adding a new
// protocols/<name>/ folder and registering it below — this file and
// everything in extension/ stay untouched.

const net = require("net");
const http = require("http");
const { EventEmitter } = require("events");
const { createRelay } = require("./relay");
const { sniff } = require("./sniffer");
const httpProtocol = require("../protocols/http");
const httpsProtocol = require("../protocols/https");
const wsProtocol = require("../protocols/ws");
const socks5Protocol = require("../protocols/socks5");
const { relayDirect } = require("./direct-relay");
const { DEFAULT_TIMEOUTS, validTimeouts } = require("./settings");

/**
 * @param {object} opts
 * @param {number} opts.port - local port to listen on
 * @param {(job: object) => void} opts.sendToExtension - called with
 *        {id, url, method, headers, body} to forward to the extension.
 * @param {"chrome"|"direct"} [opts.route] - "direct" connects from the host instead of Chrome.
 * @param {(state: object) => void} [opts.onStateChange]
 * @returns {{ server: net.Server, handleExtensionResponse: (msg: object) => void, listen: () => void, close: () => void, setRoute: (mode: string) => void, setPort: (port: number) => void, getState: () => object }}
 */
function createDispatcher({ port, sendToExtension, route = "chrome", onStateChange = () => {} }) {
  let timeouts = { ...DEFAULT_TIMEOUTS };
  const getTimeouts = () => timeouts;
  const {
    relayToExtension: relayViaChrome,
    relayWsOpen,
    relayWsMessage,
    relayWsControl,
    onWsInbound,
    handleExtensionResponse,
  } = createRelay({ sendToExtension, getTimeouts });
  let routeMode = route;
  let currentPort = port;
  const requests = new Map();
  let nextMonitorId = 0;
  const relayToExtension = (options) => {
    const route = routeMode;
    const id = ++nextMonitorId;
    let host = "";
    try { host = new URL(options.url).host; } catch { host = ""; }
    const item = { method: options.method || "GET", host, route, phase: route === "direct" ? "fetching" : "bridge", startedAt: Date.now() };
    requests.set(id, item);
    const wrapped = {
      ...options,
      idleTimeoutMs: timeouts.directIdle,
      onPhase: (phase) => { item.phase = phase; },
      onResponseStart: (...args) => { item.phase = "first-chunk"; return options.onResponseStart(...args); },
      onResponseChunk: (...args) => { item.phase = "body"; return options.onResponseChunk(...args); },
    };
    try {
      return Promise.resolve(route === "direct" ? relayDirect(wrapped) : relayViaChrome(wrapped))
        .finally(() => requests.delete(id));
    } catch (error) {
      requests.delete(id);
      throw error;
    }
  };
  const isDirect = () => routeMode === "direct";

  // WebSocket client sockets, keyed by the relay id. protocols/ws
  // registers itself in this map after a successful 101, so inbound
  // extension→client frames (and closes) can be routed to the right
  // socket. protocols/ws reads/writes it via the helpers it exports.
  const wsClientTargets = new Map();
  const upgrades = new EventEmitter();

  // Internal http.Server for handling standard HTTP, HTTPS CONNECT,
  // and WebSocket upgrade events without owning the TCP port directly.
  const httpServer = http.createServer();

  httpProtocol.attach(httpServer, { relayToExtension });
  httpsProtocol.attach(httpServer, {
    relayToExtension,
    relayWsOpen,
    relayWsMessage,
    relayWsControl,
    wsTargets: wsClientTargets,
    upgrades,
    getTimeouts,
  });
  const wsOptions = { relayWsOpen, relayWsMessage, relayWsControl, wsTargets: wsClientTargets, isDirect };
  wsProtocol.attach(httpServer, wsOptions);
  // One upgrade emitter serves both CONNECT (TLS) and SOCKS5 tunnels.
  wsProtocol.attach(upgrades, wsOptions);

  const getCertificateForHost =
    httpsProtocol.getCertificateForHost ||
    require("../protocols/https/tls-mitm").getCertificateForHost;
  const handleDecryptedHttpStream = httpsProtocol.handleDecryptedHttpStream;

  // Outer TCP server multiplexes connections between SOCKS5 and HTTP protocols.
  const server = net.createServer((socket) => {
    sniff(socket, {
      timeoutMs: timeouts.sniff,
      onSocks5: (sock, chunk) => {
        socks5Protocol.handleConnection(sock, chunk, {
          relayToExtension,
          getCertificateForHost,
          handleDecryptedHttpStream,
          wsClientTargets,
          upgrades,
          getTimeouts,
        });
      },
      onHttp: (sock) => {
        httpServer.emit("connection", sock);
      },
    });
  });

  const sockets = new Set();
  let closedReceived = 0;
  let closedSent = 0;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      if (!sockets.delete(socket)) return;
      closedReceived += socket.bytesRead;
      closedSent += socket.bytesWritten;
    });
  });

  function getMonitor() {
    let sent = closedReceived, received = closedSent;
    for (const socket of sockets) {
      sent += socket.bytesRead;
      received += socket.bytesWritten;
    }
    const all = [...requests.values()];
    const queued = all.filter((item) => item.phase === "queued").length;
    return { sent, received, queued, active: all.length - queued, requests: all.slice(0, 100) };
  }

  // Wire inbound (extension → client) WebSocket traffic to the protocol
  // module so the right client socket gets the bytes/close.
  onWsInbound((evt) => {
    if (evt.kind === "message") {
      // evt.payload is base64-encoded — decode for the protocol module.
      const payload = Buffer.from(evt.payload, "base64");
      wsProtocol.handleExtensionWsMessage(
        wsClientTargets,
        evt.id,
        payload,
        evt.isBinary
      );
    } else if (evt.kind === "close") {
      wsProtocol.handleExtensionWsClose(
        wsClientTargets,
        evt.id,
        evt.code,
        evt.reason
      );
    }
  });

  // A port still held by a host that just exited is retried with backoff.
  const MAX_LISTEN_ATTEMPTS = 5;
  let wantListening = false;
  let listenAttempts = 0;
  let listenRetryMs = timeouts.listenRetry;
  let listenPending = false;
  let retryTimer = null;
  let listenError = null;

  function getState() {
    return { listening: server.listening, route: routeMode, listenError, port: currentPort };
  }

  function emitState() {
    onStateChange(getState());
  }

  function tryListen() {
    retryTimer = null;
    listenAttempts++;
    listenPending = true;
    server.listen(currentPort, "127.0.0.1");
  }

  server.on("listening", () => {
    listenPending = false;
    if (!wantListening) {
      server.close();
      return;
    }
    listenAttempts = 0;
    listenError = null;
    console.error(`[dispatcher] listening on http://127.0.0.1:${currentPort}`);
    emitState();
  });

  server.on("error", (err) => {
    listenPending = false;
    if (err.code === "EADDRINUSE" && wantListening && listenAttempts < MAX_LISTEN_ATTEMPTS) {
      const delayMs = listenRetryMs * listenAttempts;
      console.error(
        `[dispatcher] port ${currentPort} still in use (attempt ${listenAttempts}/${MAX_LISTEN_ATTEMPTS}), ` +
          `retrying in ${delayMs}ms...`
      );
      retryTimer = setTimeout(tryListen, delayMs);
      return;
    }
    const wasWanted = wantListening;
    wantListening = false;
    listenAttempts = 0;
    listenError = wasWanted ? err.message : null;
    console.error(`[dispatcher] listen failed: ${err.message}`);
    emitState();
  });

  function listen() {
    wantListening = true;
    if (server.listening || listenPending || retryTimer) return;
    listenAttempts = 0;
    listenRetryMs = timeouts.listenRetry;
    listenError = null;
    tryListen();
  }

  function close() {
    wantListening = false;
    listenAttempts = 0;
    listenError = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
    emitState();
  }

  function setRoute(mode) {
    if (mode !== "chrome" && mode !== "direct") throw new Error(`Unknown route: ${mode}`);
    routeMode = mode;
    emitState();
  }

  function setPort(next) {
    if (next === currentPort) return;
    const wasWanted = wantListening;
    close();
    currentPort = next;
    if (wasWanted) listen();
  }

  function setTimeouts(next) {
    if (!validTimeouts(next)) throw new Error("Invalid timeout settings.");
    timeouts = { ...next };
  }

  listen();

  return { server, handleExtensionResponse, listen, close, setRoute, setPort, getState, getMonitor, setTimeouts };
}

module.exports = { createDispatcher };
