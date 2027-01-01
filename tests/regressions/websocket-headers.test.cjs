'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extension, FakeWebSocket, flush, plain } = require('../helpers/harness.cjs');

function firefoxHeaders(e, url, originUrl = e.chrome.runtime.getURL('_generated_background_page.html')) {
  return e.chrome.webRequest.onBeforeSendHeaders.registrations[0].fn({
    url, originUrl, requestHeaders: [{ name: 'Origin', value: 'browser-origin' },
      { name: 'Sec-WebSocket-Key', value: 'browser-key' }],
  });
}

for (const firefox of [false, true]) {
  const browser = firefox ? 'Firefox' : 'Chrome';

  test(`${browser} forwards custom WebSocket headers without replacing managed handshake headers`, async () => {
    const rules = new Map(), sockets = [];
    class Probe extends FakeWebSocket {
      constructor(...args) {
        super(...args);
        this.rules = plain([...rules.values()]);
        sockets.push(this);
      }
    }
    const e = await extension({ firefox, sessionRules: rules, WebSocket: Probe });
    await e.port.onMessage.emit({ id: 'auth', kind: 'ws-open', url: 'wss://example.test/Chat',
      headers: { Authorization: 'Bearer synthetic', Cookie: 'sid=test', Origin: 'https://client.test',
        'X-Test': 'value', 'Sec-WebSocket-Protocol': 'chat', 'Sec-WebSocket-Key': 'ignored',
        Host: 'ignored', Connection: 'upgrade', 'Proxy-Authorization': 'ignored' } });
    await flush();
    const [socket] = sockets;
    assert.ok(socket);
    assert.deepEqual(plain(socket.protocols), ['chat']);
    if (firefox) {
      assert.equal(firefoxHeaders(e, 'wss://example.test/chat'), undefined);
      assert.equal(firefoxHeaders(e, socket.url, 'https://other.test/'), undefined);
      const result = firefoxHeaders(e, socket.url);
      assert.deepEqual(Object.fromEntries(result.requestHeaders.map(h => [h.name.toLowerCase(), h.value])), {
        'sec-websocket-key': 'browser-key', authorization: 'Bearer synthetic',
        cookie: 'sid=test', origin: 'https://client.test', 'x-test': 'value',
      });
      assert.equal(firefoxHeaders(e, socket.url), undefined, 'credentials must not be reused');
    } else {
      const [rule] = socket.rules;
      assert.deepEqual(Object.fromEntries(rule.action.requestHeaders.map(h => [h.header, h.value])), {
        authorization: 'Bearer synthetic', cookie: 'sid=test', origin: 'https://client.test', 'x-test': 'value',
      });
      assert.equal(rule.condition.isUrlFilterCaseSensitive, true);
      assert.deepEqual(rule.condition.resourceTypes, ['websocket']);
      assert.equal(new RegExp(rule.condition.regexFilter).test('wss://example.test/chat'), false);
    }
    socket.open('chat');
    await flush();
    assert.equal(rules.size, 0);
    assert.ok(e.sent.some(m => m.id === 'auth' && m.wsAccepted));
  });

  test(`${browser} isolates simultaneous same-URL WebSocket handshakes including headerless ones`, async () => {
    const rules = new Map(), sockets = [];
    class Probe extends FakeWebSocket {
      constructor(...args) {
        super(...args);
        this.rules = plain([...rules.values()]);
        sockets.push(this);
      }
    }
    const e = await extension({ firefox, sessionRules: rules, WebSocket: Probe });
    const url = 'wss://example.test/same';
    await e.port.onMessage.emit({ id: 'one', kind: 'ws-open', url, headers: { authorization: 'first' } });
    await e.port.onMessage.emit({ id: 'two', kind: 'ws-open', url, headers: {} });
    await e.port.onMessage.emit({ id: 'three', kind: 'ws-open', url, headers: { authorization: 'third' } });
    await flush();
    assert.equal(sockets.length, 1);
    if (firefox) {
      assert.equal(firefoxHeaders(e, url).requestHeaders.find(h => h.name === 'authorization').value, 'first');
    } else {
      assert.equal(sockets[0].rules[0].action.requestHeaders[0].value, 'first');
    }
    sockets[0].open();
    await flush();
    assert.equal(sockets.length, 2);
    if (firefox) {
      assert.equal(firefoxHeaders(e, url).requestHeaders.some(h => h.name === 'authorization'), false);
    } else {
      assert.deepEqual(sockets[1].rules, []);
    }
    sockets[1].open();
    await flush();
    assert.equal(sockets.length, 3);
    if (firefox) {
      assert.equal(firefoxHeaders(e, url).requestHeaders.find(h => h.name === 'authorization').value, 'third');
    } else {
      assert.equal(sockets[2].rules[0].action.requestHeaders[0].value, 'third');
    }
    sockets[2].open();
    await flush();
    assert.equal(rules.size, 0);
  });

  test(`${browser} cleans up rejected and cancelled WebSocket handshakes`, async () => {
    const rules = new Map(), sockets = [];
    class Probe extends FakeWebSocket {
      constructor(...args) { super(...args); sockets.push(this); }
    }
    const e = await extension({ firefox, sessionRules: rules, WebSocket: Probe });
    const url = 'wss://example.test/cancel';
    await e.port.onMessage.emit({ id: 'first', kind: 'ws-open', url, headers: { authorization: 'first' } });
    await flush();
    await e.port.onMessage.emit({ id: 'cancelled', kind: 'ws-open', url, headers: { authorization: 'second' } });
    await e.port.onMessage.emit({ id: 'cancelled', wsClose: { code: 1000 } });
    await e.port.onMessage.emit({ id: 'first', wsClose: { code: 1000 } });
    await flush();
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].closed.length, 1);
    assert.equal(rules.size, 0);
    await e.port.onMessage.emit({ id: 'error', kind: 'ws-open', url, headers: { authorization: 'third' } });
    await flush();
    sockets[1].onerror({});
    await flush();
    assert.equal(rules.size, 0);
    assert.ok(e.sent.some(m => m.id === 'error' && m.wsError));
  });

  if (!firefox) test(`${browser} fails closed if a WebSocket header rule cannot be removed`, async () => {
    const rules = new Map(), sockets = [];
    class Probe extends FakeWebSocket {
      constructor(...args) { super(...args); sockets.push(this); }
    }
    const e = await extension({ firefox, sessionRules: rules, WebSocket: Probe });
    const dnr = e.chrome.declarativeNetRequest;
    const update = dnr.updateSessionRules;
    dnr.updateSessionRules = async options => {
      if (options.removeRuleIds?.length) throw new Error('synthetic removal failure');
      return update(options);
    };
    const url = 'wss://example.test/failure';
    await e.port.onMessage.emit({ id: 'one', kind: 'ws-open', url, headers: { authorization: 'secret' } });
    await flush();
    await e.port.onMessage.emit({ id: 'two', kind: 'ws-open', url, headers: {} });
    sockets[0].open();
    await flush();
    assert.equal(sockets.length, 1);
    assert.ok(e.sent.some(m => m.id === 'one' && m.wsError));
    assert.ok(e.sent.some(m => m.id === 'two' && m.wsError));
    assert.equal(JSON.stringify(e.sent).includes('secret'), false);
  });

  if (!firefox) test(`${browser} reports header-rule installation failure without opening a socket`, async () => {
    const rules = new Map(), sockets = [];
    class Probe extends FakeWebSocket {
      constructor(...args) { super(...args); sockets.push(this); }
    }
    const e = await extension({ firefox, sessionRules: rules, WebSocket: Probe });
    const dnr = e.chrome.declarativeNetRequest, update = dnr.updateSessionRules;
    dnr.updateSessionRules = async options => {
      if (options.addRules?.length) throw new Error('synthetic installation failure');
      return update(options);
    };
    await e.port.onMessage.emit({ id: 'bad', kind: 'ws-open', url: 'wss://example.test/',
      headers: { authorization: 'secret' } });
    await flush();
    assert.equal(sockets.length, 0);
    assert.equal(rules.size, 0);
    assert.ok(e.sent.some(m => m.id === 'bad' && m.wsError));
    assert.equal(JSON.stringify(e.sent).includes('secret'), false);
  });

  test(`${browser} cleans up if constructing a WebSocket fails`, async () => {
    class InvalidWebSocket extends FakeWebSocket {
      constructor() { throw new Error('synthetic constructor failure'); }
    }
    const rules = new Map();
    const e = await extension({ firefox, sessionRules: rules, WebSocket: InvalidWebSocket });
    await e.port.onMessage.emit({ id: 'invalid', kind: 'ws-open', url: 'wss://example.test/',
      headers: { authorization: 'secret' } });
    await flush();
    assert.equal(rules.size, 0);
    assert.ok(e.sent.some(m => m.id === 'invalid' && m.wsError));
    if (firefox) assert.equal(e.get('wsPendingHeaders.size'), 0);
  });
}

test('Firefox fails closed when the browser does not apply requested WebSocket headers', async () => {
  const sockets = [];
  class Probe extends FakeWebSocket {
    constructor(...args) { super(...args); sockets.push(this); }
  }
  const e = await extension({ firefox: true, WebSocket: Probe });
  await e.port.onMessage.emit({ id: 'missing', kind: 'ws-open', url: 'wss://example.test/',
    headers: { authorization: 'synthetic' } });
  await flush();
  sockets[0].open();
  await flush();
  assert.equal(e.sent.some(m => m.id === 'missing' && m.wsAccepted), false);
  assert.match(e.sent.find(m => m.id === 'missing' && m.wsError).wsError, /could not apply/);
  assert.equal(sockets[0].closed.length, 1);
  assert.equal(e.get('wsPendingHeaders.size'), 0);
});

test('Chrome cancels a handshake while its offscreen document is starting', async () => {
  const rules = new Map(), sockets = [];
  class Probe extends FakeWebSocket {
    constructor(...args) { super(...args); sockets.push(this); }
  }
  const e = await extension({ sessionRules: rules, WebSocket: Probe });
  let ready;
  e.chrome.offscreen.createDocument = () => new Promise(resolve => { ready = resolve; });
  await e.port.onMessage.emit({ id: 'wait', kind: 'ws-open', url: 'wss://example.test/',
    headers: { authorization: 'synthetic' } });
  await flush();
  assert.ok(ready);
  await e.port.onMessage.emit({ id: 'wait', wsClose: { code: 1000 } });
  ready();
  await flush();
  assert.equal(sockets.length, 0);
  assert.equal(rules.size, 0);
});
