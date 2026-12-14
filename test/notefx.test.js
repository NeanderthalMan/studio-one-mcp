// Note FX tools (src/notefx.js) over a fake bridge shaped like 5.5.2 on the Mac
// checked in so-97c.1: the picker offers Input Filter alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notePlugins, addNoteFx, noteFxParams, removeNoteFx, noteFxBridge, PRESONUS_NOTE_FX } from '../src/notefx.js';
import { NOTE_FX_PARAMS, pluginParamNames } from '../src/plugins.js';

function bridge({ offered = ['Input Filter'], removes = true } = {}) {
  const racks = { Keys: [] };
  const calls = [];
  const call = async (op, args) => {
    calls.push([op, args]);
    switch (op) {
      case 'ping': return { pong: true, features: ['closeSong', 'instrumentParams', 'noteFx'] };
      case 'plugins': assert.equal(args.kind, 'note'); return { plugins: offered };
      case 'trackTask': {
        const o = args.ops[0];
        if (!racks[o.track]) return { results: [{ op: o.op, error: `no track named ${o.track}` }] };
        racks[o.track].push(o.plugin);
        return { results: [{ op: o.op, track: o.track, added: o.plugin, key: `Slot0${racks[o.track].length}` }] };
      }
      case 'noteFx': {
        if (!racks[args.track]) throw new Error(`no track named ${args.track}`);
        return [{ track: args.track, inserts: racks[args.track].map((name, slot) => ({ slot, key: `Slot0${slot + 1}`, name, bypassed: false })) }];
      }
      case 'noteFxParams': return { track: args.track, slot: args.slot, plugin: racks[args.track][args.slot], params: args.names.map((name) => ({ name, value: 0 })), missing: [] };
      case 'removeNoteFx': {
        const plugin = racks[args.track][args.slot];
        if (removes) racks[args.track].splice(args.slot, 1);
        return { track: args.track, slot: args.slot, plugin, executed: removes };
      }
      default: throw new Error(`unexpected ${op}`);
    }
  };
  return { call, calls, racks };
}

test('the four PreSonus Note FX are known with their remote-page parameter names', () => {
  assert.deepEqual(PRESONUS_NOTE_FX, ['Arpeggiator', 'Chorder', 'Repeater', 'Input Filter']);
  const names = pluginParamNames('Input Filter', { roots: [], maps: [] });
  assert.deepEqual(names.names, ['loKey', 'hiKey', 'loVel', 'hiVel']);
  assert.deepEqual(names.sources, ['built-in Note FX names']);
  assert.ok(NOTE_FX_PARAMS.Arpeggiator.includes('playRate') && NOTE_FX_PARAMS.Arpeggiator.includes('playMode'));
  assert.deepEqual(pluginParamNames('Pro EQ', { roots: [], maps: [] }).names, [], 'other plug-ins get nothing built in');
});

test('live_plugins kind note: what Studio One offers, and the PreSonus ones this edition lacks', async () => {
  const { call } = bridge();
  const r = await notePlugins(call);
  assert.deepEqual(r.plugins, ['Input Filter']);
  assert.deepEqual(r.unavailable, ['Arpeggiator', 'Chorder', 'Repeater']);
  assert.match(r.note, /Not available in this Studio One edition/);
  assert.deepEqual(await notePlugins(call, { filter: 'arp' }), { plugins: [], unavailable: ['Arpeggiator'], note: 'Not available in this Studio One edition, so they cannot be added: Arpeggiator.' });
  const all = await notePlugins(bridge({ offered: ['Arpeggiator', 'Chorder', 'Repeater', 'Input Filter'] }).call);
  assert.deepEqual([all.plugins.length, all.unavailable, all.note], [4, undefined, undefined]);
});

test('addNoteFx goes through the track edit task with the offered name and lists the rack after', async () => {
  const { call, calls } = bridge();
  const r = await addNoteFx(call, { track: 'Keys', plugin: 'input filter' });
  assert.deepEqual(r, { track: 'Keys', added: 'Input Filter', inserts: [{ slot: 0, key: 'Slot01', name: 'Input Filter', bypassed: false }], note: 'One live_undo removes it.' });
  assert.deepEqual(calls.find(([op]) => op === 'trackTask')[1], { ops: [{ op: 'addNoteFx', track: 'Keys', plugin: 'Input Filter' }] });
});

test('addNoteFx refuses a Note FX this edition lacks, by name, before touching Studio One', async () => {
  const { call, calls } = bridge();
  await assert.rejects(addNoteFx(call, { track: 'Keys', plugin: 'Arpeggiator' }), /Arpeggiator is not available in this Studio One edition: Studio One offers only Input Filter here/);
  await assert.rejects(addNoteFx(call, { track: 'Keys', plugin: 'chorder' }), /Chorder is not available in this Studio One edition/);
  await assert.rejects(addNoteFx(call, { track: 'Keys', plugin: 'Pro EQ' }), /no Note FX named Pro EQ \(live_plugins with kind "note" lists them: Input Filter\)/);
  assert.equal(calls.filter(([op]) => op === 'trackTask').length, 0);
  await assert.rejects(addNoteFx(call, { track: 'Nope', plugin: 'Input Filter' }), /no track named Nope/);
});

test('noteFxParams reads the built-in names (filtered), or exactly the ones given', async () => {
  const { call, racks } = bridge();
  racks.Keys.push('Input Filter');
  const r = await noteFxParams(call, { track: 'Keys', slot: 0, filter: 'key' });
  assert.deepEqual([r.plugin, r.params.map((p) => p.name)], ['Input Filter', ['loKey', 'hiKey']]);
  const given = await noteFxParams(call, { track: 'Keys', slot: 0, params: ['loVel'] });
  assert.deepEqual(given.missing, []);
  assert.match((await noteFxParams(call, { track: 'Keys', slot: 0, filter: 'zzz' })).note, /no parameter name contains "zzz"/);
  await assert.rejects(noteFxParams(call, { track: 'Keys', slot: 3 }), /no Note FX in slot 3 on Keys/);
});

test('removeNoteFx checks with a fresh listing that the slot went', async () => {
  const b = bridge();
  b.racks.Keys.push('Input Filter', 'Input Filter');
  const r = await removeNoteFx(b.call, { track: 'Keys', slot: 0 });
  assert.deepEqual([r.removed, r.inserts.length], ['Input Filter', 1]);
  const stuck = bridge({ removes: false });
  stuck.racks.Keys.push('Input Filter');
  await assert.rejects(removeNoteFx(stuck.call, { track: 'Keys', slot: 0 }), /Studio One did not remove Input Filter from slot 0 on Keys \(it refused Device\/Remove\)/);
  await assert.rejects(removeNoteFx(b.call, { track: 'Keys', slot: 4 }), /no Note FX in slot 4/);
});

test('a device older than the Note FX ops says to reinstall, not "unknown op"', async () => {
  // An older device: its ping lacks the feature, and kind "note" lists the audio effects.
  const old = async (op) => {
    if (op === 'ping') return { pong: true, features: ['closeSong', 'instrumentParams'] };
    if (op === 'plugins') return { plugins: ['Pro EQ'] };
    if (op === 'trackTask') return { results: [{ op: 'addNoteFx', error: 'unknown op addNoteFx' }] };
    throw new Error(`unknown op: ${op}`);
  };
  const nfx = noteFxBridge(old);
  await assert.rejects(nfx('noteFx', { track: 'Keys' }), /predates Note FX: run npm run install-device, then restart Studio One/);
  await assert.rejects(addNoteFx(nfx, { track: 'Keys', plugin: 'Pro EQ' }), /predates Note FX/);
  await assert.rejects(notePlugins(nfx), /predates Note FX/);
  // A new bridge with an old edit task (the extension not reinstalled).
  const newBridge = async (op, a) => (op === 'ping' ? { features: ['noteFx'] } : op === 'plugins' ? { plugins: ['Input Filter'] } : old(op, a));
  await assert.rejects(addNoteFx(noteFxBridge(newBridge), { track: 'Keys', plugin: 'Input Filter' }), /predates Note FX/);
  await assert.rejects(noteFxBridge(async () => { throw new Error('no song open'); })('noteFx', {}), /^Error: no song open$/);
});
