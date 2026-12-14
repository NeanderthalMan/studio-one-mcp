// Song, tracks, selection and transport ops in BridgeCore.js, against a fake
// document shaped like the 5.5.2 object model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/docbridge.js';

const plain = (v) => JSON.parse(JSON.stringify(v));

test('song: title, transport, unique track count, selection', () => {
  const { ask } = setup();
  const r = plain(ask('song').result);
  assert.equal(r.title, 'Live Song');
  assert.equal(r.trackCount, 3, 'a track with takes appears once, not once per lane');
  assert.deepEqual(r.selectedTracks, []);
  assert.deepEqual(
    [r.transport.playing, r.transport.recording, r.transport.loop, r.transport.tempo, r.transport.timeFormat],
    [false, false, false, 120, 'Bars'],
  );
  assert.deepEqual(r.transport.position, { seconds: 0, display: '0001.01.01.00' });
  assert.deepEqual(r.transport.loopRange.end, { seconds: 16, display: '0009.01.01.00' });
});

test('no song open: every document op fails cleanly', () => {
  const { ask } = setup({ noSong: true });
  for (const op of ['song', 'tracks', 'selectTrack', 'setTransport'])
    assert.deepEqual([ask(op, { name: 'x' }).ok, ask(op, { name: 'x' }).error], [false, 'no song open'], op);
});

test('tracks: deduplicated, with colour, channel, takes and events', () => {
  const { ask } = setup();
  const r = plain(ask('tracks').result);
  assert.deepEqual(r.map((t) => t.name), ['Vox', 'Bass', 'Keys']);
  const [vox, bass, keys] = r;
  assert.deepEqual([vox.takes, vox.eventCount, vox.events[0]], [2, 1, { name: 'Vox take', start: 0, end: 14.9, length: 14.9, muted: false }]);
  assert.deepEqual([bass.color, bass.channel, bass.eventCount], ['#00ff00', 'Bass', 0]);
  assert.deepEqual([keys.mediaType, keys.events[0].muted, keys.events[0].length], ['Music', true, 4]);
});

test('tracks: name filter, events off, max events', () => {
  const { ask } = setup();
  assert.deepEqual(plain(ask('tracks', { name: 'ke' }).result).map((t) => t.name), ['Keys']);
  assert.equal(plain(ask('tracks', { events: false }).result)[0].events, undefined);
  const keys = plain(ask('tracks', { name: 'keys', maxEvents: 1 }).result)[0];
  assert.deepEqual([keys.eventCount, keys.events.length], [2, 1]);
});

// The 2026-12-05 wiring: Keys sent its notes to the Bass's Mai Tai, so it played
// through the Bass channel. The parameter strings are as 5.5.2 shows them.
test('tracks: each instrument track names the instrument it plays, its preset and channel; a shared one is visible', () => {
  const { ask } = setup({
    synths: [{ name: 'Impact', preset: 'Kit' }, { name: 'Mai Tai', preset: 'Fat Bass*' }, { name: 'Mai Tai 2', preset: 'Soft Keys' }],
    tracks: [
      { name: 'Drums', mediaType: 'Music', instrument: { port: 'Sampler Input - 1 - Impact', output: 'Drums' } },
      { name: 'Bass', mediaType: 'Music', instrument: { port: 'Synth Input - 2 - Mai Tai', output: 'Bass' } },
      { name: 'Keys', mediaType: 'Music', instrument: { port: 'Synth Input - 2 - Mai Tai', output: 'Bass' } },
      { name: 'Idle', mediaType: 'Music' },
      { name: 'Vox' },
    ],
  });
  const r = plain(ask('tracks', { events: false }).result);
  const by = Object.fromEntries(r.map((t) => [t.name, t]));
  assert.deepEqual(by.Drums.instrument, { name: 'Impact', number: 1, preset: 'Kit', presetEdited: false, channel: 'Drums', input: 'Sampler Input' });
  assert.deepEqual(by.Bass.instrument, { name: 'Mai Tai', number: 2, preset: 'Fat Bass', presetEdited: true, channel: 'Bass', input: 'Synth Input', sharedWith: ['Keys'] });
  assert.deepEqual([by.Keys.instrument.name, by.Keys.instrument.channel, by.Keys.instrument.sharedWith], ['Mai Tai', 'Bass', ['Bass']]);
  assert.equal(by.Idle.instrument, null, 'an instrument track connected to nothing');
  assert.equal('instrument' in by.Vox, false, 'audio tracks have no instrument field');
});

test('tracks: rack numbers count the slots present, and an unparsed port is still named', () => {
  const { ask } = setup({
    synths: [{ name: 'Presence', preset: 'Piano', key: 'Inst01' }, { name: 'Mai Tai 4', preset: 'Lead', key: 'Inst03' }],
    tracks: [
      { name: 'Lead', mediaType: 'Music', instrument: { port: 'Synth Input - 2 - Mai Tai 4', output: 'Lead' } },
      { name: 'Ext', mediaType: 'Music', instrument: { port: 'Some Device', output: '' } },
    ],
  });
  const [lead, ext] = plain(ask('tracks', { events: false }).result);
  assert.deepEqual([lead.instrument.number, lead.instrument.preset], [2, 'Lead']);
  assert.deepEqual(ext.instrument, { name: 'Some Device', number: null, preset: null, presetEdited: null, channel: null, input: null });
});

test('selectTrack: exclusive by default, additive on request, errors for unknown/ambiguous', () => {
  const { ask } = setup({ tracks: [{ name: 'Gtr' }, { name: 'Gtr' }, { name: 'Vox' }, { name: 'Bass' }] });
  assert.deepEqual(plain(ask('selectTrack', { name: 'Vox' }).result), { selected: ['Vox'] });
  assert.deepEqual(plain(ask('selectTrack', { name: 'Bass', exclusive: false }).result), { selected: ['Vox', 'Bass'] });
  assert.deepEqual(plain(ask('selectTrack', { name: 'Bass' }).result), { selected: ['Bass'] });
  assert.match(ask('selectTrack', { name: 'Drums' }).error, /no track named Drums/);
  assert.match(ask('selectTrack', { name: 'Gtr' }).error, /ambiguous/);
  assert.deepEqual(plain(ask('song').result).selectedTracks, ['Bass']);
});

test('transport: actions run the matching command and report the new state', () => {
  const { ask, host } = setup();
  const play = plain(ask('transport', { action: 'play' }).result);
  assert.deepEqual([play.executed, play.transport.playing], [true, true]);
  assert.equal(plain(ask('transport', { action: 'stop' }).result).transport.playing, false);
  assert.equal(plain(ask('transport', { action: 'toggleLoop' }).result).transport.loop, true);
  assert.deepEqual(host.executed.map((e) => e.command), ['Transport/Start', 'Transport/Stop', 'Transport/Toggle Loop']);
  assert.match(ask('transport', { action: 'explode' }).error, /action must be one of/);
});

test('setTransport: tempo and position via parameters, toggles only when different', () => {
  const { ask, host } = setup();
  const r = plain(ask('setTransport', { tempo: 97.5, positionSeconds: 4, loop: true, precount: false }).result);
  assert.equal(r.tempo, 97.5);
  assert.deepEqual(r.position, { seconds: 4, display: '0003.01.01.00' });
  assert.deepEqual([r.loop, r.precount], [true, false]);
  assert.deepEqual(host.executed.map((e) => e.command), ['Transport/Toggle Loop'], 'precount was already off');
  ask('setTransport', { loop: true });
  assert.equal(host.executed.length, 1, 'loop already on: no toggle');
});

test('setTransport validates input', () => {
  const { ask, doc } = setup();
  assert.match(ask('setTransport', { tempo: 5 }).error, /tempo must be a number from 10 to 400/);
  assert.match(ask('setTransport', { tempo: '120' }).error, /tempo must be/);
  assert.match(ask('setTransport', { positionSeconds: -1 }).error, /positionSeconds/);
  assert.equal(doc.params.tempo.value, 120, 'rejected values are not applied');
});

test('song reports the file URL of the open document', () => {
  const { ask } = setup();
  assert.equal(plain(ask('song').result).fileUrl, 'file:///songs/Live Song/Live Song.song');
});

test('markers: positions via Recall Marker N, playhead restored', () => {
  const { ask, doc } = setup({ markers: [0, 16, 300] });
  doc.params.primaryTime.value = 7;
  const r = plain(ask('markers').result);
  assert.deepEqual(r.markers.map((m) => [m.number, m.seconds, m.display]), [[1, 0, '0001.01.01.00'], [2, 16, '0009.01.01.00'], [3, 300, '0151.01.01.00']]);
  assert.equal(doc.params.primaryTime.value, 7, 'playhead put back');
});

test('markers refuse while playing (reading them moves the playhead)', () => {
  const { ask, doc } = setup();
  doc.params.start.value = 1;
  assert.match(ask('markers').error, /stop playback first/);
});

test('addMarker at a position or at the playhead; playhead restored', () => {
  const { ask, doc, marks } = setup();
  doc.params.primaryTime.value = 3;
  const r = plain(ask('addMarker', { seconds: 8 }).result);
  assert.deepEqual([r.added, r.seconds, r.markers.map((m) => m.seconds)], [true, 8, [0, 8, 300]]);
  ask('addMarker');
  assert.deepEqual(marks, [0, 3, 8, 300], 'default is the playhead');
  assert.equal(doc.params.primaryTime.value, 3);
  assert.match(ask('addMarker', { seconds: -2 }).error, /seconds must be/);
});

test('deleteMarker by number or by position; unknown is an error', () => {
  const { ask, marks, doc } = setup({ markers: [0, 8, 16, 300] });
  doc.params.primaryTime.value = 5;
  assert.equal(plain(ask('deleteMarker', { number: 2 }).result).deleted.seconds, 8);
  assert.deepEqual(plain(ask('deleteMarker', { seconds: 16 }).result).markers.map((m) => m.seconds), [0, 300]);
  assert.deepEqual(marks, [0, 300]);
  assert.equal(doc.params.primaryTime.value, 5);
  assert.match(ask('deleteMarker', { number: 9 }).error, /no marker number 9/);
  assert.match(ask('deleteMarker', { seconds: 1.5 }).error, /no marker at 1.5s/);
});

test('selectEvents: by track(s), all, none; enables event commands', () => {
  const { ask, host } = setup();
  const one = plain(ask('selectEvents', { track: 'Keys' }).result);
  assert.deepEqual([one.selectedTracks, one.eventCommandsEnabled], [['Keys'], true]);
  assert.deepEqual(plain(ask('selectEvents', { tracks: ['Vox', 'Bass'] }).result).selectedTracks, ['Vox', 'Bass']);
  assert.equal(plain(ask('selectEvents', { all: true }).result).eventCommandsEnabled, true);
  assert.equal(plain(ask('selectEvents', { none: true }).result).events, 'none');
  assert.equal(host.Host.GUI.Commands.interpretCommand('Event', 'Mute Events', true), false, 'deselected');
  assert.match(ask('selectEvents', { track: 'Nope' }).error, /no track named Nope/);
  assert.match(ask('selectEvents', {}).error, /required/);
});

test('plugins: names from the plug-in picker (duplicates once), filtered; addPlugin inserts the class id', () => {
  const plugins = [{ name: 'Pro EQ', id: '{EQ}' }, { name: 'Compressor', id: '{COMP}' }, { name: 'Melodyne', id: '{MEL-VST}' }, { name: 'Melodyne', id: '{MEL-AU}' }];
  const { ask, doc } = setup({ plugins, tracks: [{ name: 'Vox' }, { name: 'Gtr' }, { name: 'Gtr' }] });
  assert.deepEqual(plain(ask('plugins', {}).result).plugins, ['Pro EQ', 'Compressor', 'Melodyne']);
  assert.deepEqual(plain(ask('plugins', { filter: 'comp' }).result).plugins, ['Compressor']);
  const r = plain(ask('addPlugin', { channel: 'Vox', plugin: 'pro eq' }).result);
  assert.equal(r.added, 'Pro EQ');
  assert.deepEqual(doc.consoleChannels[0].inserted, ['{EQ}']);
  assert.equal(plain(ask('addPlugin', { channel: 'Vox', plugin: 'Melodyne' }).result).added, 'Melodyne');
  assert.deepEqual(doc.consoleChannels[0].inserted, ['{EQ}', '{MEL-VST}'], 'the first of two same-named plug-ins');
  assert.match(ask('addPlugin', { channel: 'Vox', plugin: 'Nope' }).error, /no plug-in named Nope/);
  assert.match(ask('addPlugin', { channel: 'Bass', plugin: 'Pro EQ' }).error, /no channel named Bass/);
  assert.match(ask('addPlugin', { channel: 'Gtr', plugin: 'Pro EQ' }).error, /ambiguous/);
});

// ---- Note FX (so-i6d) -----------------------------------------------------------------

function noteFxSong() {
  const input = { name: 'Input Filter', params: { loKey: { value: 48, max: 127 }, hiVel: { value: 10000, max: 10000, unit: '%' } } };
  const arp = { name: 'Arpeggiator', bypassed: true, params: { playRate: { value: 3, max: 12 } } };
  const plugins = [{ name: 'Pro EQ', id: '{EQ}' }, { name: 'Input Filter', id: '{A7E3529F}', category: 'MusicEffect' }];
  const s = setup({
    plugins,
    tracks: [
      { name: 'Vox' },
      { name: 'Keys', mediaType: 'Music', noteFx: [input, arp] },
      { name: 'Lead', mediaType: 'Music', noteFx: [] },
      { name: 'Twin', mediaType: 'Music', noteFx: [] },
      { name: 'Twin', mediaType: 'Music', noteFx: [] },
    ],
  });
  return { ...s, input, arp };
}

test('plugins kind note lists the MusicEffect category (Note FX); the others stay apart', () => {
  const { ask } = noteFxSong();
  assert.deepEqual(plain(ask('plugins', { kind: 'note' }).result).plugins, ['Input Filter']);
  assert.deepEqual(plain(ask('plugins', {}).result).plugins, ['Pro EQ']);
});

test('noteFx lists each instrument track\'s Note FX rack by slot, or one track\'s', () => {
  const { ask } = noteFxSong();
  const keys = plain(ask('noteFx', { track: 'Keys' }).result);
  assert.deepEqual(keys, [{ track: 'Keys', inserts: [
    { slot: 0, key: 'Slot01', name: 'Input Filter', bypassed: false },
    { slot: 1, key: 'Slot02', name: 'Arpeggiator', bypassed: true },
  ] }]);
  assert.deepEqual(plain(ask('noteFx', {}).result).map((r) => [r.track, r.inserts.length]), [['Keys', 2], ['Lead', 0], ['Twin', 0], ['Twin', 0]]);
  assert.match(ask('noteFx', { track: 'Vox' }).error, /Vox is not an instrument track/);
  assert.match(ask('noteFx', { track: 'Nope' }).error, /no track named Nope/);
  assert.match(ask('noteFx', { track: 'Twin' }).error, /ambiguous/);
});

test('noteFxParams and setNoteFxParam reach the slot\'s Device; unknown names and slots are errors', () => {
  const { ask } = noteFxSong();
  const r = plain(ask('noteFxParams', { track: 'Keys', slot: 0, names: ['loKey', 'nope'] }).result);
  assert.deepEqual([r.plugin, r.params.map((p) => [p.name, p.value, p.max]), r.missing], ['Input Filter', [['loKey', 48, 127]], ['nope']]);
  const set = plain(ask('setNoteFxParam', { track: 'Keys', slot: 0, param: 'loKey', value: 60 }).result);
  assert.deepEqual([set.before.value, set.after.value, set.plugin], [48, 60, 'Input Filter']);
  assert.equal(plain(ask('setNoteFxParam', { track: 'Keys', slot: 0, param: 'loKey', normalized: 0 }).result).after.value, 0);
  assert.match(ask('setNoteFxParam', { track: 'Keys', slot: 0, param: 'loKey', normalized: 2 }).error, /normalized must be 0..1/);
  assert.match(ask('setNoteFxParam', { track: 'Keys', slot: 0, param: 'loKey' }).error, /give one of text, normalized or value/);
  assert.match(ask('setNoteFxParam', { track: 'Keys', slot: 0, param: 'swing', value: 1 }).error, /no parameter swing on Input Filter/);
  assert.match(ask('noteFxParams', { track: 'Keys', slot: 5, names: [] }).error, /no Note FX in slot 5 on Keys \(slots 0..1\)/);
  assert.match(ask('noteFxParams', { track: 'Lead', slot: 0, names: [] }).error, /its Note FX rack is empty/);
});

test('setNoteFxBypass flips the slot\'s bypass; removeNoteFx runs Device/Remove on that slot only', () => {
  const { ask, arp } = noteFxSong();
  assert.deepEqual(plain(ask('setNoteFxBypass', { track: 'Keys', slot: 1, bypassed: false }).result), { track: 'Keys', slot: 1, plugin: 'Arpeggiator', before: true, after: false });
  assert.equal(arp.bypassed, false);
  assert.deepEqual(plain(ask('removeNoteFx', { track: 'Keys', slot: 0 }).result), { track: 'Keys', slot: 0, plugin: 'Input Filter', executed: true });
  assert.deepEqual(plain(ask('noteFx', { track: 'Keys' }).result)[0].inserts, [{ slot: 0, key: 'Slot02', name: 'Arpeggiator', bypassed: false }], 'the slot left keeps its key and is numbered from 0');
  arp.refuseRemove = true;
  assert.equal(plain(ask('removeNoteFx', { track: 'Keys', slot: 0 }).result).executed, false);
  assert.match(ask('removeNoteFx', { track: 'Vox', slot: 0 }).error, /not an instrument track/);
});

test('metronome: read, set booleans and precount bars, validate range', () => {
  const { ask } = setup();
  assert.deepEqual(plain(ask('metronome', {}).result), { click: true, precount: false, preroll: false, precountBars: 1 });
  assert.deepEqual(plain(ask('metronome', { click: false, precount: true, precountBars: 2 }).result), { click: false, precount: true, preroll: false, precountBars: 2 });
  assert.match(ask('metronome', { precountBars: 17 }).error, /precountBars must be from 1 to 16/);
});

test('notes: per part, pitch / velocity 0-127 / times / beats; audio events skipped; capped', () => {
  const { ask } = setup({
    tracks: [
      { name: 'Keys', mediaType: 'Music', events: [
        { name: 'Riff', start: 2, end: 8, notes: [{ pitch: 64, velocity: 0.8, start: 2.28, end: 2.36 }, { pitch: 53, velocity: 1, start: 2.77, end: 2.81 }] },
        { name: 'Empty', start: 9, end: 10, notes: [] },
      ] },
      { name: 'Vox', events: [{ name: 'Take', start: 0, end: 4 }] },
    ],
  });
  const r = plain(ask('notes', { track: 'Keys' }).result);
  assert.deepEqual(r.parts.map((p) => [p.name, p.noteCount]), [['Riff', 2], ['Empty', 0]]);
  assert.deepEqual(r.parts[0].notes[0], { pitch: 64, velocity: 102, start: 2.28, end: 2.36, length: 0.08, beat: 4.56, muted: false });
  assert.equal(r.truncated, false);
  assert.equal(plain(ask('notes', { track: 'Keys', maxNotes: 2 }).result).truncated, false, 'exactly at the cap is not truncated');
  const capped = plain(ask('notes', { track: 'Keys', maxNotes: 1 }).result);
  assert.deepEqual([capped.parts[0].notes.length, capped.parts[0].noteCount, capped.truncated], [1, 2, true]);
  assert.deepEqual(plain(ask('notes', { track: 'Vox' }).result).parts, []);
  assert.match(ask('notes', { track: 'Nope' }).error, /no track named Nope/);
});

test('timeEdit runs Delete Time / Insert Silence in Loop over the range and puts the loop back', () => {
  const { ask, doc, timeEdits } = setup();
  doc.params.loopStart.value = 4;
  doc.params.loopEnd.value = 12;
  const del = plain(ask('timeEdit', { action: 'deleteTime', start: 20, end: 21.5 }).result);
  assert.deepEqual(del, { action: 'deleteTime', start: 20, end: 21.5, length: 1.5 });
  const ins = plain(ask('timeEdit', { action: 'insertSilence', start: '2.1.1.0', end: '3.1.1.0' }).result);
  assert.deepEqual([ins.start, ins.end], [2, 4]);
  assert.deepEqual(timeEdits, [['Delete Time in Loop', 20, 21.5], ['Insert Silence in Loop', 2, 4]]);
  assert.deepEqual([doc.params.loopStart.value, doc.params.loopEnd.value], [4, 12], 'loop range put back');
});

test('timeEdit: bad action, missing or reversed range, or playing is an error and edits nothing', () => {
  const { ask, doc, timeEdits } = setup();
  assert.match(ask('timeEdit', { action: 'shuffle', start: 1, end: 2 }).error, /deleteTime or insertSilence/);
  assert.match(ask('timeEdit', { action: 'deleteTime', start: 1 }).error, /start and end are required/);
  assert.match(ask('timeEdit', { action: 'deleteTime', start: 5, end: 3 }).error, /end must be after start/);
  assert.match(ask('timeEdit', { action: 'deleteTime', start: -1, end: 3 }).error, /time must be >= 0/);
  assert.deepEqual([doc.params.loopStart.value, doc.params.loopEnd.value], [0, 16]);
  doc.params.start.value = 1;
  assert.match(ask('timeEdit', { action: 'deleteTime', start: 1, end: 2 }).error, /stop playback first/);
  assert.deepEqual(timeEdits, []);
});
