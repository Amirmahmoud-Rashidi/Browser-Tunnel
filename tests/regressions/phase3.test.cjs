// Phase 3 regressions: HTTPS keep-alive, shared leaf key, client backpressure, and offline overflow.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { X509Certificate } = require('node:crypto');
const { load, clock, extension, flush, plain, FakeSocket } = require('../helpers/harness.cjs');
const { proxy, tlsRequest, connectTls, tlsFixture } = require('../helpers/network.cjs');
const request = { url: 'https://example.test', method: 'GET', headers: {} };
function relayHarness() {
  const time = clock(), sent = [];
  const { createRelay } = load('native-host/core/relay.js', { globals: time });
  return { time, sent, relay: createRelay({ sendToExtension: message => sent.push(message) }) };
}
function readChunkedResponse(client, text) {
  return new Promise((resolve, reject) => {
    let raw = '';
    const onData = chunk => {
      raw += chunk.toString('latin1');
      if (raw.includes('\r\n\r\n') && /\r\n0\r\n\r\n$/.test(raw)) { client.off('data', onData); resolve(raw); }
    };
    client.on('data', onData); client.once('error', reject); client.write(text);
  });
}
async function settle() { for (let i = 0; i < 20000; i++) await Promise.resolve(); }
function streamingFetch(state) {
  return async (url, options) => {
    state.signal = options.signal;
    return { status: 200, statusText: 'OK', headers: new Headers(), body: { getReader: () => ({
      read: async () => { state.reads++; return { done: state.reads > state.limit, value: new Uint8Array([1, 2, 3]) }; },
    }) } };
  };
}
test('HTTPS keeps one CONNECT tunnel open for sequential requests', async t => {
  const p = await proxy(t, async url => new Response(url.endsWith('/one') ? 'first' : 'second'));
  const client = await connectTls(t, p);
  const first = await readChunkedResponse(client, 'GET /one HTTP/1.1\r\nHost: example.test\r\n\r\n');
  const second = await readChunkedResponse(client, 'GET /two HTTP/1.1\r\nHost: example.test\r\n\r\n');
  assert.match(first, /^HTTP\/1\.1 200/); assert.match(first, /connection: keep-alive/i);
  assert.match(first, /5\r\nfirst\r\n0\r\n\r\n$/); assert.match(second, /6\r\nsecond\r\n0\r\n\r\n$/);
  assert.deepEqual(p.jobs.map(job => job.url), ['https://example.test/one', 'https://example.test/two']);
  assert.equal(client.destroyed, false);
});
test('HTTPS answers HTTP/1.0 without keep-alive and closes the tunnel', async t => {
  const p = await proxy(t);
  const raw = await tlsRequest(t, p, 'GET / HTTP/1.0\r\nHost: example.test\r\n\r\n');
  assert.match(raw, /connection: close/i);
});
test('leaf certificates for different hosts share one generated key', () => {
  const fixture = tlsFixture();
  const first = fixture.getCertificateForHost('shared-key-a.test');
  const second = fixture.getCertificateForHost('shared-key-b.test');
  assert.equal(second.keyPem, first.keyPem);
  assert.equal(new X509Certificate(second.certPem).checkHost('shared-key-b.test'), 'shared-key-b.test');
});
test('client backpressure suspends the watchdog until the client drains', async () => {
  const { relay, sent, time } = relayHarness();
  let flow;
  const p = relay.relayToExtension({ ...request, onResponseStart: (_start, f) => { flow = f; } });
  const id = sent[0].id;
  relay.handleExtensionResponse({ id, stream: 'start', status: 200 });
  flow.pause();
  time.advance(100000);
  flow.resume();
  assert.deepEqual(plain(sent.at(-1)), { id, flow: 'resume' });
  const check = assert.rejects(p, { code: 'EXTENSION_INACTIVITY_TIMEOUT' });
  time.advance(60000);
  await check;
  assert.equal(time.timers.size, 0);
});
test('a client that never drains fails the response and cancels the extension', async () => {
  const { relay, sent, time } = relayHarness();
  let flow;
  const p = relay.relayToExtension({ ...request, onResponseStart: (_start, f) => { flow = f; } });
  const id = sent[0].id;
  relay.handleExtensionResponse({ id, stream: 'start', status: 200 });
  assert.equal(flow.pause(), true);
  const check = assert.rejects(p, { code: 'CLIENT_BACKPRESSURE_TIMEOUT' });
  time.advance(120000);
  await check;
  assert.deepEqual(plain(sent.at(-1)), { id, flow: 'cancel' });
  assert.equal(time.timers.size, 0);
});
test('client disconnect cancels the response without an error', async () => {
  const { relay, sent, time } = relayHarness();
  let flow;
  const p = relay.relayToExtension({ ...request, onResponseStart: (_start, f) => { flow = f; } });
  const id = sent[0].id;
  relay.handleExtensionResponse({ id, stream: 'start', status: 200 });
  flow.cancel();
  assert.deepEqual(plain(await p), { id, streamed: true, cancelled: true });
  relay.handleExtensionResponse({ id, stream: 'data', body: 'YQ==' });
  assert.deepEqual(plain(sent.at(-1)), { id, flow: 'cancel' });
  assert.equal(time.timers.size, 0);
});
test('HTTPS response pauses the extension while the client socket is full', () => {
  const server = new EventEmitter(), jobs = [];
  let decrypted;
  class Full extends FakeSocket {
    constructor() { super(); decrypted = this; }
    write(data) { super.write(data); return false; }
  }
  const { createRelay } = load('native-host/core/relay.js', { globals: clock() });
  const relay = createRelay({ sendToExtension: job => jobs.push(job) });
  const https = load('native-host/protocols/https/index.js', { mocks: {
    tls: { TLSSocket: Full }, './tls-mitm': { getCertificateForHost: () => ({ keyPem: 'key', certPem: 'cert' }) },
    '../../failure-logger': { logFailedRequest() {} },
  } });
  https.attach(server, { relayToExtension: relay.relayToExtension });
  server.emit('connect', { url: 'example.test:443' }, new FakeSocket(), Buffer.alloc(0));
  decrypted.emit('data', Buffer.from('GET /stream HTTP/1.1\r\nHost: example.test\r\n\r\n'));
  const id = jobs[0].id;
  relay.handleExtensionResponse({ id, stream: 'start', status: 200, headers: {} });
  relay.handleExtensionResponse({ id, stream: 'data', body: Buffer.from('abc').toString('base64') });
  assert.deepEqual(plain(jobs.at(-1)), { id, flow: 'pause' });
  decrypted.emit('drain');
  assert.deepEqual(plain(jobs.at(-1)), { id, flow: 'resume' });
  relay.handleExtensionResponse({ id, stream: 'end' });
  assert.match(Buffer.concat(decrypted.writes).toString('latin1'), /3\r\nabc\r\n0\r\n\r\n$/);
});
test('native pause suspends extension body reads without expiring the body deadline', async () => {
  const state = { reads: 0, limit: 100000 };
  const e = await extension({ fetch: streamingFetch(state) });
  await e.port.onMessage.emit({ id: 'pause', url: 'https://example.test/big', method: 'GET', headers: {} });
  await flush();
  await e.port.onMessage.emit({ id: 'pause', flow: 'pause' });
  await flush();
  const pausedAt = state.reads;
  e.time.advance(300000); await flush();
  assert.equal(state.reads, pausedAt, 'paused response kept reading');
  assert.equal(e.sent.some(m => m.error || m.stream === 'error'), false, 'pause expired the body deadline');
  assert.equal(e.time.timers.size, 0);
  await e.port.onMessage.emit({ id: 'pause', flow: 'resume' }); await flush();
  assert.ok(state.reads > pausedAt, 'resume did not restart reads');
  await e.port.onMessage.emit({ id: 'pause', flow: 'cancel' }); await flush();
});
test('native cancel aborts the extension fetch and reports no error', async () => {
  const state = { reads: 0, limit: 100000 };
  const e = await extension({ fetch: streamingFetch(state) });
  await e.port.onMessage.emit({ id: 'cancel', url: 'https://example.test/big', method: 'GET', headers: {} });
  await flush();
  await e.port.onMessage.emit({ id: 'cancel', flow: 'pause' }); await flush();
  await e.port.onMessage.emit({ id: 'cancel', flow: 'cancel' }); await settle();
  assert.equal(state.signal.aborted, true);
  assert.equal(e.sent.some(m => m.id === 'cancel' && (m.error || m.stream === 'error')), false);
  assert.equal(e.get('activeResponses.size'), 0);
  assert.equal(e.time.timers.size, 0);
});
test('offline buffer overflow fails the whole response instead of dropping one chunk', async () => {
  const state = { reads: 0, limit: 100000 };
  const nativeAvailable = { value: false };
  const e = await extension({ fetch: streamingFetch(state), nativeAvailable });
  await e.call('handleNativeMessage', { id: 'big', url: 'https://example.test/big', method: 'GET', headers: {} });
  await settle();
  assert.equal(e.get('activeResponses.size'), 0, 'overflowed response kept reading');
  assert.ok(state.reads < 1000, `reads continued after overflow: ${state.reads}`);
  nativeAvailable.value = true;
  await e.call('ensureConnected'); await flush();
  assert.deepEqual(e.sent.filter(m => m.id === 'big'), [{ id: 'big', stream: 'error',
    error: 'Response failed: native port was disconnected and the extension buffer was full.' }]);
});
