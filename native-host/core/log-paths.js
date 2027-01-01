// core/log-paths.js — log files live in the per-user data folder, outside the project.
const fs = require("fs");
const os = require("os");
const path = require("path");

function getLogDir(env = process.env) {
  if (env.BROWSER_TUNNEL_LOG_DIR) return env.BROWSER_TUNNEL_LOG_DIR;
  const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "BrowserTunnel", "logs");
}

const LOG_DIR = getLogDir();
const LOG_FILES = {
  requests: path.join(LOG_DIR, "requests-failed.log"),
  host: path.join(LOG_DIR, "host-error.log"),
};

function appendLog(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, text);
}

module.exports = { getLogDir, LOG_DIR, LOG_FILES, appendLog };
