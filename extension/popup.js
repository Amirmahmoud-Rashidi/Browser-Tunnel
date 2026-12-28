const ROUTE_NOTES = {
  chrome: "درخواست‌ها از افزونه عبور می‌کنند و از پروکسی یا VPN Chrome استفاده می‌کنند.",
  direct: "host خودش به مقصد وصل می‌شود. پروکسی Chrome و کوکی‌های افزونه استفاده نمی‌شوند.",
};

const $ = (id) => document.getElementById(id);

function send(message) {
  return chrome.runtime.sendMessage(message);
}

function render({ settings, host, connected }) {
  $("connection").textContent = connected
    ? "اتصال به host برقرار است."
    : "اتصال به host قطع است. Chrome باید باز باشد.";

  $("listening").checked = settings.listening;
  let listenText = "";
  if (host && host.listenError) listenText = `خطا: ${host.listenError}`;
  else if (settings.listening && host && !host.listening) listenText = "در انتظار باز شدن پورت...";
  else if (host && host.listening) listenText = "پورت باز است.";
  else if (!settings.listening) listenText = "پورت بسته است.";
  $("listenStatus").textContent = listenText;
  $("listenStatus").className = host && host.listenError ? "error" : "muted";

  for (const input of document.querySelectorAll('input[name="route"]')) {
    input.checked = input.value === settings.route;
  }
  $("routeNote").textContent = ROUTE_NOTES[settings.route] || "";
  $("logDir").textContent = host && host.logDir ? host.logDir : "";
}

async function refresh() {
  const state = await send({ type: "getState" });
  if (state && !state.error) render(state);
}

$("listening").addEventListener("change", async (event) => {
  const state = await send({ type: "setSettings", listening: event.target.checked });
  if (state && !state.error) render(state);
});

for (const input of document.querySelectorAll('input[name="route"]')) {
  input.addEventListener("change", async () => {
    if (!input.checked) return;
    const state = await send({ type: "setSettings", route: input.value });
    if (state && !state.error) render(state);
  });
}

for (const button of document.querySelectorAll("button[data-log]")) {
  button.addEventListener("click", () => send({ type: "openLog", name: button.dataset.log }));
}

refresh();
setInterval(refresh, 1500);
