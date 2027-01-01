// GUI regressions: listener and route control, direct relay, log folder, and popup messages.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { load, extension, flush } = require('../helpers/harness.cjs');
const { proxy, request } = require('../helpers/network.cjs');
const { getLogDir } = require('../../native-host/core/log-paths');
const { handleControlMessage } = require('../../native-host/core/control');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsertunnel-gui-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

async function upstreamHttp(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return server.address().port;
}

test('log folder defaults under LOCALAPPDATA and can be overridden', () => {
  assert.equal(getLogDir({ BROWSER_TUNNEL_LOG_DIR: '/custom' }), '/custom');
  assert.equal(getLogDir({ LOCALAPPDATA: '/local' }), path.join('/local', 'BrowserTunnel', 'logs'));
});

test('failure log entries go to the requests log file in the log folder', () => {
  const writes = [];
  const { logFailedRequest } = load('native-host/failure-logger.js', { mocks: { './core/log-paths': {
    LOG_FILES: { requests: '/logs/requests-failed.log' },
    appendLog: (file, text) => writes.push({ file, text }),
  } } });
  logFailedRequest({ source: 'proxy-server', reason: 'boom' });
  assert.equal(writes[0].file, '/logs/requests-failed.log');
  assert.match(writes[0].text, /source=proxy-server/);
});

test('control messages change listener and route and open only known logs', async t => {
  const logDir = tempDir(t);
  const opened = [], sent = [];
  const dispatcher = {
    state: { listening: true, route: 'chrome', listenError: null, port: 8765 },
    getState() { return { ...this.state }; },
    setRoute(mode) { this.state.route = mode; },
    setPort(port) { this.state.port = port; },
    listen() { this.state.listening = true; },
    close() { this.state.listening = false; },
  };
  const options = {
    dispatcher, send: message => sent.push(message), openPath: target => opened.push(target), logDir,
    logFiles: { requests: path.join(logDir, 'requests-failed.log'), host: path.join(logDir, 'host-error.log') },
    checkFree: async () => true,
  };
  await handleControlMessage({ id: 'a', control: 'setSettings', route: 'direct', listening: false }, options);
  assert.equal(dispatcher.state.route, 'direct');
  assert.equal(dispatcher.state.listening, false);
  assert.equal(sent.at(-1).control, 'reply');
  assert.equal(sent.at(-1).id, 'a');
  assert.equal(sent.at(-1).ok, true);
  assert.equal(sent.at(-1).state.route, 'direct');

  await handleControlMessage({ id: 'b', control: 'setSettings', route: 'bogus' }, options);
  assert.equal(sent.at(-1).ok, false);
  assert.match(sent.at(-1).error, /Unknown route/);

  await handleControlMessage({ id: 'c', control: 'openLog', name: 'requests' }, options);
  assert.equal(opened[0], path.join(logDir, 'requests-failed.log'));
  assert.equal(fs.existsSync(opened[0]), true);

  await handleControlMessage({ id: 'd', control: 'openLog', name: 'folder' }, options);
  assert.equal(opened[1], logDir);

  await handleControlMessage({ id: 'e', control: 'openLog', name: '__proto__' }, options);
  assert.equal(sent.at(-1).ok, false);
  assert.match(sent.at(-1).error, /Unknown log/);
  assert.equal(opened.length, 2);
});

test('closing the listener refuses connections and listening again restores them', async t => {
  const p = await proxy(t);
  assert.equal(p.getState().listening, true);
  p.close();
  assert.equal(p.getState().listening, false);
  await assert.rejects(request(p.port, { path: 'http://example.test/' }), { code: 'ECONNREFUSED' });
  const listening = once(p.server, 'listening');
  p.listen();
  await listening;
  assert.equal(p.getState().listening, true);
  assert.throws(() => p.setRoute('bogus'), /Unknown route/);
  p.setRoute('direct');
  assert.equal(p.getState().route, 'direct');
});

test('direct route fetches from the host without sending the request to the extension', async t => {
  const port = await upstreamHttp(t, (req, res) => {
    if (req.url === '/moved') {
      res.writeHead(302, { location: '/target' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`direct:${req.url}`);
  });
  const p = await proxy(t);
  p.setRoute('direct');
  const res = await request(p.port, { path: `http://127.0.0.1:${port}/hello` });
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), 'direct:/hello');
  const redirect = await request(p.port, { path: `http://127.0.0.1:${port}/moved` });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, '/target');
  assert.equal(p.jobs.length, 0);
});

test('monitor tracks both routes without exposing paths and counts local socket traffic', async t => {
  let releaseChrome;
  const chromeWait = new Promise(resolve => { releaseChrome = resolve; });
  t.after(() => releaseChrome(new Response('chrome')));
  const p = await proxy(t, () => chromeWait);
  const chromeRequest = request(p.port, { path: 'http://example.test/private?token=secret', method: 'POST', body: 'payload' });
  for (let i = 0; i < 20 && p.getMonitor().active === 0; i++) await new Promise(resolve => setImmediate(resolve));
  const running = p.getMonitor();
  assert.equal(running.active, 1);
  assert.equal(running.requests[0].host, 'example.test');
  assert.equal(JSON.stringify(running).includes('secret'), false);
  assert.ok(running.sent >= 7);
  releaseChrome(new Response('chrome'));
  await chromeRequest;

  const port = await upstreamHttp(t, (req, res) => res.end('direct'));
  p.setRoute('direct');
  const result = await request(p.port, { path: `http://127.0.0.1:${port}/private`, method: 'POST', body: 'more' });
  assert.equal(result.body.toString(), 'direct');
  const final = p.getMonitor();
  assert.equal(final.active, 0);
  assert.ok(final.sent > running.sent);
  assert.ok(final.received >= 'chromedirect'.length);
});

test('monitor distinguishes queued requests from active Chrome fetches', async t => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const p = await proxy(t, async () => { await wait; return new Response('done'); });
  const requests = Array.from({ length: 7 }, (_, i) =>
    request(p.port, { path: `http://example.test/${i}` }));
  for (let i = 0; i < 100 && p.getMonitor().queued !== 1; i++) await new Promise(resolve => setImmediate(resolve));
  const monitor = p.getMonitor();
  assert.equal(monitor.queued, 1);
  assert.equal(monitor.active, 6);
  assert.equal(monitor.requests.filter(item => item.phase === 'queued').length, 1);
  release();
  await Promise.all(requests);
  assert.equal(p.getMonitor().active, 0);
});

test('direct route relays WebSocket frames straight to the upstream server', async t => {
  const upstream = net.createServer(socket => {
    let greeted = false;
    socket.on('data', chunk => {
      if (!greeted) {
        greeted = true;
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n');
      } else socket.write(chunk);
    });
    socket.on('error', () => {});
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const p = await proxy(t);
  p.setRoute('direct');
  const client = http.request({
    host: '127.0.0.1', port: p.port, agent: false,
    path: `http://127.0.0.1:${upstream.address().port}/chat`,
    headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
  });
  client.end();
  const [, socket] = await once(client, 'upgrade');
  t.after(() => socket.destroy());
  socket.write('frame-bytes');
  const [echo] = await once(socket, 'data');
  assert.equal(echo.toString(), 'frame-bytes');
  assert.equal(p.jobs.length, 0);
});

test('popup settings are stored after the host accepts them and host state is returned', async () => {
  const e = await extension();
  await flush();
  const initial = e.sent.find(message => message.control === 'setSettings');
  assert.equal(initial.listening, true);
  assert.equal(initial.route, 'chrome');
  assert.equal(initial.port, 8765);
  assert.equal(initial.concurrency, 6);
  assert.equal(initial.timeouts.queue, 45000);
  const ask = message => new Promise(resolve => e.chrome.runtime.onMessage.emit(message, {}, resolve));

  const saving = ask({ type: 'setSettings', route: 'direct' });
  await flush();
  await e.port.onMessage.emit({ control: 'reply', id: e.sent.at(-1).id, ok: true, state: { listening: true, route: 'direct', port: 8765, listenError: null } });
  const reply = await saving;
  assert.equal(reply.settings.route, 'direct');
  assert.equal(e.local.browsertunnel_settings.route, 'direct');

  const opening = ask({ type: 'openLog', name: 'requests' });
  await flush();
  assert.deepEqual(e.sent.at(-1), { id: e.sent.at(-1).id, control: 'openLog', name: 'requests' });
  await e.port.onMessage.emit({ control: 'reply', id: e.sent.at(-1).id, ok: true });
  await opening;

  await e.port.onMessage.emit({ control: 'state', state: { listening: false, route: 'direct', listenError: 'EADDRINUSE', port: 8765, logDir: '/logs' } });
  const state = await ask({ type: 'getState' });
  assert.equal(state.host.listenError, 'EADDRINUSE');
  assert.equal(state.connected, true);
});
