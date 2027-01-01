const MIN_PORT = 1024;
const MAX_PORT = 65535;
const extensionApi = browser;
const $ = (id) => document.getElementById(id);
const view = { state: null, busy: null, checked: null, language: "fa", advancedReady: false, localized: false, monitor: null };
let toastTimer = null;
let refreshing = false;
let strings = dictionary(view.language);

function t(key, value) {
  return strings.text[key].replace("{value}", value === undefined ? "" : value);
}

function makeHelp(key, text) {
  const button = document.querySelector(`[data-help="${key}"]`);
  button.replaceChildren(document.createTextNode("?"));
  const tip = document.createElement("span");
  tip.className = "tooltip";
  tip.id = `help-${key}`;
  tip.textContent = text;
  button.append(tip);
  button.setAttribute("aria-label", text);
  button.setAttribute("aria-describedby", tip.id);
}

function localize(language) {
  view.language = language;
  view.localized = true;
  strings = dictionary(language);
  document.documentElement.lang = language === "zh" ? "zh-CN" : language;
  document.documentElement.dir = language === "fa" ? "rtl" : "ltr";
  $("language").value = language;
  for (const element of document.querySelectorAll("[data-i18n]")) element.textContent = t(element.dataset.i18n);
  for (const element of document.querySelectorAll("[data-label]")) element.setAttribute("aria-label", t(element.dataset.label));
  for (const element of document.querySelectorAll("[data-title]")) element.title = t(element.dataset.title);
  for (const key of TIMEOUT_KEYS) {
    const label = $(`label-${key}`);
    if (label) {
      label.textContent = `${strings.labels[key]} (${t("seconds")})`;
      makeHelp(key, strings.help[key]);
    }
  }
  makeHelp("concurrency", t("defaultHelp"));
  makeHelp("preset", t("presetHelp"));
  if (view.busy && !$("busyList").hidden) renderBusy();
  renderMonitor();
}

function initAdvanced(state) {
  if (view.advancedReady) return;
  const container = $("timeoutFields");
  for (const key of TIMEOUT_KEYS) {
    const row = document.createElement("div");
    row.className = "advanced-row";
    const label = document.createElement("label");
    label.id = `label-${key}`;
    label.htmlFor = `timeout-${key}`;
    const help = document.createElement("button");
    help.type = "button";
    help.className = "help";
    help.dataset.help = key;
    const input = document.createElement("input");
    input.id = `timeout-${key}`;
    input.type = "number";
    input.min = key === "alarm" ? "30" : "0.1";
    input.max = "3600";
    input.step = "0.001";
    input.value = state.settings.timeouts[key] / 1000;
    input.addEventListener("input", () => { $("preset").value = "custom"; });
    row.append(label, help, input);
    container.append(row);
  }
  $("concurrency").value = state.settings.concurrency;
  $("preset").value = TIMEOUT_KEYS.every((key) => state.settings.timeouts[key] === state.timeoutDefaults[key]) ? "default" : "custom";
  view.advancedReady = true;
}

function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes, index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return `${new Intl.NumberFormat(view.language, { maximumFractionDigits: 2 }).format(value)} ${units[index]}`;
}

function renderMonitor() {
  const list = $("monitorList");
  list.replaceChildren();
  const monitor = view.monitor;
  if (!monitor) { $("monitorSummary").textContent = t("monitorUnavailable"); return; }
  $("monitorSummary").textContent = `${t("sent")}: ${formatBytes(monitor.sent)} · ${t("received")}: ${formatBytes(monitor.received)} · ${t("queued")}: ${monitor.queued} · ${t("active")}: ${monitor.active}`;
  if (!monitor.requests.length) {
    const item = document.createElement("li");
    item.textContent = t("noRequests");
    list.append(item);
    return;
  }
  for (const request of monitor.requests) {
    const item = document.createElement("li");
    const phaseKey = { queued: "queued", fetching: "fetching", bridge: "bridge", "first-chunk": "firstChunk", body: "body" }[request.phase] || "active";
    const age = Math.max(0, Math.floor((Date.now() - request.startedAt) / 1000));
    item.textContent = `${request.method} ${request.host} — ${t(phaseKey)} — ${age} ${t("seconds")}`;
    list.append(item);
  }
}

const send = (message) => extensionApi.runtime.sendMessage(message);

function parsePort(text) {
  const value = Number(String(text).trim());
  return Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT ? value : null;
}

function currentPort(state) {
  return (state.host && state.host.port) || state.settings.port;
}

function showToast(text, kind = "info") {
  const toast = $("toast");
  toast.textContent = text;
  toast.className = `toast ${kind}`;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3000);
}

function listenStatusText({ settings, host: hostState, connected }) {
  const host = hostState || {};
  if (!connected) return t("hostDisconnected");
  if (host.listenError) return t("listenError", host.listenError);
  if (!settings.listening) return t("off");
  if (host.listening) return t("listening", host.port);
  return t("activating");
}

function updatePortControls() {
  const text = $("portInput").value;
  const value = parsePort(text);
  const connected = Boolean(view.state && view.state.connected);
  const current = view.state ? currentPort(view.state) : null;
  const taken = value !== null && Boolean(view.busy) && view.busy.some((entry) => entry.port === value);
  const verified = Boolean(view.checked) && value !== null && view.checked.port === value && view.checked.free;

  let message = "";
  let kind = "info";
  if (text.trim() === "") message = "";
  else if (value === null) { message = t("invalidPort"); kind = "error"; }
  else if (value === current) message = t("samePort");
  else if (taken) { message = t("portTaken", value); kind = "error"; }
  else if (verified) { message = t("portFree", value); kind = "ok"; }
  else message = t("checkFirst");

  const result = $("portResult");
  result.textContent = message;
  result.className = `result ${kind}`;
  $("checkBtn").disabled = !connected || value === null || value === current;
  $("saveBtn").disabled = !connected || !verified || taken || value === current;
}

function render(state) {
  view.state = state;
  const { settings, connected, error } = state;
  const host = state.host || {};
  initAdvanced(state);
  if (!view.localized || view.language !== settings.language) localize(settings.language);

  $("connection").className = connected ? "pill ok" : "pill";
  $("connectionText").textContent = connected ? t("connected") : t("disconnected");
  $("alert").hidden = !error;
  $("alert").textContent = error || "";

  $("listening").checked = settings.listening;
  $("listening").disabled = !connected;
  $("listenStatus").className = host.listenError ? "hint error-text" : "hint";
  $("listenStatus").textContent = listenStatusText(state);

  $("currentPort").textContent = currentPort(state);
  for (const input of document.querySelectorAll('input[name="route"]')) {
    input.checked = input.value === settings.route;
    input.disabled = !connected;
  }
  $("routeNote").textContent = t(settings.route === "chrome" ? "chromeNote" : "directNote");
  $("logDir").textContent = host.logDir || "";
  updatePortControls();
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const state = await send({ type: "getState" });
    if (!state || !state.settings) throw new Error(state && state.error ? state.error : t("noResponse"));
    render(state);
    if (state.connected) {
      const result = await send({ type: "getMonitor" });
      view.monitor = result && result.monitor ? result.monitor : null;
    } else view.monitor = null;
    renderMonitor();
  } catch (error) {
    $("alert").hidden = false;
    $("alert").textContent = error.message || String(error);
    view.monitor = null;
    renderMonitor();
  } finally {
    refreshing = false;
  }
}

async function loadBusy({ silent = false } = {}) {
  const result = await send({ type: "listPorts" });
  if (!result || result.error) {
    if (!silent) showToast(result ? result.error : t("noResponse"), "error");
    return null;
  }
  view.busy = result.busy;
  updatePortControls();
  return result.busy;
}

function renderBusy() {
  const list = $("busyList");
  const current = view.state ? currentPort(view.state) : null;
  const names = new Map();
  for (const entry of view.busy) {
    if (!names.has(entry.port)) names.set(entry.port, new Set());
    if (entry.name) names.get(entry.port).add(entry.name);
  }

  list.replaceChildren();
  if (names.size === 0) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = t("noBusy");
    list.append(empty);
    return;
  }
  for (const [port, processNames] of names) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "busy-item";
    const number = document.createElement("span");
    number.className = "mono";
    number.textContent = port;
    const label = document.createElement("span");
    label.className = "muted";
    label.textContent = port === current ? t("thisHost") : [...processNames].join(", ") || t("unknown");
    button.append(number, label);
    button.addEventListener("click", () => selectPort(port));
    item.append(button);
    list.append(item);
  }
}

function selectPort(port) {
  $("portInput").value = port;
  view.checked = null;
  updatePortControls();
}

async function checkPort() {
  const value = parsePort($("portInput").value);
  if (value === null) return updatePortControls();
  const result = await send({ type: "checkPort", port: value });
  if (!result || result.error) return showToast(result ? result.error : t("noResponse"), "error");
  view.checked = { port: value, free: result.free };
  updatePortControls();
}

async function savePort() {
  const value = parsePort($("portInput").value);
  if (value === null) return;
  const result = await send({ type: "setSettings", port: value });
  view.checked = null;
  if (!result || result.error) {
    showToast(result ? result.error : t("noResponse"), "error");
    if (result) render(result);
    await loadBusy({ silent: true });
    return;
  }
  $("portInput").value = "";
  showToast(t("portChanged", value), "ok");
  render(result);
}

$("listening").addEventListener("change", async (event) => {
  const result = await send({ type: "setSettings", listening: event.target.checked });
  if (!result) return;
  if (result.error) showToast(result.error, "error");
  render(result);
});

for (const input of document.querySelectorAll('input[name="route"]')) {
  input.addEventListener("change", async () => {
    const result = await send({ type: "setSettings", route: input.value });
    if (!result) return;
    if (result.error) showToast(result.error, "error");
    render(result);
  });
}

$("portInput").addEventListener("input", () => {
  view.checked = null;
  updatePortControls();
});
$("portInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter") checkPort();
});
$("checkBtn").addEventListener("click", checkPort);
$("saveBtn").addEventListener("click", savePort);

$("busyBtn").addEventListener("click", async () => {
  const list = $("busyList");
  if (!list.hidden) {
    list.hidden = true;
    return;
  }
  if (await loadBusy()) {
    renderBusy();
    list.hidden = false;
  }
});

$("suggestBtn").addEventListener("click", async () => {
  const busy = await loadBusy();
  if (!busy) return;
  const taken = new Set(busy.map((entry) => entry.port));
  let candidate = null;
  for (let port = 8766; port <= MAX_PORT; port++) {
    if (!taken.has(port)) {
      candidate = port;
      break;
    }
  }
  if (candidate === null) return showToast(t("noFree"), "error");
  selectPort(candidate);
  await checkPort();
});

for (const button of document.querySelectorAll("[data-log]")) {
  button.addEventListener("click", async () => {
    const result = await send({ type: "openLog", name: button.dataset.log });
    if (result && result.error) showToast(result.error, "error");
  });
}

$("copyBtn").addEventListener("click", async () => {
  const text = $("logDir").textContent;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast(t("copied"), "ok");
  } catch {
    showToast(t("copyFailed"), "error");
  }
});

$("language").addEventListener("change", async (event) => {
  const result = await send({ type: "setSettings", language: event.target.value });
  if (!result || result.error) return showToast(result ? result.error : t("noResponse"), "error");
  render(result);
});

$("preset").addEventListener("change", (event) => {
  if (event.target.value === "custom" || !view.state) return;
  const factor = { default: 1, short: 0.5, long: 2 }[event.target.value];
  for (const key of TIMEOUT_KEYS) {
    const minimum = key === "alarm" ? 30000 : 100;
    $(`timeout-${key}`).value = Math.max(minimum, Math.min(3600000, Math.round(view.state.timeoutDefaults[key] * factor))) / 1000;
  }
});

$("saveAdvanced").addEventListener("click", async () => {
  const concurrency = Number($("concurrency").value);
  const timeouts = {};
  for (const key of TIMEOUT_KEYS) {
    const milliseconds = Number($(`timeout-${key}`).value) * 1000;
    timeouts[key] = Math.abs(milliseconds - Math.round(milliseconds)) < 1e-7 ? Math.round(milliseconds) : milliseconds;
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64 ||
      TIMEOUT_KEYS.some((key) => !Number.isInteger(timeouts[key]) || timeouts[key] < (key === "alarm" ? 30000 : 100) || timeouts[key] > 3600000)) {
    $("advancedResult").textContent = t("invalidAdvanced");
    $("advancedResult").className = "result error";
    return;
  }
  const result = await send({ type: "setSettings", concurrency, timeouts });
  if (!result || result.error) {
    $("advancedResult").textContent = result ? result.error : t("noResponse");
    $("advancedResult").className = "result error";
    return;
  }
  render(result);
  $("advancedResult").textContent = t("saved");
  $("advancedResult").className = "result ok";
});

refresh();
loadBusy({ silent: true });
setInterval(refresh, 2000);
