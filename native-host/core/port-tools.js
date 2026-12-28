// core/port-tools.js — lists busy TCP ports (Windows netstat/tasklist) and checks whether a port can be bound.
const net = require("net");
const { execSync } = require("child_process");

function parseListeningPorts(netstatOutput) {
  const found = new Map();
  for (const line of String(netstatOutput).split(/\r?\n/)) {
    const match = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
    if (!match) continue;
    const port = Number(match[2]);
    const pid = Number(match[3]);
    const key = `${port}/${pid}`;
    if (!found.has(key)) found.set(key, { port, pid, address: match[1] });
  }
  return [...found.values()];
}

function parseTasklist(output) {
  const names = new Map();
  for (const line of String(output).split(/\r?\n/)) {
    const match = line.match(/^"([^"]*)","(\d+)"/);
    if (match) names.set(Number(match[2]), match[1]);
  }
  return names;
}

function listBusyPorts({ exec = execSync } = {}) {
  const listening = parseListeningPorts(exec("netstat -ano -p TCP", { encoding: "utf8" }));
  let names = new Map();
  try {
    names = parseTasklist(exec("tasklist /FO CSV /NH", { encoding: "utf8" }));
  } catch {
    // Process names are optional; the port list is still useful without them.
  }
  return listening
    .map(({ port, pid, address }) => ({ port, pid, address, name: names.get(pid) || "" }))
    .sort((a, b) => a.port - b.port || a.pid - b.pid);
}

function checkPortFree(port, { host = "127.0.0.1" } = {}) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

module.exports = { parseListeningPorts, parseTasklist, listBusyPorts, checkPortFree };
