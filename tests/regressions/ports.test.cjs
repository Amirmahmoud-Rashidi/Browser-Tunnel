// Port selection regressions: busy-port listing, port checks, and moving the listener.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { parseListeningPorts, parseTasklist, listBusyPorts, checkPortFree } = require('../../native-host/core/port-tools');
const { handleControlMessage } = require('../../native-host/core/control');
const { proxy, request } = require('../helpers/network.cjs');

const NETSTAT = [
  'Active Connections', '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       900',
  '  TCP    127.0.0.1:8765         0.0.0.0:0              LISTENING       4242',
  '  TCP    [::]:135               [::]:0                 LISTENING       900',
  '  TCP    127.0.0.1:50000        127.0.0.1:8765         ESTABLISHED     77',
].join('\r\n');

test('netstat output lists each listening port once per process', () => {
  assert.deepEqual(parseListeningPorts(NETSTAT), [
    { port: 135, pid: 900, address: '0.0.0.0' },
    { port: 8765, pid: 4242, address: '127.0.0.1' },
  ]);
});

test('tasklist CSV output maps process IDs to image names', () => {
  const names = parseTasklist('"node.exe","4242","Console","1","40,000 K"\r\n"svchost.exe","900","Services","0","9,000 K"\r\nINFO: junk\r\n');
  assert.equal(names.get(4242), 'node.exe');
  assert.equal(names.get(900), 'svchost.exe');
  assert.equal(names.size, 2);
});

test('busy port list pairs netstat ports with process names', () => {
  const exec = command => {
    if (command.startsWith('netstat')) return NETSTAT;
    if (command.startsWith('tasklist')) return '"node.exe","4242","Console","1","40,000 K"\r\n';
    throw new Error(command);
  };
  assert.deepEqual(listBusyPorts({ exec }), [
    { port: 135, pid: 900, address: '0.0.0.0', name: '' },
    { port: 8765, pid: 4242, address: '127.0.0.1', name: 'node.exe' },
  ]);
});

test('busy port list still works when tasklist fails', () => {
  const exec = command => {
    if (command.startsWith('netstat')) return NETSTAT;
    throw new Error('tasklist unavailable');
  };
  assert.equal(listBusyPorts({ exec })[1].name, '');
});

test('port check reports a held port as busy and a released port as free', async () => {
  const holder = net.createServer();
  holder.listen(0, '127.0.0.1');
  await once(holder, 'listening');
  const port = holder.address().port;
  assert.equal(await checkPortFree(port), false);
  await new Promise(resolve => holder.close(resolve));
  assert.equal(await checkPortFree(port), true);
});

test('control replies report busy ports, the current port, and check results', async () => {
  const sent = [];
  const dispatcher = { getState: () => ({ listening: true, route: 'chrome', listenError: null, port: 8765 }) };
  const options = {
    dispatcher, send: message => sent.push(message),
    listBusy: async () => [{ port: 135, pid: 900, name: '' }],
    checkFree: async port => port !== 9000,
  };
  await handleControlMessage({ id: 'l', control: 'listPorts' }, options);
  assert.deepEqual(sent.at(-1), { control: 'reply', id: 'l', ok: true, busy: [{ port: 135, pid: 900, name: '' }], current: 8765 });

  await handleControlMessage({ id: 'c', control: 'checkPort', port: 8765 }, options);
  assert.deepEqual(sent.at(-1), { control: 'reply', id: 'c', ok: true, port: 8765, free: true, ours: true });

  await handleControlMessage({ id: 'b', control: 'checkPort', port: 9000 }, options);
  assert.deepEqual(sent.at(-1), { control: 'reply', id: 'b', ok: true, port: 9000, free: false, ours: false });
});

test('port change is refused when the port is busy or invalid and applied when free', async () => {
  const sent = [];
  const moves = [];
  let port = 8765;
  const dispatcher = {
    getState: () => ({ listening: true, route: 'chrome', listenError: null, port }),
    setRoute() {}, listen() {}, close() {},
    setPort(next) { moves.push(next); port = next; },
  };
  const options = { dispatcher, send: message => sent.push(message), checkFree: async p => p !== 9000, openPath() {}, listBusy: async () => [] };

  await handleControlMessage({ id: 'busy', control: 'setSettings', port: 9000 }, options);
  assert.equal(sent.at(-1).ok, false);
  assert.match(sent.at(-1).error, /in use/);

  await handleControlMessage({ id: 'low', control: 'setSettings', port: 80 }, options);
  assert.equal(sent.at(-1).ok, false);
  assert.match(sent.at(-1).error, /between 1024 and 65535/);

  await handleControlMessage({ id: 'free', control: 'setSettings', port: 9100 }, options);
  assert.equal(sent.at(-1).ok, true);
  assert.deepEqual(moves, [9100]);
});

test('dispatcher moves the listener to a new port and serves requests there', async t => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const newPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const p = await proxy(t);
  const listening = once(p.server, 'listening');
  p.setPort(newPort);
  await listening;
  assert.equal(p.getState().port, newPort);
  const res = await request(newPort, { path: 'http://example.test/' });
  assert.equal(res.status, 200);
});
