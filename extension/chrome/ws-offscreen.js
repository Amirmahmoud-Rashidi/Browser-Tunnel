"use strict";

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "browsertunnel-websocket") return;
  let ws = null;
  let connected = true;
  let pendingMessages = Promise.resolve();
  const post = (message) => { if (connected) port.postMessage(message); };

  port.onMessage.addListener((message) => {
    if (message.kind === "open" && !ws) {
      try {
        ws = new WebSocket(message.url, message.protocols);
      } catch {
        post({ kind: "error", message: "Failed to construct WebSocket." });
        post({ kind: "close", code: 1006, reason: "" });
        return;
      }
      ws.binaryType = "blob";
      ws.onopen = () => post({ kind: "open", protocol: ws.protocol });
      ws.onmessage = (event) => {
        pendingMessages = pendingMessages.then(async () => {
          const isBinary = event.data instanceof Blob;
          const data = isBinary
            ? bytesToBase64(new Uint8Array(await event.data.arrayBuffer()))
            : String(event.data);
          post({ kind: "message", isBinary, data });
        }).catch(() => {
          post({ kind: "error", message: "Failed to read WebSocket message." });
          ws.close();
        });
      };
      ws.onerror = () => post({ kind: "error", message: "WebSocket failed to connect." });
      ws.onclose = (event) => {
        pendingMessages.then(() => post({ kind: "close", code: event.code, reason: event.reason }));
      };
    } else if (message.kind === "send" && ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(message.isBinary ? base64ToBytes(message.data) : message.data); }
      catch { post({ kind: "error", message: "Failed to send WebSocket message." }); }
    } else if (message.kind === "close" && ws) {
      try { ws.close(message.code, message.reason); }
      catch { post({ kind: "error", message: "Failed to close WebSocket." }); }
    }
  });

  port.onDisconnect.addListener(() => {
    connected = false;
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) ws.close();
  });
});
