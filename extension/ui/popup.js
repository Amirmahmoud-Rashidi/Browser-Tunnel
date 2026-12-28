const MIN_PORT = 1024;
const MAX_PORT = 65535;
const ROUTE_NOTES = {
  chrome: "درخواست‌ها از افزونه و از پروکسی یا VPN خود Chrome عبور می‌کنند.",
  direct: "host مستقیم به مقصد وصل می‌شود. پروکسی و VPN افزونه‌های Chrome استفاده نمی‌شود.",
};

const $ = (id) => document.getElementById(id);
const view = { state: null, busy: null, checked: null };
let toastTimer = null;

const send = (message) => chrome.runtime.sendMessage(message);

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

function listenStatusText({ settings, host = {}, connected }) {
  if (!connected) return "host متصل نیست؛ Chrome باید باز باشد.";
  if (host.listenError) return `خطا: ${host.listenError}`;
  if (!settings.listening) return "خاموش است.";
  if (host.listening) return `روی 127.0.0.1:${host.port} فعال است.`;
  return "در حال فعال‌سازی...";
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
  else if (value === null) { message = `شماره پورت باید بین ${MIN_PORT} و ${MAX_PORT} باشد.`; kind = "error"; }
  else if (value === current) message = "این پورت همین حالا استفاده می‌شود.";
  else if (taken) { message = `پورت ${value} اشغال است و نباید انتخاب شود.`; kind = "error"; }
  else if (verified) { message = `پورت ${value} آزاد است. می‌توانید ذخیره کنید.`; kind = "ok"; }
  else message = "پیش از ذخیره، روی «بررسی» بزنید.";

  const result = $("portResult");
  result.textContent = message;
  result.className = `result ${kind}`;
  $("checkBtn").disabled = !connected || value === null || value === current;
  $("saveBtn").disabled = !connected || !verified || taken || value === current;
}

function render(state) {
  view.state = state;
  const { settings, host = {}, connected, error } = state;

  $("connection").className = connected ? "pill ok" : "pill";
  $("connectionText").textContent = connected ? "متصل" : "قطع";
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
  $("routeNote").textContent = ROUTE_NOTES[settings.route] || "";
  $("logDir").textContent = host.logDir || "";
  updatePortControls();
}

async function refresh() {
  const state = await send({ type: "getState" });
  if (state) render(state);
}

async function loadBusy({ silent = false } = {}) {
  const result = await send({ type: "listPorts" });
  if (!result || result.error) {
    if (!silent) showToast(result ? result.error : "پاسخی از افزونه نرسید.", "error");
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
    empty.textContent = "پورت اشغالی پیدا نشد.";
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
    label.textContent = port === current ? "این host" : [...processNames].join(", ") || "نامشخص";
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
  if (!result || result.error) return showToast(result ? result.error : "پاسخی از افزونه نرسید.", "error");
  view.checked = { port: value, free: result.free };
  updatePortControls();
}

async function savePort() {
  const value = parsePort($("portInput").value);
  if (value === null) return;
  const result = await send({ type: "setSettings", port: value });
  view.checked = null;
  if (!result || result.error) {
    showToast(result ? result.error : "پاسخی از افزونه نرسید.", "error");
    if (result) render(result);
    await loadBusy({ silent: true });
    return;
  }
  $("portInput").value = "";
  showToast(`پورت به ${value} تغییر کرد.`, "ok");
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
  if (candidate === null) return showToast("پورت آزادی پیدا نشد.", "error");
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
    showToast("مسیر کپی شد.", "ok");
  } catch {
    showToast("کپی انجام نشد.", "error");
  }
});

refresh();
loadBusy({ silent: true });
setInterval(refresh, 2000);
