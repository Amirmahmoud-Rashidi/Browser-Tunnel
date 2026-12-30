// core/control.js — settings, port checks, and log requests from the extension, each answered with a reply.
const fs = require("fs");
const { LOG_DIR, LOG_FILES } = require("./log-paths");
const { listBusyPorts, checkPortFree } = require("./port-tools");
const { validTimeouts } = require("./settings");

const ROUTES = new Set(["chrome", "direct"]);

function isValidPort(value) {
  return Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function resolveLogTarget(name, logDir, logFiles) {
  if (name === "folder") return logDir;
  return Object.prototype.hasOwnProperty.call(logFiles, name) ? logFiles[name] : null;
}

async function handleControlMessage(message, {
  dispatcher,
  send,
  openPath,
  logDir = LOG_DIR,
  logFiles = LOG_FILES,
  checkFree = checkPortFree,
  listBusy = listBusyPorts,
}) {
  const reply = (fields) => send({ control: "reply", id: message.id, ...fields });
  const state = () => ({ ...dispatcher.getState(), logDir });

  if (message.control === "setSettings") {
    if (message.timeouts !== undefined && !validTimeouts(message.timeouts)) {
      return reply({ ok: false, error: "Invalid timeout settings." });
    }
    if (message.route !== undefined && !ROUTES.has(message.route)) {
      return reply({ ok: false, error: `Unknown route: ${message.route}` });
    }
    const current = dispatcher.getState().port;
    if (message.port !== undefined) {
      if (!isValidPort(message.port)) return reply({ ok: false, error: "Port must be between 1024 and 65535." });
      if (message.port !== current && !(await checkFree(message.port))) {
        return reply({ ok: false, error: `Port ${message.port} is in use by another program.`, state: state() });
      }
    }
    if (message.route !== undefined) dispatcher.setRoute(message.route);
    if (message.timeouts !== undefined) dispatcher.setTimeouts(message.timeouts);
    if (message.port !== undefined && message.port !== current) dispatcher.setPort(message.port);
    if (message.listening === true) dispatcher.listen();
    else if (message.listening === false) dispatcher.close();
    return reply({ ok: true, state: state() });
  }

  if (message.control === "getMonitor") return reply({ ok: true, monitor: dispatcher.getMonitor() });

  if (message.control === "listPorts") {
    try {
      return reply({ ok: true, busy: await listBusy(), current: dispatcher.getState().port });
    } catch (err) {
      return reply({ ok: false, error: `Could not list ports: ${err.message}` });
    }
  }

  if (message.control === "checkPort") {
    if (!isValidPort(message.port)) return reply({ ok: false, error: "Port must be between 1024 and 65535." });
    const ours = message.port === dispatcher.getState().port;
    const free = ours || (await checkFree(message.port));
    return reply({ ok: true, port: message.port, free, ours });
  }

  if (message.control === "openLog") {
    const target = resolveLogTarget(message.name, logDir, logFiles);
    if (!target) return reply({ ok: false, error: `Unknown log: ${message.name}` });
    try {
      fs.mkdirSync(logDir, { recursive: true });
      if (target !== logDir) fs.closeSync(fs.openSync(target, "a"));
      openPath(target);
    } catch (err) {
      return reply({ ok: false, error: err.message });
    }
    return reply({ ok: true, state: state() });
  }

  if (message.control === "getState") return reply({ ok: true, state: state() });
  return reply({ ok: false, error: `Unknown control: ${message.control}` });
}

module.exports = { handleControlMessage };
