// live_track_edit over a fake bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trackEdit, toArgb, addBus } from '../src/tracks.js';

function bridge() {
  const tracks = [
    { name: 'Vox', channel: 'Vox', color: '#dd6105' },
    { name: 'Gtr', channel: 'Gtr', color: '#00ff00' },
    { name: 'Dup', channel: 'Dup' }, { name: 'Dup', channel: 'Dup' },
  ];
  let selected = ['Gtr'];
  const calls = [];
  const call = async (op, args) => {
    calls.push([op, args]);
    switch (op) {
      case 'tracks': return tracks.filter((t) => t.name.includes(args.name));
      case 'song': return { selectedTracks: [...selected], trackCount: tracks.length };
      case 'selectTrack':
        if (!tracks.some((t) => t.name === args.name)) throw new Error(`no track named ${args.name}`);
        selected = args.exclusive === false ? [...selected, args.name] : [args.name];
        return { selected };
      case 'setChannelLabel': { const t = tracks.find((x) => x.channel === args.channel); t.name = t.channel = args.name; return { after: args.name }; }
      case 'setChannelColor': tracks.find((x) => x.channel === args.channel).color = `#${(args.argb & 0xffffff).toString(16).padStart(6, '0')}`; return { after: args.argb };
      case 'command': if (args.name === 'Remove Track') tracks.splice(tracks.findIndex((t) => t.name === selected[0]), 1); return { executed: true };
      default: throw new Error(`unexpected ${op}`);
    }
  };
  return { call, tracks, calls, selected: () => selected };
}

test('toArgb: "#rrggbb" to signed opaque ARGB', () => {
  assert.equal(toArgb('#0000ff'), 0xff0000ff | 0);
  assert.equal(toArgb('dd6105'), (0xffdd6105 | 0));
  assert.throws(() => toArgb('blue'), /#rrggbb/);
});

test('rename and color go through the channel; before values reported', async () => {
  const b = bridge();
  assert.deepEqual((await trackEdit(b.call, { track: 'Vox', action: 'rename', name: 'Lead Vox' })).renamed, { before: 'Vox', after: 'Lead Vox' });
  const c = await trackEdit(b.call, { track: 'Lead Vox', action: 'color', color: '#0000ff' });
  assert.deepEqual([c.before, c.after], ['#dd6105', '#0000ff']);
  await assert.rejects(trackEdit(b.call, { track: 'Dup', action: 'rename', name: 'x' }), /ambiguous/);
  await assert.rejects(trackEdit(b.call, { track: 'Nope', action: 'color', color: '#000000' }), /no track named Nope/);
  await assert.rejects(trackEdit(b.call, { track: 'Gtr', action: 'rename' }), /needs name/);
});

test('addBus: selects the tracks, runs the command, reports the new channel and routing, restores selection', async () => {
  const b = bridge();
  let chans = [{ label: 'Vox', output: 'Main' }, { label: 'Gtr', output: 'Main' }];
  const call = async (op, a) => {
    if (op === 'channels') return chans;
    if (op === 'command' && a.name === 'Add Bus for Selected Channels') {
      chans = [...chans.map((c) => ({ ...c, output: 'Bus 1' })), { label: 'Bus 1', output: 'Main' }];
      return { executed: true };
    }
    return b.call(op, a);
  };
  const r = await addBus(call, { tracks: ['Vox', 'Gtr'] });
  assert.deepEqual(r.added, ['Bus 1']);
  assert.deepEqual(r.routed, [{ channel: 'Vox', output: 'Bus 1' }, { channel: 'Gtr', output: 'Bus 1' }]);
  assert.deepEqual(b.selected(), ['Gtr'], 'selection put back');
  await assert.rejects(addBus(call, { tracks: [] }), /one or more/);
  await assert.rejects(addBus(call, { tracks: ['Vox'], kind: 'aux' }), /bus or vca/);
  await assert.rejects(addBus(call, { tracks: ['Nope'] }), /no track named Nope/);
});

test('remove selects the track, removes it and keeps the rest of the selection', async () => {
  const b = bridge();
  const r = await trackEdit(b.call, { track: 'Vox', action: 'remove' });
  assert.equal(r.removed, 'Vox');
  assert.ok(!b.tracks.some((t) => t.name === 'Vox'));
  assert.deepEqual(b.selected(), ['Gtr']);
});

// The 2026-12-05 fix: Keys played the Bass's Mai Tai; point it at Mai Tai 2.
test('instrument: connects through the track edit task and reads the track back; refusals are errors', async () => {
  const b = bridge();
  const inst = (name, number, channel) => ({ name, number, preset: 'default', presetEdited: false, channel, input: 'Synth Input' });
  b.tracks.push({ name: 'Keys', channel: 'Keys', instrument: inst('Mai Tai', 2, 'Bass') });
  const rack = { 'Mai Tai': inst('Mai Tai', 2, 'Bass'), 'Mai Tai 2': inst('Mai Tai 2', 3, 'Keys') };
  let connects = true;
  const ops = [];
  const call = async (op, a) => {
    if (op !== 'trackTask') return b.call(op, a);
    ops.push(a.ops[0]);
    const { track, instrument } = a.ops[0];
    if (!rack[instrument]) return { results: [{ op: 'setInstrument', error: `no instrument named ${instrument}` }] };
    if (connects) b.tracks.find((t) => t.name === track).instrument = rack[instrument];
    return { results: [{ op: 'setInstrument', track, instrument, number: rack[instrument].number, connected: connects }] };
  };
  const r = await trackEdit(call, { track: 'Keys', action: 'instrument', instrument: 'Mai Tai 2' });
  assert.deepEqual(ops, [{ op: 'setInstrument', track: 'Keys', instrument: 'Mai Tai 2' }]);
  assert.deepEqual([r.before.name, r.before.channel, r.after.name, r.after.channel], ['Mai Tai', 'Bass', 'Mai Tai 2', 'Keys']);
  assert.match(r.note, /"Mai Tai"/);
  await trackEdit(call, { track: 'Keys', action: 'instrument', instrument: 3, port: 1 }).catch(() => {});
  assert.deepEqual(ops[1], { op: 'setInstrument', track: 'Keys', instrument: '3', port: 1 });
  await assert.rejects(trackEdit(call, { track: 'Keys', action: 'instrument', instrument: 'Juno' }), /no instrument named Juno/);
  await assert.rejects(trackEdit(call, { track: 'Keys', action: 'instrument' }), /needs instrument/);
  await assert.rejects(trackEdit(call, { track: 'Vox', action: 'instrument', instrument: 'Mai Tai' }), /Vox is not an instrument track/);
  connects = false;
  await assert.rejects(trackEdit(call, { track: 'Keys', action: 'instrument', instrument: 'Mai Tai' }), /did not connect Keys to Mai Tai: it plays Mai Tai 2/);
});
