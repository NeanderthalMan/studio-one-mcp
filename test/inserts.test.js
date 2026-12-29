// live_undo's report, live_remove_plugin and live_move_insert (so-1dj7z).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveEditSong } from '../src/reload.js';
import { fakeStudioOne } from './helpers/studioone.js';
import { watchEdits, addInsert, undo, removePlugin, moveInsertXml, describeChanges } from '../src/inserts.js';
import { fakeHost, loadTrackEdit } from './helpers/inserthost.js';

const wait = async () => {};
const opts = { wait };

// A song with one channel and an undo stack of whole states. A fader change goes
// on the stack only when `flush` runs or after the next edit: Studio One's late
// mixer step.
function song({ inserts = ['Compressor'], stuck = false } = {}) {
  let state = { volume: 1, inserts: [...inserts] };
  let past = [];
  let future = [];
  let late = null;
  const log = [];
  const edit = (fn) => { past.push(structuredClone(state)); future = []; fn(state); };
  const settle = () => {
    if (!late) return;
    const to = state.volume;
    past = past.map((p, i) => (i >= late.at ? { ...p, volume: late.from } : p));
    past.push({ ...structuredClone(state), volume: late.from });
    state.volume = to;
    late = null;
  };
  const task = (o) => {
    if (o.op === 'markers') return { markers: [] };
    if (o.op === 'sections') return { sections: [] };
    if (o.op === 'addPlugin') { edit((s) => s.inserts.push(o.plugin)); settle(); return { channel: o.channel, added: o.plugin }; }
    if (o.op === 'removePlugin') { if (!stuck) edit((s) => s.inserts.splice(s.inserts.indexOf(o.name), 1)); return { removing: o.name }; }
    return { error: `unknown op ${o.op}` };
  };
  const step = (a, b) => { if (!a.length) return { done: 0 }; b.push(structuredClone(state)); state = a.pop(); return { done: 1 }; };
  const call = async (op, args = {}) => {
    log.push(op === 'trackTask' ? args.ops[0].op : op);
    switch (op) {
      case 'song': return { title: 'S', fileUrl: 'file:///S.song', transport: { tempo: 120, loop: false, loopRange: { start: { seconds: 0 }, end: { seconds: 1 } } } };
      case 'tracks': return [{ name: 'Guitar', events: [] }];
      case 'channels': return [{ label: 'Guitar', volume: state.volume }];
      case 'inserts': return [{ channel: 'Guitar', inserts: state.inserts.map((name, slot) => ({ slot, name, bypassed: false })) }];
      case 'trackTask': return { results: args.ops.map((o) => ({ op: o.op, ...task(o) })) };
      case 'setChannel': late = { from: state.volume, at: past.length }; state.volume = args.value; return {};
      case 'setPluginParam': edit(() => {}); return {};
      case 'undo': return step(past, future);
      case 'redo': return step(future, past);
      default: throw new Error(`unexpected ${op}`);
    }
  };
  return { call: watchEdits(call), log, get state() { return state; } };
}

test('live_undo after live_add_plugin removes it and says so', async () => {
  const s = song();
  await addInsert(s.call, { channel: 'Guitar', plugin: 'Mixtool' });
  assert.deepEqual(await undo(s.call, {}, opts), { done: 1, undid: ['Mixtool removed from Guitar'] });
  assert.deepEqual(s.state.inserts, ['Compressor']);
});

test('a fader change recorded after the add: the plug-in still goes, and the fader stays', async () => {
  const s = song();
  await s.call('setChannel', { channel: 'Guitar', field: 'volume', value: 0.4 });
  await addInsert(s.call, { channel: 'Guitar', plugin: 'Mixtool' });
  const r = await undo(s.call, {}, opts);
  assert.deepEqual(r.undid, ['Mixtool removed from Guitar']);
  assert.match(r.note, /undoing it: Guitar volume 0.4 -> 1/);
  assert.equal(r.alsoChanged, undefined);
  assert.deepEqual(s.state, { volume: 0.4, inserts: ['Compressor'] });
});

test('another edit after the add makes live_undo a plain undo again', async () => {
  const s = song();
  await addInsert(s.call, { channel: 'Guitar', plugin: 'Mixtool' });
  await s.call('setPluginParam', {});
  const r = await undo(s.call, {}, opts);
  assert.equal(r.done, 1);
  assert.match(r.undid[0], /changes nothing these tools compare/);
  assert.deepEqual(s.state.inserts, ['Compressor', 'Mixtool']);
});

test('several steps are named one by one, and stop when the history runs out', async () => {
  const s = song();
  await addInsert(s.call, { channel: 'Guitar', plugin: 'Mixtool' });
  await addInsert(s.call, { channel: 'Guitar', plugin: 'Gate' });
  assert.deepEqual(await undo(s.call, { steps: 5 }, opts), { done: 2, undid: ['Gate removed from Guitar', 'Mixtool removed from Guitar'] });
  assert.deepEqual(await undo(s.call, {}, opts), { done: 0, undid: [] });
});

test('live_remove_plugin: by slot, checked, undoable; an empty slot or a refusal is an error', async () => {
  const s = song({ inserts: ['Gate', 'Compressor', 'Mixtool'] });
  const r = await removePlugin(s.call, { channel: 'Guitar', slot: 1 }, opts);
  assert.equal(r.removed, 'Compressor');
  assert.deepEqual(r.inserts.map((i) => i.name), ['Gate', 'Mixtool']);
  assert.deepEqual((await undo(s.call, {}, opts)).undid, ['Compressor added to Guitar']);
  await assert.rejects(removePlugin(s.call, { channel: 'Guitar', slot: 7 }, opts), /no insert in slot 7 on Guitar \(it has 0 Gate/);
  await assert.rejects(removePlugin(song({ stuck: true }).call, { channel: 'Guitar', slot: 0 }, opts), /did not remove Compressor/);
});

test('the removePlugin task finds the slot by device name, whatever its FX number', () => {
  const { run, removed } = loadTrackEdit(fakeHost({ FX01: 'Mixtool', FX03: 'Compressor', FX12: 'Compressor 2' }));
  assert.equal(run({ op: 'removePlugin', channel: 'Guitar', name: 'Compressor 2' }).removing, 'Compressor 2');
  assert.deepEqual(removed, ['FX12']);
  assert.match(run({ op: 'removePlugin', channel: 'Guitar', name: 'Gate' }).error, /no insert named Gate on Guitar/);
  assert.deepEqual(removed, ['FX12']);
});

const slot = (fx, name) => `<Attributes name="${fx}"><Attributes x:id="deviceData" name="${name}"/><Attributes x:id="Presets" pname="p-${name}"/></Attributes>`;
const mixer = `<AudioMixer>
<ChannelGroup name="AudioInput"><AudioInputChannel label="Guitar"><Attributes x:id="Inserts"></Attributes></AudioInputChannel></ChannelGroup>
<ChannelGroup name="AudioTrack"><AudioTrackChannel label="Guitar"><Attributes x:id="Inserts">
	${slot('FX01', 'Compressor')}
	${slot('FX03', 'Pro EQ')}
	${slot('FX02', 'Mixtool')}
</Attributes></AudioTrackChannel></ChannelGroup>
</AudioMixer>`;

test('moveInsertXml puts the gain stage first and keeps every block whole', () => {
  const r = moveInsertXml(mixer, { channel: 'Guitar', from: 2, to: 0, expect: ['Compressor', 'Pro EQ', 'Mixtool'] });
  assert.equal(r.moved, 'Mixtool');
  assert.equal(r.xml, mixer.replace(/\t<Attributes name="FX01"[\s\S]*FX02.*\n/, `\t${slot('FX02', 'Mixtool')}\n\t${slot('FX01', 'Compressor')}\n\t${slot('FX03', 'Pro EQ')}\n`));
  assert.equal(moveInsertXml(r.xml, { channel: 'Guitar', from: 0, to: 2 }).xml, mixer);
});

test('moveInsertXml refuses a missing slot, no move, or a file that differs from the running rack', () => {
  assert.throws(() => moveInsertXml(mixer, { channel: 'Guitar', from: 3, to: 0 }), /from: no insert in slot 3/);
  assert.throws(() => moveInsertXml(mixer, { channel: 'Guitar', from: 1, to: 1 }), /same slot/);
  assert.throws(() => moveInsertXml(mixer, { channel: 'Guitar', from: 1, to: 0, expect: ['Gate'] }), /has other inserts/);
});

test('describeChanges names tracks, events and markers', () => {
  assert.deepEqual(describeChanges({ tracks: { added: ['Bass'], renamed: [{ from: 'A', to: 'B' }] }, events: [{ track: 'Vox', added: ['x'], removed: [] }], markers: { removed: [{ name: 'Verse', at: 3 }] } }),
    ['track Bass added', 'track A renamed to B', 'marker Verse removed', 'Vox: 1 event added']);
});

test('an undo refused for a moment after a mixer change is tried once more', async () => {
  const s = song();
  await addInsert(s.call, { channel: 'Guitar', plugin: 'Mixtool' });
  let refused = 0;
  const inner = s.call;
  const call = async (op, a) => (op === 'undo' && !refused++ ? { done: 0 } : inner(op, a));
  call.lastAdd = inner.lastAdd;
  assert.deepEqual(await undo(call, {}, opts), { done: 1, undid: ['Mixtool removed from Guitar'] });
});

test('the reload pass saves again when a late mixer step changes the song after the save', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 's1late-')), 'Tune.song');
  writeFileSync(path, 'x');
  const s1 = fakeStudioOne(path, { lateChanges: 1 });
  await liveEditSong(s1.call, (buf) => ({ buffer: buf }), { backupAs: 'move-insert', ...s1.opts });
  assert.deepEqual(s1.log.slice(2, -3), ['command File/Save?', 'save', 'command File/Save?', 'save', 'command File/Save?']);
});
