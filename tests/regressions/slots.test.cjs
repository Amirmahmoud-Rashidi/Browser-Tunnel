'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extension, flush } = require('../helpers/harness.cjs');

// A body that never ends, like a long-lived SSE, SockJS or media stream.
const openStream = () => ({
  status: 200,
  statusText: 'OK',
  headers: new Map(),
  body: { getReader: () => ({ read: () => new Promise(() => {}) }) },
});
const emptyResponse = () => ({ status: 200, statusText: 'OK', headers: new Map(), body: null });

test('SLOT-1 open response bodies must not block later requests from starting', async () => {
  const e = await extension({ fetch: async (url) => (url.includes('/stream') ? openStream() : emptyResponse()) });
  for (let i = 0; i < 6; i++) {
    await e.port.onMessage.emit({ id: `stream${i}`, url: `https://example.test/stream${i}`, method: 'GET', headers: {} });
  }
  await e.port.onMessage.emit({ id: 'after', url: 'https://example.test/after', method: 'GET', headers: {} });
  await flush();
  assert.ok(e.sent.some((m) => m.id === 'after' && m.stream === 'start'), 'request was starved behind six open streams');
});

test('SLOT-2 fetch starts stay limited to six while response headers are pending', async () => {
  let started = 0;
  const e = await extension({ fetch: async () => { started++; return new Promise(() => {}); } });
  for (let i = 0; i < 7; i++) {
    await e.port.onMessage.emit({ id: `wait${i}`, url: `https://example.test/wait${i}`, method: 'GET', headers: {} });
  }
  await flush();
  assert.equal(started, 6);
});
