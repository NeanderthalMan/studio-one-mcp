// The MCP Track Edit task under node:vm, with a fake host shaped after what
// Studio One's own track scripts use (MixerConsole channel list, DeviceEditFunctions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = (f) => readFileSync(fileURLToPath(new URL(`../device/EditTasks/package/${f}`, import.meta.url)), 'utf8');
const source = pkg('McpTrackEdit.js');
const MAILBOX = 'file:///mb/';

// plugins: [{ name, id, category }] for the plug-in picker (Host:PlugInMenuParam);
// category "AudioEffect" when not given ("MusicEffect" for Note FX).
// presets: { [metaKey]: ['Mixing/De-Esser', …] } for Host:PresetParam lists, keyed by
// the meta info pairs joined with "|"; value 0 is "no preset", as in Studio One.
function load({ plugins = [], presets = {} } = {}) {
  const files = new Map();
  const presetParam = () => ({
    value: 0, max: 0, list: [],
    setMetaInfo(a) { this.list = (presets[a.pairs.join('|')] || []).map((relativePath) => ({ relativePath })); this.max = this.list.length; },
    shouldShowFolders() {},
    selectRelativePath(p) { const i = this.list.findIndex((x) => x.relativePath === p); this.value = i + 1; },
    getValueAt(i) { return i > 0 ? this.list[i - 1] ?? null : null; },
  });
  const menu = {
    min: 0, max: -1, value: 0, string: '', list: [],
    setCategory(cat) { this.list = plugins.filter((p) => (p.category || 'AudioEffect') === cat); this.max = this.list.length - 1; },
    setValue(i) { this.value = i; this.string = this.list[i]?.name ?? ''; },
    getSelectedClass() { return this.list[this.value]?.id ?? null; },
  };
  const Host = {
    Classes: { createInstance: (n) => (n === 'Host:PlugInMenuParam' ? menu : n === 'Host:PresetParam' ? presetParam() : null) },
    Attributes: (pairs) => ({ pairs }),
    Engine: { TrackFormats: { findEqual: (n) => ({ format: n }) } },
    Url: (u) => ({ url: u }),
    IO: {
      File: (u) => ({ exists: () => files.has(u.url) }),
      openTextFile: (u) => { const lines = files.get(u.url).split('\n'); let i = 0; return { readLine: () => lines[i++], close() {} }; },
      createTextFile: (u) => { let buf = ''; return { writeString: (s) => (buf += s), close: () => files.set(u.url, buf) }; },
    },
    Results: { kResultOk: 0 },
    Interfaces: { IEditTask: 'IEditTask' },
  };
  const ctx = vm.createContext({ Host, McpEditConfig: { mailbox: MAILBOX } });
  // include_file loads package files into the same context, as Studio One does.
  ctx.include_file = (f) => { if (f !== 'McpEditConfig.js') vm.runInContext(pkg(f), ctx); };
  vm.runInContext(source, ctx);
  return {
    task: vm.runInContext('createMcpTrackEdit()', ctx),
    request: (ops) => files.set(MAILBOX + 'track-edit-request.json', JSON.stringify({ id: 't1', ops }) + '\n'),
    result: () => JSON.parse(files.get(MAILBOX + 'track-edit-result.json')),
  };
}

function studio() {
  const ch = (label) => ({ label, input: { of: label }, output: null });
  const channels = [ch('Vox'), ch('Gtr'), ch('Bus 1'), ch('Main')];
  const connected = [];
  const folder = { name: 'Band', isFolder: true, children: [] };
  const tracks = [{ name: 'Vox' }, { name: 'Gtr' }, folder];
  const context = {
    mainTrackList: { numTracks: tracks.length, getTrack: (i) => tracks[i] },
    functions: {
      moveToFolder: (f, t) => f.children.push(t.name),
      root: {
        environment: { find: (n) => (n === 'MixerConsole' ? { getChannelList: () => ({ numChannels: channels.length, getChannel: (i) => channels[i] }) } : null) },
        createFunctions: (n) => (n === 'DeviceEditFunctions' ? { connectChannel: (c, input) => connected.push([c.label, input.of]) } : null),
      },
    },
  };
  return { context, connected, folder };
}

test('route connects one channel to another channel\'s input; names must be unique and present', () => {
  const t = load();
  const s = studio();
  t.request([{ op: 'route', channel: 'Vox', to: 'Bus 1' }, { op: 'route', channel: 'Keys', to: 'Main' }, { op: 'route', channel: 'Gtr', to: 'Nowhere' }]);
  t.task.performEdit(s.context);
  const r = t.result().results;
  assert.deepEqual(s.connected, [['Vox', 'Bus 1']]);
  assert.equal(r[0].done, true);
  assert.match(r[1].error, /no channel named Keys/);
  assert.match(r[2].error, /no channel named Nowhere/);
});

test('folder moves named tracks into a folder track; probe describes what it finds', () => {
  const t = load();
  const s = studio();
  t.request([{ op: 'folder', folder: 'Band', tracks: ['Vox', 'Gtr', 'Drums'] }, { op: 'folder', folder: 'Vox', tracks: ['Gtr'] }, { op: 'probe' }]);
  t.task.performEdit(s.context);
  const [folder, notFolder, probe] = t.result().results;
  assert.deepEqual([folder.moved, folder.missing, s.folder.children], [['Vox', 'Gtr'], ['Drums'], ['Vox', 'Gtr']]);
  assert.match(notFolder.error, /no folder track named Vox/);
  assert.deepEqual([probe.channelCount, probe.firstChannels, probe.deviceFunctions, probe.trackCount], [4, ['Vox', 'Gtr', 'Bus 1', 'Main'], { connectChannel: 'function' }, 3]);
});

test('renameEvents names every event in time order (numbered on request); folder create makes and expands it', () => {
  const t = load();
  const s = studio();
  const evs = [{ name: 'b', startTime: { seconds: 4 } }, { name: 'a', startTime: { seconds: 0 } }];
  s.context.mainTrackList = { numTracks: 1, getTrack: () => ({ name: 'Vox', createIterator: () => { let k = 0; return { next: () => evs[k++] || null }; } }) };
  s.context.functions.renameEvent = (e, n) => (e.name = n);
  let added = null;
  const expanded = [];
  s.context.functions.addTrack = (type, at, name) => (added = { type, name, isFolder: 1, children: [] });
  s.context.editor = { model: { folders: { isExpanded: () => false, toggleExpand: (f) => expanded.push(f.name) } } };
  t.request([{ op: 'renameEvents', track: 'Vox', name: 'Lead', numbered: true }, { op: 'folder', folder: 'Band', tracks: ['Vox'], create: true }]);
  t.task.performEdit(s.context);
  const [ren, fold] = t.result().results;
  assert.deepEqual(ren.renamed, ['Lead(01)', 'Lead(02)']);
  assert.deepEqual(evs.map((e) => e.name), ['Lead(02)', 'Lead(01)'], 'the event at 0 s is (01)');
  assert.deepEqual([fold.created, added.type, added.name, expanded, added.children], [true, 'FolderTrack', 'Band', ['Band'], ['Vox']]);
});

test('missing host members are reported, not called', () => {
  const t = load();
  t.request([{ op: 'route', channel: 'A', to: 'B' }, { op: 'folder', folder: 'F', tracks: [] }, { op: 'probe' }]);
  t.task.performEdit({ functions: {} });
  const r = t.result().results;
  assert.match(r[0].error, /no channel named A/);
  assert.match(r[1].error, /no folder track named F/);
  assert.equal(r[2].channelCount, 0);
});

// ---- McpTrackOps.js ----------------------------------------------------------------

// A song for the ops: global tracks first, events with times in beats at 120 bpm.
function song() {
  const t = (s) => ({ seconds: s, musical: s * 2, as: (f) => (f === 2 ? s * 2 : s) });
  const ev = (name, s, e, extra = {}) => ({ name, startTime: t(s), endTime: t(e), start: s * 2, length: (e - s) * 2, offset: 0, timeFormat: 2, ...extra });
  const sig = { getTimeSignature: (ppq) => (ppq >= 32 ? { numerator: 3, denominator: 4 } : { numerator: 4, denominator: 4 }) };
  const markers = { name: 'Marker Track', events: [ev('End', 300, 300, { markerType: 3 }), ev('Start', 0, 0, { markerType: 2, timeContext: sig }), ev('Hook', 4, 4, { markerType: 0 })] };
  const arranger = { name: 'Arranger Track', events: [ev('Chorus', 8, 16), ev('Verse', 0, 8)] };
  const clip = ev('Gtr', 2, 6, { volumeCurve: { level: 1, fadeInLength: 0.01, fadeOutLength: 0.01, fadeInType: 0, fadeOutType: 0 } });
  const tracks = [markers, arranger, { name: 'Vox', mediaType: 'Audio', parentFolderID: '', events: [] }, { name: 'Gtr', mediaType: 'Audio', parentFolderID: '', events: [clip] }];
  for (const tr of tracks) tr.createIterator = () => { let k = 0; return { next: () => tr.events[k++] || null }; };
  const log = [];
  const iter = (list) => { let k = 0; return { done: () => k >= list.length, next: () => list[k++] }; };
  const audio = {
    modifyVolume: (e, db) => { e.volumeCurve.level *= 10 ** (db / 20); log.push(['gain', db]); },
    createFadeIn: (e, type, len) => { e.volumeCurve.fadeInLength = len; log.push(['fadeIn', len]); },
    createFadeOut: (e, type, len) => { e.volumeCurve.fadeOutLength = len; },
  };
  const functions = {
    newMediaTime: () => { const m = { seconds: 0 }; Object.defineProperty(m, 'musical', { get: () => m.seconds * 2 }); m.as = (f) => (f === 2 ? m.seconds * 2 : m.seconds); return m; },
    moveEvent: (e, to) => { const s = to / 2; const len = e.endTime.seconds - e.startTime.seconds; e.startTime = t(s); e.endTime = t(s + len); e.start = to; log.push(['move', to]); },
    resizeEvent: (e, start, offset, len) => { e.length = len; e.endTime = t(e.startTime.seconds + len / 2); log.push(['resize', len]); },
    renameEvent: (e, n) => { e.name = n; log.push(['rename', n]); },
    removeEvent: (e) => { for (const tr of tracks) tr.events = tr.events.filter((x) => x !== e); return 1; },
    transferEvent: (e, dst) => { for (const tr of tracks) tr.events = tr.events.filter((x) => x !== e); dst.events.push(e); log.push(['transfer', dst.name]); },
    addTrack: (type, at, name) => { const f = { name, isFolder: true, parentFolderID: '', events: [], createIterator: () => ({ next: () => null }) }; tracks.splice(at, 0, f); log.push(['addTrack', at]); return f; },
    // Out of a folder to the root lands right after the folder, as on 5.5.2.
    moveToFolder: (folder, track) => {
      tracks.splice(tracks.indexOf(track), 1);
      const anchor = folder === functions.root ? tracks.findIndex((x) => x.isFolder) : tracks.indexOf(folder);
      tracks.splice(anchor + 1, 0, track);
    },
    removeTrack: (f) => tracks.splice(tracks.indexOf(f), 1),
    beginMultiple: () => log.push(['begin']),
    endMultiple: () => log.push(['end']),
  };
  functions.root = { createIterator: () => iter(tracks), createFunctions: (n) => (n === 'AudioFunctions' ? audio : null), environment: null };
  const context = {
    functions,
    editor: { model: { arranger: { getArrangerTrack: () => arranger, addArrangerEvent: (tr, s, e) => { const x = ev('Outro', s.seconds, e.seconds); arranger.events.push(x); return x; } } } },
  };
  return { context, tracks, log, clip, arranger };
}

function run(ops) {
  const t = load();
  const s = song();
  t.request(ops);
  t.task.performEdit(s.context);
  return { results: t.result().results, s };
}

test('markers, sections and signatures read the global tracks in time order', () => {
  const { results } = run([{ op: 'markers' }, { op: 'sections' }, { op: 'signatures', at: [0, 20] }]);
  assert.deepEqual(results[0].markers.map((m) => [m.number, m.name, m.seconds, m.kind]), [[1, 'Start', 0, 'start'], [2, 'Hook', 4, 'marker'], [3, 'End', 300, 'end']]);
  assert.deepEqual(results[1].sections.map((x) => [x.number, x.name, x.start, x.end]), [[1, 'Verse', 0, 8], [2, 'Chorus', 8, 16]]);
  assert.deepEqual(results[2].signatures.map((x) => `${x.numerator}/${x.denominator}@${x.beat}`), ['4/4@0', '3/4@40']);
});

test("editEvent moves (seconds to the event's own beats), sets gain in dB, fades, and transfers", () => {
  const { results, s } = run([{ op: 'editEvent', track: 'Gtr', event: 1, to: 10, gainDb: -6, fadeIn: 0.5, toTrack: 'Vox' }]);
  const r = results[0];
  assert.deepEqual(r.done, ['move', 'gain', 'fadeIn', 'toTrack']);
  assert.deepEqual(s.log.filter(([k]) => k !== 'gain'), [['move', 20], ['fadeIn', 0.5], ['transfer', 'Vox']]);
  assert.equal(r.after.start, 10);
  assert.equal(r.after.gainDb, -6);
  assert.equal(s.tracks.find((t) => t.name === 'Vox').events[0], s.clip);
});

test('editEvent: an unknown event number or track is an error and nothing changes', () => {
  const { results, s } = run([{ op: 'editEvent', track: 'Gtr', event: 2, to: 1 }, { op: 'editEvent', track: 'Bass', event: 1 }]);
  assert.match(results[0].error, /event 2 does not exist \(there are 1\)/);
  assert.match(results[1].error, /no track named Bass/);
  assert.deepEqual(s.log, []);
});

// Two overlapping takes and a later clip on Gtr, with a recording select function.
function takesSong() {
  const s = song();
  const t = (x) => ({ seconds: x, musical: x * 2, as: (f) => (f === 2 ? x * 2 : x) });
  const ev = (name, a, b) => ({ name, startTime: t(a), endTime: t(b), start: a * 2, length: (b - a) * 2, offset: 0, timeFormat: 2 });
  const gtr = s.tracks.find((x) => x.name === 'Gtr');
  gtr.events.push(ev('A Minor 14:25:43', 3, 9), ev('Outro', 20, 24));
  const selection = [];
  s.context.editor.createSelectFunctions = () => ({ selectExclusive: true, select(e) { if (this.selectExclusive) selection.length = 0; selection.push(e.name); } });
  return { ...s, selection };
}

function runOn(s, ops) {
  const t = load();
  t.request(ops);
  t.task.performEdit(s.context);
  return t.result().results;
}

test('selectEvents selects exactly the events picked by number, name or start range', () => {
  const s = takesSong();
  const [byNumber, byName, byRange, both] = runOn(s, [
    { op: 'selectEvents', track: 'Gtr', events: [1] },
    { op: 'selectEvents', track: 'Gtr', events: ['A Minor 14:25:43', 'Outro'] },
    { op: 'selectEvents', track: 'Gtr', from: 2.5, to: 20 },
    { op: 'selectEvents', track: 'Gtr', events: [1, 2], from: 3 },
  ]);
  assert.deepEqual(byNumber.selected.map((e) => [e.number, e.name]), [[1, 'Gtr']]);
  assert.deepEqual(byName.selected.map((e) => e.number), [2, 3]);
  assert.deepEqual(byRange.selected.map((e) => e.number), [2]);
  assert.deepEqual(both.selected.map((e) => e.number), [2]);
  assert.deepEqual(s.selection, ['A Minor 14:25:43']);
});

test('selectEvents: a repeated name, a missing event, an empty match or no filter is an error and selects nothing', () => {
  const s = takesSong();
  s.tracks.find((x) => x.name === 'Gtr').events[2].name = 'Gtr';
  const r = runOn(s, [
    { op: 'selectEvents', track: 'Gtr', events: ['Gtr'] },
    { op: 'selectEvents', track: 'Gtr', events: [4] },
    { op: 'selectEvents', track: 'Gtr', from: 30 },
    { op: 'selectEvents', track: 'Gtr' },
    { op: 'selectEvents', track: 'Gtr', from: 5, to: 5 },
  ]);
  assert.match(r[0].error, /matches events 1, 3; give the number/);
  assert.match(r[1].error, /event 4 does not exist \(there are 3\)/);
  assert.match(r[2].error, /no event on the track matches/);
  assert.match(r[3].error, /a filter is required/);
  assert.match(r[4].error, /to must be after from/);
  assert.deepEqual(s.selection, []);
});

test('gainEvents sets or adds gain on all audio events, or on the filtered ones, skipping parts', () => {
  const s = takesSong();
  const gtr = s.tracks.find((x) => x.name === 'Gtr');
  gtr.events[1].volumeCurve = { level: 10 ** (-6 / 20) };
  const [all, some] = runOn(s, [
    { op: 'gainEvents', track: 'Gtr', gainDb: 12 },
    { op: 'gainEvents', track: 'Gtr', events: ['A Minor 14:25:43'], addGainDb: -3 },
  ]);
  assert.deepEqual(all.changed.map((e) => [e.number, e.beforeDb, e.afterDb]), [[1, 0, 12], [2, -6, 12]]);
  assert.deepEqual(all.skipped, [3]);
  assert.deepEqual(some.changed.map((e) => [e.number, e.beforeDb, e.afterDb]), [[2, 12, 9]]);
  assert.deepEqual(some.skipped, []);
  assert.deepEqual(s.log.filter(([k]) => k === 'gain').map(([, db]) => Math.round(db * 100) / 100), [12, 18, -3]);
});

test('gainEvents: neither or both of gainDb/addGainDb, only parts, or a bad filter is an error and changes nothing', () => {
  const s = takesSong();
  const r = runOn(s, [
    { op: 'gainEvents', track: 'Gtr' },
    { op: 'gainEvents', track: 'Gtr', gainDb: 1, addGainDb: 1 },
    { op: 'gainEvents', track: 'Gtr', events: [3], gainDb: 0 },
    { op: 'gainEvents', track: 'Gtr', from: 30, gainDb: 0 },
    { op: 'gainEvents', track: 'Vox', gainDb: 0 },
  ]);
  assert.match(r[0].error, /one of gainDb or addGainDb/);
  assert.match(r[1].error, /one of gainDb or addGainDb/);
  assert.match(r[2].error, /none of the picked events is audio/);
  assert.match(r[3].error, /no event on the track matches/);
  assert.match(r[4].error, /has no events/);
  assert.deepEqual(s.log, []);
});

test('sections: add with a name, rename/resize/move by name or number, remove', () => {
  const { results, s } = run([
    { op: 'addSection', start: 16, end: 24, name: 'Bridge' },
    { op: 'editSection', section: 'Verse', name: 'Intro', end: 4 },
    { op: 'editSection', section: 2, start: 30 },
    { op: 'editSection', section: 'Bridge', remove: true },
  ]);
  assert.equal(results[0].added, 'Bridge');
  assert.deepEqual([results[1].after.name, results[1].after.end], ['Intro', 4]);
  assert.equal(results[2].after.start, 30);
  assert.equal(results[3].removed.name, 'Bridge');
  assert.deepEqual(s.arranger.events.map((e) => e.name).sort(), ['Chorus', 'Intro']);
});

test('moveTrack goes through a temporary folder in one undo group; bad requests are errors', () => {
  const { results, s } = run([{ op: 'moveTrack', track: 'Gtr', before: 'Vox' }]);
  assert.deepEqual(results[0].order, ['Gtr', 'Vox']);
  assert.deepEqual(s.tracks.map((t) => t.name), ['Marker Track', 'Arranger Track', 'Gtr', 'Vox']);
  assert.deepEqual(s.log.map(([k]) => k), ['begin', 'addTrack', 'end']);
  const bad = run([{ op: 'moveTrack', track: 'Gtr' }, { op: 'moveTrack', track: 'Gtr', after: 'Gtr' }]).results;
  assert.match(bad[0].error, /needs before or after/);
  assert.match(bad[1].error, /next to itself/);
});

test('renameMarker by number; the eval probe is off without allowEval', () => {
  const { results, s } = run([{ op: 'renameMarker', marker: 2, name: 'Drop' }, { op: 'eval', code: 'return 1' }]);
  assert.equal(results[0].before.name, 'Hook');
  assert.deepEqual(s.log, [['rename', 'Drop']]);
  assert.match(results[1].error, /eval is disabled/);
});

// ---- parts and notes ----------------------------------------------------------------

// The song above plus an instrument track, with MusicPartFunctions.addMusicPart(start, end, track)
// and the MusicFunctions note set, as probed on 5.5.2.
function partsSong() {
  const s = song();
  const t = (sec) => ({ seconds: sec, musical: sec * 2, as: (f) => (f === 2 ? sec * 2 : sec) });
  const keys = { name: 'Keys', mediaType: 'Music', parentFolderID: '', events: [] };
  keys.createIterator = () => { let k = 0; return { next: () => keys.events[k++] || null }; };
  s.tracks.push(keys);
  const parts = {
    addMusicPart: (start, end, track) => {
      const p = { name: track.name, startTime: t(start.seconds), endTime: t(end.seconds), notes: [] };
      track.events.push(p);
      s.log.push(['part', start.seconds, end.seconds]);
      return p;
    },
  };
  const music = {
    createEvent: (kind) => (kind === 'Note' ? { pitch: 0, velocity: 0, length: 0, beat: 0 } : null),
    insertEvent: (part, n) => part.notes.push(n),
    modifyPitch: (n, p) => (n.pitch = p),
    modifyVelocity: (n, v) => (n.velocity = Math.round(v * 127)),
    resizeEvent: (n, len) => (n.length = len),
    moveEvent: (n, beat) => (n.beat = beat),
  };
  const make = s.context.functions.root.createFunctions;
  s.context.functions.root.createFunctions = (n) => (n === 'MusicPartFunctions' ? parts : n === 'MusicFunctions' ? music : make(n));
  return { ...s, keys };
}

function runParts(ops) {
  const t = load();
  const s = partsSong();
  t.request(ops);
  t.task.performEdit(s.context);
  return { results: t.result().results, s };
}

test('createPart makes a part from start to end and fills it; beats count from the part start', () => {
  const { results, s } = runParts([
    { op: 'createPart', track: 'Keys', start: 16, end: 32, notes: [{ pitch: 36, beat: 0, length: 0.25, velocity: 110 }, { pitch: 200, beat: 4, length: 1 }] },
    { op: 'createPart', track: 'Keys', start: 0, end: 8 },
  ]);
  assert.deepEqual(s.log.filter(([k]) => k === 'part'), [['part', 16, 32], ['part', 0, 8]]);
  assert.deepEqual(results[0].part, { number: 1, name: 'Keys', start: 16, end: 32, length: 16, muted: false });
  assert.equal(results[0].added, 2);
  assert.deepEqual(s.keys.events[0].notes, [{ pitch: 36, velocity: 110, length: 0.25, beat: 0 }, { pitch: 127, velocity: 100, length: 1, beat: 4 }]);
  // The empty part is made too, and numbered in time order.
  assert.equal(results[1].added, 0);
  assert.equal(results[1].part.number, 1);
  assert.deepEqual(s.keys.events[1].notes, []);
});

test('createPart refuses audio tracks, bad ranges and unknown tracks without making anything', () => {
  const { results, s } = runParts([
    { op: 'createPart', track: 'Gtr', start: 0, end: 4 },
    { op: 'createPart', track: 'Keys', start: 4, end: 4 },
    { op: 'createPart', track: 'Bass', start: 0, end: 4 },
  ]);
  assert.match(results[0].error, /Gtr is not an instrument track/);
  assert.match(results[1].error, /end after start/);
  assert.match(results[2].error, /no track named Bass/);
  assert.deepEqual(s.keys.events, []);
});

test('addNotes goes into the part asked for, by number or name; bad notes are reported and skipped', () => {
  const { results, s } = runParts([
    { op: 'createPart', track: 'Keys', start: 0, end: 8 },
    { op: 'createPart', track: 'Keys', start: 8, end: 16 },
    { op: 'addNotes', track: 'Keys', part: 2, notes: [{ pitch: 60, beat: 1, length: 0.5 }, { pitch: 62, beat: -1, length: 1 }] },
    { op: 'addNotes', track: 'Keys', part: 3, notes: [{ pitch: 60, beat: 0, length: 1 }] },
    { op: 'addNotes', track: 'Keys', part: 1, notes: [] },
  ]);
  assert.equal(results[2].part.start, 8);
  assert.equal(results[2].added, 1);
  assert.match(results[2].errors[0], /note 2 needs pitch, beat >= 0/);
  assert.deepEqual(s.keys.events[0].notes, []);
  assert.deepEqual(s.keys.events[1].notes.map((n) => [n.pitch, n.beat]), [[60, 1]]);
  assert.match(results[3].error, /part 3 does not exist \(there are 2\)/);
  assert.match(results[4].error, /notes: one or more/);
});

// ---- plug-ins and FX sends on instrument channels ------------------------------------
//
// getChannelList(1) lists an instrument track's note channel and its instrument's
// audio channel under the same (linked) label; only the audio channel has
// Inserts and Sends folders.
function mixerSong() {
  const inserted = [];
  const folders = (label) => ({ Inserts: { kind: 'Inserts', of: label }, Sends: { kind: 'Sends', of: label } });
  const audio = (label) => { const f = folders(label); return { label, kind: 'audio', find: (n) => f[n] || null }; };
  const note = (label) => ({ label, kind: 'note', find: () => null });
  const channels = [note('Horns'), audio('Horns'), audio('Vox'), audio('Gtr'), audio('Gtr'), note('Keys')];
  const dev = { insertDevice: (folder, cls) => (inserted.push([folder.kind, folder.of, cls]), {}) };
  const context = {
    functions: {
      root: {
        environment: { find: (n) => (n === 'MixerConsole' ? { getChannelList: () => ({ numChannels: channels.length, getChannel: (i) => channels[i] }) } : null) },
        createFunctions: (n) => (n === 'DeviceEditFunctions' ? dev : null),
      },
    },
  };
  return { context, inserted };
}

function runMixer(ops) {
  const t = load({ plugins: [{ name: 'Pro EQ', id: 'cls-eq' }, { name: 'Room Reverb', id: 'cls-verb' }] });
  const s = mixerSong();
  t.request(ops);
  t.task.performEdit(s.context);
  return { results: t.result().results, s };
}

test('addPlugin and addFxSend on an instrument channel go to its audio channel, not the note channel', () => {
  const { results, s } = runMixer([
    { op: 'addPlugin', channel: 'Horns', plugin: 'Pro EQ' },
    { op: 'addFxSend', channel: 'Horns', plugin: 'Room Reverb' },
    { op: 'addPlugin', channel: 'Vox', plugin: 'pro eq' },
  ]);
  assert.deepEqual(results.map((r) => r.error), [undefined, undefined, undefined]);
  assert.deepEqual(results[0], { op: 'addPlugin', channel: 'Horns', added: 'Pro EQ' });
  assert.deepEqual(results[1], { op: 'addFxSend', channel: 'Horns', added: 'Room Reverb' });
  assert.deepEqual(s.inserted, [['Inserts', 'Horns', 'cls-eq'], ['Sends', 'Horns', 'cls-verb'], ['Inserts', 'Vox', 'cls-eq']]);
});

test('addPlugin: two audio channels with one label are still ambiguous; a lone note channel has no inserts', () => {
  const { results, s } = runMixer([
    { op: 'addPlugin', channel: 'Gtr', plugin: 'Pro EQ' },
    { op: 'addFxSend', channel: 'Keys', plugin: 'Room Reverb' },
    { op: 'addPlugin', channel: 'Bass', plugin: 'Pro EQ' },
  ]);
  assert.match(results[0].error, /channel name is ambiguous: Gtr/);
  assert.match(results[1].error, /Keys has no sends to add to/);
  assert.match(results[2].error, /no channel named Bass/);
  assert.deepEqual(s.inserted, []);
});

// ---- which instrument a track plays ---------------------------------------------------
//
// The rack (Environment/Synths) as 5.5.2 shows it: slots found by name Inst01…,
// a "deviceName" parameter with the instance name; AudioSynth channels ChannelNN
// in the mixer belong to slot InstNN. MusicPartFunctions.connectTrackWithInstrument
// (track, slot, portIndex, recordExclusive) is what Add Instrument Track uses.
function rackSong({ connect = () => 1 } = {}) {
  const s = song();
  const music = (name) => { const t = { name, mediaType: 'Music', parentFolderID: '', events: [] }; t.createIterator = () => ({ next: () => null }); return t; };
  s.tracks.push(music('Bass'), music('Keys'));
  const slot = (key, name) => ({ key, findParameter: (n) => (n === 'deviceName' ? { string: name } : null) });
  const slots = { Inst01: slot('Inst01', 'Impact'), Inst02: slot('Inst02', 'Mai Tai'), Inst04: slot('Inst04', 'Mai Tai 2') };
  const channels = [
    { label: 'Bass', channelType: 'MusicTrack', name: 'Channel01' },
    { label: 'Drums', channelType: 'AudioSynth', name: 'Channel01' },
    { label: 'Bass', channelType: 'AudioSynth', name: 'Channel02' },
    { label: 'Pad', channelType: 'AudioSynth', name: 'Channel04' },
    { label: 'Twin', channelType: 'AudioSynth', name: 'Channel01' },
    { label: 'Twin', channelType: 'AudioSynth', name: 'Channel02' },
  ];
  const connected = [];
  const parts = { connectTrackWithInstrument: (t, sl, port, excl) => (connected.push([t.name, sl.key, port, excl]), connect()) };
  const env = {
    find: (n) => (n === 'Synths' ? { numChildren: 6, find: (k) => slots[k] || null }
      : n === 'MixerConsole' ? { getChannelList: () => ({ numChannels: channels.length, getChannel: (i) => channels[i] }) } : null),
  };
  const make = s.context.functions.root.createFunctions;
  s.context.functions.root.createFunctions = (n) => (n === 'MusicPartFunctions' ? parts : make(n));
  s.context.functions.root.environment = env;
  return { ...s, connected };
}

function runRack(ops, opts) {
  const t = load();
  const s = rackSong(opts);
  t.request(ops);
  t.task.performEdit(s.context);
  return { results: t.result().results, s };
}

test('setInstrument connects a track to a rack instrument by instance name, number or channel label', () => {
  const { results, s } = runRack([
    { op: 'setInstrument', track: 'Keys', instrument: 'Mai Tai 2' },
    { op: 'setInstrument', track: 'Keys', instrument: '2', port: 3 },
    { op: 'setInstrument', track: 'Bass', instrument: 'Pad' },
    { op: 'setInstrument', track: 'Keys', instrument: 'mai tai 2' },
  ]);
  assert.deepEqual(results.map((r) => r.error), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(results[0], { op: 'setInstrument', track: 'Keys', instrument: 'Mai Tai 2', number: 3, port: 0, connected: true });
  assert.deepEqual([results[1].instrument, results[1].number, results[1].port], ['Mai Tai', 2, 3]);
  assert.deepEqual(s.connected, [['Keys', 'Inst04', 0, false], ['Keys', 'Inst02', 3, false], ['Bass', 'Inst04', 0, false], ['Keys', 'Inst04', 0, false]]);
});

test('setInstrument refuses audio tracks, unknown or ambiguous instruments, and reports a refused connection', () => {
  const { results, s } = runRack([
    { op: 'setInstrument', track: 'Vox', instrument: 'Mai Tai' },
    { op: 'setInstrument', track: 'Keys', instrument: 'Juno' },
    { op: 'setInstrument', track: 'Keys', instrument: '7' },
    { op: 'setInstrument', track: 'Keys', instrument: 'Twin' },
    { op: 'setInstrument', track: 'Keys' },
    { op: 'setInstrument', track: 'Nope', instrument: 'Mai Tai' },
  ]);
  assert.match(results[0].error, /Vox is not an instrument track/);
  assert.match(results[1].error, /no instrument named Juno \(the rack: 1 Impact, 2 Mai Tai, 3 Mai Tai 2\)/);
  assert.match(results[2].error, /no instrument number 7/);
  assert.match(results[3].error, /instrument channel name is ambiguous: Twin/);
  assert.match(results[4].error, /instrument: a rack number/);
  assert.match(results[5].error, /no track named Nope/);
  assert.deepEqual(s.connected, []);
  const refused = runRack([{ op: 'setInstrument', track: 'Keys', instrument: 'Mai Tai' }], { connect: () => 0 });
  assert.equal(refused.results[0].connected, false);
});

// ---- Note FX (so-i6d) -----------------------------------------------------------------
//
// MusicPartFunctions.addNoteFX(track, false, classID), as Studio One's own Insert
// Note FX task calls it: the new slot back, or null for a Note FX this edition
// does not include (5.5.2, so-97c.1).
test('addNoteFx adds a MusicEffect by class id to an instrument track; refusals and wrong targets are errors', () => {
  const t = load({ plugins: [{ name: 'Input Filter', id: '{IF}', category: 'MusicEffect' }, { name: 'Arpeggiator', id: '{ARP}', category: 'MusicEffect' }, { name: 'Pro EQ', id: '{EQ}' }] });
  const s = rackSong();
  const added = [];
  const parts = {
    executeImmediately: false,
    addNoteFX: (track, flag, cls) => { added.push([track.name, flag, cls, parts.executeImmediately]); return cls === '{IF}' ? { name: 'Slot01' } : null; },
  };
  const make = s.context.functions.root.createFunctions;
  s.context.functions.root.createFunctions = (n) => (n === 'MusicPartFunctions' ? parts : make(n));
  t.request([
    { op: 'addNoteFx', track: 'Keys', plugin: 'input filter' },
    { op: 'addNoteFx', track: 'Keys', plugin: 'Arpeggiator' },
    { op: 'addNoteFx', track: 'Vox', plugin: 'Input Filter' },
    { op: 'addNoteFx', track: 'Keys', plugin: 'Pro EQ' },
    { op: 'addNoteFx', track: 'Nope', plugin: 'Input Filter' },
  ]);
  t.task.performEdit(s.context);
  const r = t.result().results;
  assert.deepEqual(r[0], { op: 'addNoteFx', track: 'Keys', added: 'Input Filter', key: 'Slot01' });
  assert.match(r[1].error, /Studio One did not add Arpeggiator .*edition/);
  assert.match(r[2].error, /Vox is not an instrument track/);
  assert.match(r[3].error, /no Note FX named Pro EQ/);
  assert.match(r[4].error, /no track named Nope/);
  assert.deepEqual(added, [['Keys', false, '{IF}', true], ['Keys', false, '{ARP}', true]], 'executeImmediately on while adding');
  assert.equal(parts.executeImmediately, false);
});

test('addNoteFx without addNoteFX on the host is an error, not a call', () => {
  const t = load({ plugins: [{ name: 'Input Filter', id: '{IF}', category: 'MusicEffect' }] });
  const s = rackSong();
  const make = s.context.functions.root.createFunctions;
  s.context.functions.root.createFunctions = (n) => (n === 'MusicPartFunctions' ? {} : make(n));
  t.request([{ op: 'addNoteFx', track: 'Keys', plugin: 'Input Filter' }]);
  t.task.performEdit(s.context);
  assert.match(t.result().results[0].error, /Note FX cannot be added here/);
});

// ---- fades, crossfades and shared copies (so-qh6.6, so-qh6.11) -----------------------

// takesSong with both takes as audio (Gtr 2-6 overlaps the take at 3-9 by 3 s) and the
// Outro a part, and AudioFunctions with the crossfade calls Studio One's own scripts make.
function fadesSong() {
  const s = takesSong();
  const gtr = s.tracks.find((x) => x.name === 'Gtr');
  const vc = () => ({ level: 1, fadeInLength: 0, fadeOutLength: 0, fadeInType: 0, fadeOutType: 0, fadeInBend: 0, fadeOutBend: 0 });
  gtr.events[0].volumeCurve = vc();
  gtr.events[1].volumeCurve = vc();
  const calls = [];
  const audio = {
    createCrossFade: (a, b) => { const o = a.endTime.seconds - b.startTime.seconds; a.volumeCurve.fadeOutLength = o; b.volumeCurve.fadeInLength = o; calls.push(['crossFade', a.name, b.name]); },
    createCrossFades: (list, len) => { list[0].volumeCurve.fadeOutLength = len; list[1].volumeCurve.fadeInLength = len; calls.push(['crossFades', Array.from(list, (e) => e.name), len]); },
    createFadeIn: (e, type, len, bend) => { Object.assign(e.volumeCurve, { fadeInType: type, fadeInLength: len, fadeInBend: bend }); calls.push(['fadeIn', e.name, type, len, bend]); },
    createFadeOut: (e, type, len, bend) => { Object.assign(e.volumeCurve, { fadeOutType: type, fadeOutLength: len, fadeOutBend: bend }); calls.push(['fadeOut', e.name, type, len, bend]); },
  };
  s.context.functions.root.createFunctions = (n) => (n === 'AudioFunctions' ? audio : null);
  return { ...s, calls, audio, gtr };
}

test('fades lists fade lengths and shapes, and which audio events overlap', () => {
  const s = fadesSong();
  s.gtr.events[0].volumeCurve.fadeOutLength = 3;
  s.gtr.events[1].volumeCurve.fadeInLength = 3;
  const [r] = runOn(s, [{ op: 'fades', track: 'Gtr' }]);
  assert.deepEqual(r.events.map((e) => [e.number, e.fadeIn, e.fadeOut, e.fadeOutType]), [[1, 0, 3, 0], [2, 3, 0, 0]]);
  assert.deepEqual(r.overlaps, [{ left: 1, right: 2, overlap: 3, leftFadeOut: 3, rightFadeIn: 3, crossfaded: true }]);
  assert.deepEqual(r.skipped, [3]);
});

test('crossfade fits the overlap, or takes a length; type and bend reshape both sides; one call per pair', () => {
  const s = fadesSong();
  const [fit] = runOn(s, [{ op: 'crossfade', track: 'Gtr' }]);
  assert.deepEqual(s.calls, [['crossFade', 'Gtr', 'A Minor 14:25:43']]);
  assert.deepEqual(fit.pairs, [{ left: 1, right: 2, overlap: 3, leftFadeOut: 3, rightFadeIn: 3, crossfaded: true }]);
  s.calls.length = 0;
  const [sized] = runOn(s, [{ op: 'crossfade', track: 'Gtr', events: [1, 2], length: 0.5, type: 2, bend: 0.3 }]);
  assert.deepEqual(s.calls, [
    ['crossFades', ['Gtr', 'A Minor 14:25:43'], 0.5],
    ['fadeOut', 'Gtr', 2, 0.5, 0.3],
    ['fadeIn', 'A Minor 14:25:43', 2, 0.5, 0.3],
  ]);
  assert.deepEqual([sized.pairs[0].leftFadeOut, sized.pairs[0].rightFadeIn], [0.5, 0.5]);
  assert.equal(s.audio.executeImmediately, false);
});

test('removing crossfades sets both sides to 0 and keeps their shapes', () => {
  const s = fadesSong();
  Object.assign(s.gtr.events[0].volumeCurve, { fadeOutLength: 3, fadeOutType: 1, fadeOutBend: 0.2 });
  s.gtr.events[1].volumeCurve.fadeInLength = 3;
  const [r] = runOn(s, [{ op: 'crossfade', track: 'Gtr', remove: true }]);
  assert.deepEqual(s.calls, [['fadeOut', 'Gtr', 1, 0, 0.2], ['fadeIn', 'A Minor 14:25:43', 0, 0, 0]]);
  assert.equal(r.pairs[0].crossfaded, false);
});

test('crossfade: no overlap, a bad length or no audio functions is an error and changes nothing', () => {
  const s = fadesSong();
  const r = runOn(s, [
    { op: 'crossfade', track: 'Gtr', events: [1] },
    { op: 'crossfade', track: 'Gtr', length: 0 },
    { op: 'crossfade', track: 'Gtr', from: 30 },
  ]);
  assert.match(r[0].error, /no two picked audio events overlap/);
  assert.match(r[1].error, /length must be more than 0/);
  assert.match(r[2].error, /no event on the track matches/);
  s.context.functions.root.createFunctions = () => ({ createFadeIn() {}, createFadeOut() {} });
  assert.match(runOn(s, [{ op: 'crossfade', track: 'Gtr' }])[0].error, /crossfades are not available/);
  assert.deepEqual(s.calls, []);
});

test('fadeEvents sets fade lengths on the picked audio events, keeps shapes, and skips parts', () => {
  const s = fadesSong();
  const [r, shape, none, parts] = runOn(s, [
    { op: 'fadeEvents', track: 'Gtr', fadeIn: 0.25 },
    { op: 'fadeEvents', track: 'Gtr', events: [2], type: 3 },
    { op: 'fadeEvents', track: 'Gtr' },
    { op: 'fadeEvents', track: 'Gtr', events: [3], fadeOut: 1 },
  ]);
  assert.deepEqual(r.changed.map((c) => [c.after.number, c.before.fadeIn, c.after.fadeIn]), [[1, 0, 0.25], [2, 0, 0.25]]);
  assert.deepEqual(r.skipped, [3]);
  assert.deepEqual(shape.changed[0].after, { number: 2, name: 'A Minor 14:25:43', start: 3, end: 9, fadeIn: 0.25, fadeInType: 3, fadeInBend: 0, fadeOut: 0, fadeOutType: 3, fadeOutBend: 0 });
  assert.match(none.error, /give fadeIn, fadeOut/);
  assert.match(parts.error, /none of the picked events is audio/);
  assert.deepEqual(s.calls.filter(([k]) => k === 'fadeOut').length, 1, 'only the reshape touched fade-outs');
});

test('sharedCopies groups events with the same clip across tracks, or those with one on a track', () => {
  const s = takesSong();
  const clipA = { id: 'a' };
  const gtr = s.tracks.find((x) => x.name === 'Gtr');
  const vox = s.tracks.find((x) => x.name === 'Vox');
  gtr.events[0].clip = clipA;
  gtr.events[2].clip = clipA;
  gtr.events[1].clip = { id: 'b' };
  vox.events.push({ ...gtr.events[2], name: 'Outro copy', clip: clipA });
  vox.mediaType = 'Music';
  const [all, onVox, bad] = runOn(s, [{ op: 'sharedCopies' }, { op: 'sharedCopies', track: 'Vox' }, { op: 'sharedCopies', track: 'Bass' }]);
  assert.equal(all.groups.length, 1);
  assert.deepEqual(all.groups[0].events.map((e) => [e.track, e.number, e.kind]), [['Vox', 1, 'instrument'], ['Gtr', 1, 'audio'], ['Gtr', 3, 'audio']]);
  assert.deepEqual(onVox.groups, all.groups);
  assert.match(bad.error, /no track named Bass/);
  delete vox.events[0].clip;
  assert.deepEqual(runOn(s, [{ op: 'sharedCopies', track: 'Vox' }])[0].groups, []);
});

// ---- FX chains and Multi Instruments by preset (so-9jm.3) ----------------------------
//
// Studio One's Insert FX script lists FX chains through Host:PresetParam with this
// meta info and passes the entry to insertDevice; Insert Instrument passes a
// Multi Instrument entry to MusicPartFunctions.addInstrument.
const FX_KEY = 'Class:Vendor|PreSonus|Class:Name|FX Chains|Class:Category|FXChain';
const MULTI_KEY = 'Class:ID|{B9D410AD-E47D-495E-8AEE-10D2B2987CC7}';

test('loadFxChain puts the chain entry itself into the channel\'s inserts; names are matched forgivingly', () => {
  const t = load({ presets: { [FX_KEY]: ['Mixing/De-Esser', 'Vocals/De-Esser', 'Mixing/Air-Bus', 'Instruments/kora-chain'] } });
  const s = mixerSong();
  t.request([
    { op: 'loadFxChain', channel: 'Vox', chain: 'Mixing/De-Esser' },
    { op: 'loadFxChain', channel: 'Horns', chain: 'air-bus.multipreset' },
    { op: 'loadFxChain', channel: 'Vox', chain: 'De-Esser' },
    { op: 'loadFxChain', channel: 'Vox', chain: 'Nope' },
    { op: 'loadFxChain', channel: 'Keys', chain: 'Instruments/kora-chain' },
  ]);
  t.task.performEdit(s.context);
  const r = t.result().results;
  assert.deepEqual(r[0], { op: 'loadFxChain', channel: 'Vox', loaded: 'Mixing/De-Esser' });
  assert.deepEqual(r[1], { op: 'loadFxChain', channel: 'Horns', loaded: 'Mixing/Air-Bus' });
  assert.match(r[2].error, /FX chain De-Esser is ambiguous: Mixing\/De-Esser, Vocals\/De-Esser/);
  assert.match(r[3].error, /Studio One lists no FX chain Nope/);
  assert.match(r[4].error, /Keys has no inserts/);
  assert.deepEqual(s.inserted, [['Inserts', 'Vox', { relativePath: 'Mixing/De-Esser' }], ['Inserts', 'Horns', { relativePath: 'Mixing/Air-Bus' }]]);
});

test('addMultiInstrumentTrack adds a track, a Multi Instrument from the preset, and connects them', () => {
  const t = load({ presets: { [MULTI_KEY]: ['Split/80s Dream', 'Layer/BigBalladCombi'] } });
  const added = [];
  const connected = [];
  const parts = {
    addInstrument: (preset) => (added.push(preset), { slot: preset.relativePath }),
    connectTrackWithInstrument: (track, slot, port) => (connected.push([track.name, slot.slot, port]), 1),
  };
  const context = {
    mainTrackList: { getInsertPosition: () => 3 },
    functions: {
      addMediaTrack: (at, name, fmt) => ({ name, at, fmt, channel: { label: name } }),
      root: { environment: { find: () => null }, createFunctions: (n) => (n === 'MusicPartFunctions' ? parts : null) },
    },
  };
  t.request([
    { op: 'addMultiInstrumentTrack', preset: 'Split/80s Dream' },
    { op: 'addMultiInstrumentTrack', preset: 'layer/bigballadcombi', name: 'Pad' },
    { op: 'addMultiInstrumentTrack', preset: 'Chords/Missing' },
  ]);
  t.task.performEdit(context);
  const r = t.result().results;
  assert.deepEqual(r[0], { op: 'addMultiInstrumentTrack', track: '80s Dream', preset: 'Split/80s Dream', connected: true, channel: '80s Dream' });
  assert.deepEqual(r[1], { op: 'addMultiInstrumentTrack', track: 'Pad', preset: 'Layer/BigBalladCombi', connected: true, channel: 'Pad' });
  assert.match(r[2].error, /Studio One lists no Multi Instrument Chords\/Missing/);
  assert.deepEqual(added.map((p) => p.relativePath), ['Split/80s Dream', 'Layer/BigBalladCombi']);
  assert.deepEqual(connected, [['80s Dream', 'Split/80s Dream', -1], ['Pad', 'Layer/BigBalladCombi', -1]]);
});
