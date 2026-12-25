// BridgeCore.js (runs inside Studio One) against a fake host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHost, loadCore, MAILBOX } from './helpers/s1host.js';

const COMMANDS = [
  { category: 'Transport', name: 'Start', enabled: true },
  { category: 'Transport', name: 'Stop', enabled: true },
  { category: 'Edit', name: 'Delete', enabled: false },
];

function setup({ allowEval = false } = {}) {
  const host = fakeHost({ commands: COMMANDS });
  const { get } = loadCore({ host, config: { mailbox: MAILBOX, allowEval } });
  const Bridge = get('Bridge');
  const bridge = new Bridge({ mailbox: MAILBOX, allowEval }, null);
  let n = 0;
  const ask = (op, args) => {
    const id = `req-${++n}`;
    host.client.write('request.json', { id, op, args });
    bridge.tick('test');
    const res = host.client.read('response.json');
    assert.equal(res.id, id, 'answered this request');
    return res;
  };
  return { host, bridge, ask, get };
}

test('startup writes status.json (with the BOM Studio One writes)', () => {
  const { host, bridge } = setup();
  assert.ok(host.client.raw('status.json').startsWith('﻿'));
  const s = host.client.read('status.json');
  assert.equal(s.protocol, 1);
  assert.equal(s.session, bridge.session);
  assert.match(s.session, /^[0-9a-f]{32}$/);
  assert.equal(s.allowEval, false);
});

test('close marks status closed', () => {
  const { host, bridge } = setup();
  bridge.close();
  assert.equal(host.client.read('status.json').closed, true);
});

test('ping answers with the session', () => {
  const { ask, bridge } = setup();
  const res = ask('ping');
  assert.equal(res.ok, true);
  assert.equal(res.result.pong, true);
  assert.equal(res.result.session, bridge.session);
  assert.equal(typeof res.ms, 'number');
});

test('each request id is answered once; no request, no response', () => {
  const { host, bridge } = setup();
  bridge.tick();
  assert.equal(host.client.raw('response.json'), undefined);
  host.client.write('request.json', { id: 'a', op: 'ping' });
  bridge.tick();
  const first = host.client.raw('response.json');
  host.files.delete(MAILBOX + 'response.json');
  bridge.tick();
  assert.equal(host.client.raw('response.json'), undefined, 'same id is not answered twice');
  assert.ok(first);
});

test('two bridges on one mailbox run a request once (device added twice)', () => {
  const host = fakeHost({ commands: COMMANDS });
  const { get } = loadCore({ host, config: { mailbox: MAILBOX } });
  const Bridge = get('Bridge');
  const a = new Bridge({ mailbox: MAILBOX }, null);
  const b = new Bridge({ mailbox: MAILBOX }, null);
  let runs = 0;
  for (const br of [a, b]) {
    const handle = br.handle.bind(br);
    br.handle = (op, args) => { runs++; return handle(op, args); };
  }
  for (const id of ['x', 'y']) {
    host.client.write('request.json', { id, op: 'ping' });
    a.tick('midi');
    b.tick('midi');
    a.tick('midi'); // the client nudges again until it reads the response
    b.tick('midi');
    const res = host.client.read('response.json');
    assert.equal(res.id, id);
    assert.equal(res.session, a.session, 'answered by the bridge that claimed it');
  }
  assert.equal(runs, 2, 'one run per request, not one per bridge');
  // Whichever bridge wakes first takes it.
  host.client.write('request.json', { id: 'z', op: 'ping' });
  b.tick('midi');
  a.tick('midi');
  assert.equal(host.client.read('response.json').session, b.session);
  assert.equal(runs, 3);
});

test('ticks are counted per clock source', () => {
  const { host, bridge } = setup();
  bridge.tick('midi');
  bridge.tick('midi');
  bridge.beat(true);
  assert.equal(host.client.read('status.json').clocks.midi, 2);
});

test('malformed requests are ignored', () => {
  const { host, bridge } = setup();
  host.files.set(MAILBOX + 'request.json', '{"id": "half-writ');
  bridge.tick();
  host.client.write('request.json', { op: 'ping' }); // no id
  bridge.tick();
  assert.equal(host.client.raw('response.json'), undefined);
});

test('unknown op and missing mixer are errors, not crashes', () => {
  const { ask } = setup();
  assert.deepEqual([ask('nope').ok, ask('nope').error], [false, 'unknown op: nope']);
  assert.equal(ask('channels').ok, false);
});

test('command: runs, checks without running, and rejects unknown commands', () => {
  const { ask, host } = setup();
  assert.deepEqual(ask('command', { category: 'Transport', name: 'Start' }).result, { executed: true });
  assert.deepEqual(ask('command', { category: 'Edit', name: 'Delete' }).result, { executed: false });
  assert.deepEqual(ask('command', { category: 'Transport', name: 'Stop', checkOnly: true }).result, { enabled: true });
  assert.deepEqual(ask('command', { category: 'Edit', name: 'Delete', checkOnly: true }).result, { enabled: false });
  assert.deepEqual(host.executed.map((e) => e.command), ['Transport/Start'], 'check-only never executes');
  const unknown = ask('command', { category: 'View', name: 'Mixer' });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown command: View\/Mixer/);
  assert.match(ask('command', { category: 'View' }).error, /required/);
});

test('File/Close is deferred until the bridge call has returned (it crashed Studio One run inline, mp-4st)', () => {
  const host = fakeHost({ commands: [{ category: 'File', name: 'Close', enabled: true }, { category: 'File', name: 'Revert', enabled: false }, ...COMMANDS] });
  const { get } = loadCore({ host, config: { mailbox: MAILBOX } });
  const bridge = new (get('Bridge'))({ mailbox: MAILBOX }, null);
  let closedDuringCall = false;
  const ask = (id, op, args) => {
    host.client.write('request.json', { id, op, args });
    bridge.tick('test');
    closedDuringCall ||= host.executed.some((e) => e.command === 'File/Close');
    return host.client.read('response.json');
  };
  const r = ask('a', 'command', { category: 'File', name: 'Close' });
  assert.deepEqual(r.result, { executed: true, deferred: true });
  assert.equal(closedDuringCall, false, 'nothing closed while the script was running');
  assert.deepEqual(host.deferred.map((d) => d.command), ['File/Close']);
  host.runDeferred();
  assert.deepEqual(host.executed.map((e) => e.command), ['File/Close']);
  // A disabled closing command is not queued; other commands still run inline.
  assert.deepEqual(ask('b', 'command', { category: 'File', name: 'Revert' }).result, { executed: false, deferred: true });
  assert.equal(host.deferred.length, 0);
  assert.deepEqual(ask('c', 'command', { category: 'Transport', name: 'Start' }).result, { executed: true });
  // closeSong is File/Close, deferred, and an error when it cannot run.
  assert.deepEqual(ask('d', 'closeSong', {}).result, { executed: true, deferred: true });
  assert.deepEqual(ask('e', 'ping', {}).result.features, ['closeSong', 'instrumentParams', 'noteFx', 'channelSettings', 'songKey', 'timeEdit', 'setSongKey']);
});

test('closeSong refuses when File/Close is disabled, and a host without deferCommand never closes inline', () => {
  const host = fakeHost({ commands: [{ category: 'File', name: 'Close', enabled: false }] });
  const { get } = loadCore({ host, config: { mailbox: MAILBOX } });
  const bridge = new (get('Bridge'))({ mailbox: MAILBOX }, null);
  host.client.write('request.json', { id: 'a', op: 'closeSong', args: {} });
  bridge.tick();
  assert.match(host.client.read('response.json').error, /File\/Close is not available/);
  const old = fakeHost({ commands: [{ category: 'File', name: 'Close', enabled: true }] });
  delete old.Host.GUI.Commands.deferCommand;
  const b2 = new (loadCore({ host: old, config: { mailbox: MAILBOX } }).get('Bridge'))({ mailbox: MAILBOX }, null);
  old.client.write('request.json', { id: 'b', op: 'command', args: { category: 'File', name: 'Close' } });
  b2.tick();
  assert.match(old.client.read('response.json').error, /cannot be run safely/);
  assert.deepEqual(old.executed, []);
});

test('command arguments are passed as Host.Attributes', () => {
  const { ask, host } = setup();
  ask('command', { category: 'Transport', name: 'Start', args: ['State', true] });
  assert.deepEqual(JSON.parse(JSON.stringify(host.executed[0].args)), { pairs: ['State', true] }); // vm-realm array
});

test('listCommands: all, filtered, and with enabled state', () => {
  const { ask } = setup();
  assert.equal(ask('listCommands').result.length, 3);
  assert.deepEqual(ask('listCommands', { filter: 'transport' }).result.map((c) => c.name), ['Start', 'Stop']);
  assert.deepEqual(ask('listCommands', { filter: 'delete', withState: true }).result, [{ category: 'Edit', name: 'Delete', enabled: false }]);
});

test('eval is refused unless allowEval', () => {
  const { ask } = setup();
  const res = ask('eval', { code: 'return 1' });
  assert.equal(res.ok, false);
  assert.match(res.error, /eval is disabled/);
});

test('eval runs with Host in scope and reports thrown errors', () => {
  const { ask } = setup({ allowEval: true });
  assert.equal(ask('eval', { code: 'return 1 + 1' }).result, 2);
  assert.equal(ask('eval', { code: 'return typeof Host.GUI.Commands.findCommand' }).result, 'function');
  const boom = ask('eval', { code: 'throw new Error("boom")' });
  assert.deepEqual([boom.ok, boom.error], [false, 'boom']);
});

test('describe turns host-like objects into JSON-safe data', () => {
  const { get } = setup();
  const describe = get('describe');
  assert.equal(describe(undefined), '<undefined>');
  assert.equal(describe(() => 1), '<function>');
  assert.deepEqual(describe([1, 'a', null]), [1, 'a', null]);
  const cyclic = { name: 'track' };
  cyclic.self = cyclic;
  const d = describe(cyclic, 1);
  assert.equal(d.name, 'track');
  assert.equal(d.self, '<object>', 'depth-limited instead of throwing on cycles');
});
