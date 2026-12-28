// core/control.js — settings and log requests sent by the extension over native messaging.
const fs = require("fs");
const { LOG_DIR, LOG_FILES } = require("./log-paths");

const ROUTES = new Set(["chrome", "direct"]);

function resolveLogTarget(name, logDir, logFiles) {
  if (name === "folder") return logDir;
  return Object.prototype.hasOwnProperty.call(logFiles, name) ? logFiles[name] : null;
}

function handleControlMessage(message, {
  dispatcher,
  send,
  openPath,
  port,
  logDir = LOG_DIR,
  logFiles = LOG_FILES,
}) {
  const sendState = () => send({ control: "state", state: { ...dispatcher.getState(), port, logDir } });

  if (message.control === "setSettings") {
    if (message.route !== undefined) {
      if (!ROUTES.has(message.route)) return send({ control: "error", error: `Unknown route: ${message.route}` });
      dispatcher.setRoute(message.route);
    }
    if (message.listening === true) dispatcher.listen();
    else if (message.listening === false) dispatcher.close();
    return sendState();
  }

  if (message.control === "openLog") {
    const target = resolveLogTarget(message.name, logDir, logFiles);
    if (!target) return send({ control: "error", error: `Unknown log: ${message.name}` });
    try {
      fs.mkdirSync(logDir, { recursive: true });
      if (target !== logDir) fs.closeSync(fs.openSync(target, "a"));
      openPath(target);
    } catch (err) {
      return send({ control: "error", error: err.message });
    }
    return sendState();
  }

  return sendState();
}

module.exports = { handleControlMessage };
