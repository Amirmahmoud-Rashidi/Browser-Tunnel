'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extension, FakeWebSocket, flush, plain } = require('../helpers/harness.cjs');
const { serializeHeaders } = require('../../native-host/core/headers');

const origin = 'chrome-extension://chrometunnel-test';
const emptyResponse = () => ({ status: 200, statusText: 'OK', headers: new Map(), body: null });

test('COOKIE-1 Set-Cookie from an extension fetch must reach the client as one value per cookie', async () => {
  const e = await extension({ fetch: async (url) => {
    await e.chrome.webRequest.onBeforeRequest.emit({ requestId: 'r1', url, method: 'GET', initiator: origin });
    await e.chrome.webRequest.onHeadersReceived.emit({ requestId: 'r1', url, responseHeaders: [
      { name: 'Set-Cookie', value: 'sid=abc; Path=/' },
      { name: 'set-cookie', value: 'theme=dark' },
      { name: 'Content-Type', value: 'text/plain' },
    ] });
    return emptyResponse();
  } });
  await e.port.onMessage.emit({ id: 'login', url: 'https://example.test/login', method: 'GET', headers: {} });
  await flush();
  const start = e.sent.find(m => m.id === 'login' && m.stream === 'start');
  assert.deepEqual(start.headers['set-cookie'], ['sid=abc; Path=/', 'theme=dark']);
});

test('COOKIE-2 webRequest events from another initiator must not attach Set-Cookie to an extension request', async () => {
  const e = await extension({ fetch: async (url) => {
    await e.chrome.webRequest.onBeforeRequest.emit({ requestId: 'page', url, method: 'GET', initiator: 'https://example.test' });
    await e.chrome.webRequest.onHeadersReceived.emit({ requestId: 'page', url, responseHeaders: [{ name: 'Set-Cookie', value: 'page=1' }] });
    return emptyResponse();
  } });
  await e.port.onMessage.emit({ id: 'other', url: 'https://example.test/', method: 'GET', headers: {} });
  await flush();
  const start = e.sent.find(m => m.id === 'other' && m.stream === 'start');
  assert.equal(start.headers['set-cookie'], undefined);
});

test('COOKIE-3 Set-Cookie reported just after fetch() resolves is still delivered', async () => {
  const e = await extension({ fetch: async (url) => {
    await e.chrome.webRequest.onBeforeRequest.emit({ requestId: 'late', url, method: 'GET', initiator: origin });
    setImmediate(() => e.chrome.webRequest.onHeadersReceived.emit({ requestId: 'late', url, responseHeaders: [{ name: 'Set-Cookie', value: 'late=1' }] }));
    return emptyResponse();
  } });
  await e.port.onMessage.emit({ id: 'late', url: 'https://example.test/late', method: 'GET', headers: {} });
  await flush();
  await new Promise((resolve) => setImmediate(resolve));
  await flush();
  const start = e.sent.find(m => m.id === 'late' && m.stream === 'start');
  assert.deepEqual(start.headers['set-cookie'], ['late=1']);
});

test('COOKIE-4 a response whose Set-Cookie never arrives waits only the grace period', async () => {
  const e = await extension({ fetch: async (url) => {
    await e.chrome.webRequest.onBeforeRequest.emit({ requestId: 'quiet', url, method: 'GET', initiator: origin });
    return emptyResponse();
  } });
  await e.port.onMessage.emit({ id: 'quiet', url: 'https://example.test/quiet', method: 'GET', headers: {} });
  await flush();
  assert.equal(e.sent.some(m => m.id === 'quiet' && m.stream === 'start'), false, 'start must wait for the grace period');
  e.time.advance(500);
  await flush();
  const start = e.sent.find(m => m.id === 'quiet' && m.stream === 'start');
  assert.equal(start.status, 200);
  assert.equal(start.headers['set-cookie'], undefined);
});

test('COOKIE-5 Cookie from the client must be set on the WebSocket handshake and released once it opens', async () => {
  const sessionRules = new Map();
  const sockets = [];
  class ProbeWebSocket extends FakeWebSocket {
    constructor(...args) {
      super(...args);
      this.rulesAtCreate = [...sessionRules.values()];
      sockets.push(this);
    }
  }
  const e = await extension({ sessionRules, WebSocket: ProbeWebSocket });
  await e.port.onMessage.emit({ id: 'wscookie', kind: 'ws-open', url: 'wss://chat.test/socket', headers: { cookie: 'sid=abc' } });
  await flush();
  const [socket] = sockets;
  assert.ok(socket, 'WebSocket was not created');
  assert.equal(socket.rulesAtCreate.length, 1, 'cookie rule must exist when the WebSocket is constructed');
  assert.deepEqual(plain(socket.rulesAtCreate[0].condition.resourceTypes), ['websocket']);
  assert.ok(new RegExp(socket.rulesAtCreate[0].condition.regexFilter).test('wss://chat.test/socket'));
  assert.ok(!new RegExp(socket.rulesAtCreate[0].condition.regexFilter).test('wss://chat.test/other'));
  socket.open();
  await flush();
  assert.equal(sessionRules.size, 0, 'cookie rule must be removed after the handshake');
  assert.ok(e.sent.some(m => m.id === 'wscookie' && m.wsAccepted), 'handshake was not reported');
});

test('COOKIE-6 a client close during Cookie setup must close the WebSocket once it opens', async () => {
  const sessionRules = new Map();
  const sockets = [];
  class ProbeWebSocket extends FakeWebSocket {
    constructor(...args) {
      super(...args);
      sockets.push(this);
    }
  }
  const e = await extension({ sessionRules, WebSocket: ProbeWebSocket });
  e.port.onMessage.emit({ id: 'early', kind: 'ws-open', url: 'wss://chat.test/early', headers: { cookie: 'sid=abc' } });
  await e.port.onMessage.emit({ id: 'early', wsClose: { code: 1000, reason: 'client gone' } });
  await flush();
  const [socket] = sockets;
  assert.ok(socket, 'WebSocket was not created');
  socket.open();
  await flush();
  assert.equal(socket.closed.length, 1, 'close intent must be applied on open');
  assert.equal(sessionRules.size, 0);
});

test('COOKIE-7 Set-Cookie on the WebSocket handshake must reach the client in the 101 response', async () => {
  const e = await extension({ WebSocket: FakeWebSocket });
  await e.port.onMessage.emit({ id: 'wsset', kind: 'ws-open', url: 'wss://chat.test/cookie', headers: {} });
  const socket = FakeWebSocket.instances.at(-1);
  await e.chrome.webRequest.onBeforeRequest.emit({ requestId: 'ws1', url: 'wss://chat.test/cookie', method: 'GET', initiator: origin, type: 'websocket' });
  await e.chrome.webRequest.onHeadersReceived.emit({ requestId: 'ws1', url: 'wss://chat.test/cookie', responseHeaders: [{ name: 'Set-Cookie', value: 'chat=1' }] });
  socket.open();
  await flush();
  assert.deepEqual(e.sent.find(m => m.id === 'wsset' && m.wsAccepted).headers['set-cookie'], ['chat=1']);
});

test('COOKIE-8 repeated response headers must be written as one line per value', () => {
  assert.equal(serializeHeaders({ 'set-cookie': ['a=1', 'b=2'], 'x-n': 'y' }), 'set-cookie: a=1\r\nset-cookie: b=2\r\nx-n: y');
});

test('COOKIE-9 requests with different cookies on one host must not wait for each other', async () => {
  const calls = [];
  const e = await extension({ fetch: async (url) => {
    calls.push(url);
    return url.endsWith('/first') ? new Promise(() => {}) : emptyResponse();
  } });
  await e.port.onMessage.emit({ id: 'first', url: 'https://example.test/first', method: 'GET', headers: { cookie: 'a=1' } });
  await e.port.onMessage.emit({ id: 'second', url: 'https://example.test/second', method: 'GET', headers: { cookie: 'b=2' } });
  await flush();
  assert.deepEqual(calls, ['https://example.test/first', 'https://example.test/second']);
});

test('COOKIE-10 waiting for another request with the same URL must not use the response-header budget', async () => {
  const calls = [];
  let finishFirst;
  const e = await extension({ fetch: async (url) => {
    calls.push(url);
    if (calls.length === 1) return new Promise((resolve) => { finishFirst = () => resolve(emptyResponse()); });
    return emptyResponse();
  } });
  await e.port.onMessage.emit({ id: 'first', url: 'https://example.test/same', method: 'GET', headers: { cookie: 'a=1' } });
  await e.port.onMessage.emit({ id: 'second', url: 'https://example.test/same', method: 'GET', headers: { cookie: 'b=2' } });
  await flush();
  e.time.advance(50_000);
  await flush();
  assert.equal(calls.length, 1, 'second request must wait for the first cookie rule');
  assert.equal(e.sent.some(m => m.id === 'second' && m.error), false, 'waiting was counted as a timeout');
  finishFirst();
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(e.sent.some(m => m.id === 'second' && m.error), false);
  assert.ok(e.sent.some(m => m.id === 'second' && m.stream === 'start'));
});
