// End to end over stdio: spawn the real MCP server against a temporary Songs
// folder and a temporary mailbox, and call its tools as a client would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync, copyFileSync } from 'node:fs';
import { unzipSync, zipSync } from 'fflate';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { writeSong, encodeUbjson, writeWav } from './helpers/fixtures.js';

const serverPath = fileURLToPath(new URL('../src/server.js', import.meta.url));
let client;
let songs;
let mcpHome;
let templates;
let pitchDir;
let presetDir;

const touch = (path, isoDate) => utimesSync(path, new Date(isoDate), new Date(isoDate));

before(async () => {
  songs = mkdtempSync(join(tmpdir(), 's1songs-'));
  mcpHome = mkdtempSync(join(tmpdir(), 's1home-'));
  // Saved song with two autosaves.
  const a = writeSong(join(songs, 'Demo Tune', 'Demo Tune.song'), { title: 'Demo Tune' });
  touch(a, '2026-01-02T00:00:00Z');
  touch(writeSong(join(songs, 'Demo Tune', 'History', 'Demo Tune 1 (Autosaved).song')), '2026-01-01T00:00:00Z');
  touch(writeSong(join(songs, 'Demo Tune', 'History', 'Demo Tune 2 (Autosaved).song')), '2026-01-01T12:00:00Z');
  // Older song whose title also contains "Tune".
  touch(writeSong(join(songs, 'Old Tune', 'Old Tune.song'), { title: 'Old Tune' }), '2025-06-01T00:00:00Z');
  // Never saved by hand: only autosaves.
  touch(writeSong(join(songs, 'Sketch', 'History', 'Sketch 1 (Autosaved).song')), '2026-02-01T00:00:00Z');
  // A folder Studio One made for a brand-new song: Media only, nothing to read.
  mkdirSync(join(songs, 'Brand New', 'Media'), { recursive: true });
  // A song template as Studio One keeps one: a .songtemplate beside its .data (a zipped song).
  templates = mkdtempSync(join(tmpdir(), 's1tpl-'));
  writeSong(join(templates, 'Songs', 'Band Tracking.data'), { title: 'Band Tracking' });
  writeFileSync(join(templates, 'Songs', 'Band Tracking.songtemplate'), '<SongTemplate title="Band Tracking" dataFile="Band Tracking.data"/>');

  // A user pitch-name set (a .pitchlist as Studio One saves one from the editor).
  pitchDir = mkdtempSync(join(tmpdir(), 's1pitch-'));
  writeFileSync(join(pitchDir, 'My Kit.pitchlist'), '<?xml version="1.0" encoding="UTF-8"?>\n<Music.PitchNameList>\n\t<Music.PitchName pitch="36" name="Kick"/>\n\t<Music.PitchName pitch="38" name="Snare"/>\n</Music.PitchNameList>\n');

  // A preset folder with one FX chain and one Multi Instrument (so-9jm.3).
  presetDir = mkdtempSync(join(tmpdir(), 's1presets-'));
  const parts = (n) => new TextEncoder().encode(`<PresetParts><PresetPart><Attribute id="Class:Name" value="${n}"/></PresetPart></PresetParts>`);
  mkdirSync(join(presetDir, 'PreSonus', 'FX Chains', 'Mixing'), { recursive: true });
  writeFileSync(join(presetDir, 'PreSonus', 'FX Chains', 'Mixing', 'De-Esser.multipreset'), zipSync({ 'presetparts.xml': parts('Multiband Dynamics') }));
  mkdirSync(join(presetDir, 'PreSonus', 'Multi Instrument', 'Split'), { recursive: true });
  writeFileSync(join(presetDir, 'PreSonus', 'Multi Instrument', 'Split', '80s Dream.instrument'), zipSync({ 'presetparts.xml': parts('Multi Instrument') }));

  client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: { ...process.env, STUDIO_ONE_SONGS: songs, STUDIO_ONE_MCP_HOME: mcpHome, STUDIO_ONE_TEMPLATES: templates, STUDIO_ONE_PITCH_NAMES: pitchDir, STUDIO_ONE_PRESETS: presetDir },
    }),
  );
});

after(() => client?.close());

async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content[0].text;
  return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
}

test('exposes the song and live tools', async () => {
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'fx_chains', 'live_fx_chain',
    'instrument_presets',
    'live_add_bus', 'live_add_instrument_track', 'live_add_marker', 'live_add_notes', 'live_add_plugin', 'live_add_send', 'live_add_track', 'live_arranger', 'live_bounce', 'live_bypass_insert', 'live_changes', 'live_channel_preset', 'live_channels', 'live_close_song', 'live_command', 'live_create_part', 'live_delete_marker',
    'live_edit_controllers', 'live_edit_envelope', 'live_edit_events','live_edit_notes', 'live_edit_pitch_names', 'live_enable_outputs', 'live_eval', 'live_events', 'live_fades', 'live_fat_channel', 'live_import_audio', 'live_import_midi', 'live_inserts', 'live_instrument_params', 'live_io', 'live_key', 'live_list_commands', 'live_load_sounds', 'live_macros', 'live_markers', 'live_meters', 'live_mix_snapshot', 'live_move_insert', 'live_new_song', 'live_notes', 'live_open_song', 'live_pitch_names', 'live_plugin_params', 'live_plugin_preset', 'live_plugin_snapshot', 'live_plugins', 'live_record', 'live_record_setup',
    'live_redo', 'live_reload_song', 'live_remove_note_fx', 'live_remove_plugin', 'live_rename_marker', 'live_run_macro', 'live_save', 'live_select_events', 'live_select_track', 'live_sends', 'live_set_automation',
    'live_set_channel', 'live_set_instrument_param', 'live_set_io', 'live_set_loop', 'live_set_plugin_param', 'live_set_send', 'live_set_song_setup', 'live_set_transport', 'live_song', 'live_status', 'live_switch_song', 'live_takes', 'live_tempo', 'live_time_edit', 'live_time_signature', 'live_track_edit', 'live_track_state',
    'live_tracks', 'live_transport', 'live_undo', 'live_write_automation',
    'song_chord_edit', 'song_chords', 'song_controller_edit', 'song_controllers', 'song_diff', 'song_envelope_edit', 'song_envelopes', 'song_export_midi', 'song_enable_outputs', 'song_history','song_import_audio', 'song_instrument_outputs', 'song_instruments', 'song_list', 'song_load_sounds', 'song_mix_edit', 'song_mixer', 'song_note_edit', 'song_part_notes', 'song_pattern_edit', 'song_patterns', 'song_pitch_name_edit', 'song_pitch_names', 'song_plugin_state', 'song_plugin_state_edit', 'song_plugin_transplant', 'song_read', 'song_setup', 'song_setup_edit', 'song_templates',
    'pitch_name_sets',
  ].sort());
});

test('song_instrument_outputs and song_enable_outputs give an Impact output its own mixer channel (so-9jm.4)', async () => {
  const enc = (s) => new TextEncoder().encode(s);
  const ports = ['Impact St 1', 'Impact St 2', 'Impact M 1'].map((l, i) => `\t\t\t\t\t<PortDescription ${i ? '' : 'flags="3" '}subType="${i === 2 ? 1 : 3}" label="${l}"/>`).join('\n');
  const synths = `<?xml version="1.0" encoding="UTF-8"?>\n<AudioSynthFolder>\n\t<Attributes name="Inst01">\n\t\t<Attributes x:id="deviceData" name="Impact">\n\t\t\t<UID x:id="uniqueID" uid="{DEV-1}"/>\n\t\t</Attributes>\n\t\t<Attributes x:id="ghostData" presetType="fxpreset">\n\t\t\t<Attributes x:id="classInfo" classID="{3713E26C-2FCA-4024-9F25-17E9D2BE2B9B}" name="Impact" category="AudioSynth" subCategory="(Native)/Sampler/Drum"/>\n\t\t\t<Attributes x:id="IO">\n\t\t\t\t<List x:id="audioOutputs">\n${ports}\n\t\t\t\t</List>\n\t\t\t</Attributes>\n\t\t</Attributes>\n\t\t<List x:id="synthChannels">\n\t\t\t<UID uid="{CH-1}"/>\n\t\t</List>\n\t</Attributes>\n</AudioSynthFolder>`;
  const tracks = `<MusicTrackDevice>\n\t\t\t<MusicTrackChannel name="Channel01" label="Drums">\n\t\t\t\t<Connection x:id="destination" objectID="{DEV-1}/MusicInput00" friendlyName="1 - Impact/Sampler Input"/>\n\t\t\t</MusicTrackChannel>\n</MusicTrackDevice>`;
  const mixer = `<AudioMixer>\n\t\t<ChannelGroup name="AudioSynth" flags="1">\n\t\t\t<AudioSynthChannel gain="1" pan="0.5" name="Channel01" label="Drums" color="FF000000" synthPort="0">\n\t\t\t\t<UID x:id="uniqueID" uid="{CH-1}"/>\n\t\t\t\t<Connection x:id="destination" objectID="{MAIN}/Input" friendlyName="Main"/>\n\t\t\t</AudioSynthChannel>\n\t\t</ChannelGroup>\n</AudioMixer>`;
  const dir = mkdtempSync(join(tmpdir(), 's1drums-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'Drum Song.song');
  writeFileSync(path, zipSync({ 'Devices/audiosynthfolder.xml': enc(synths), 'Devices/musictrackdevice.xml': enc(tracks), 'Devices/audiomixer.xml': enc(mixer) }));

  const before = await call('song_instrument_outputs', { song: path });
  assert.equal(before.isError, false, before.text);
  assert.deepEqual(before.data[0].outputs.map((o) => [o.label, o.stereo, o.channel]), [['Impact St 1', true, 'Drums'], ['Impact St 2', true, null], ['Impact M 1', false, null]]);

  const r = await call('song_enable_outputs', { song: path, outputs: [{ track: 'Drums', outputs: [2, 'Impact M 1'] }] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.data.outputs[0].enabled, [{ port: 2, output: 'Impact St 2', channel: 'Impact St 2' }, { port: 3, output: 'Impact M 1', channel: 'Impact M 1' }]);
  assert.match(r.data.backup, /Drum Song before-outputs\.song\.bak$/);
  const mx = new TextDecoder().decode(unzipSync(readFileSync(path))['Devices/audiomixer.xml']);
  assert.match(mx, /label="Impact M 1"[^>]*synthPort="2">\s*<SpeakerSetup x:id="speakerType" type="Mono"\/>/);
  const after = await call('song_instrument_outputs', { song: path, track: 'Drums' });
  assert.deepEqual(after.data[0].outputs.map((o) => o.enabled), [true, true, true]);

  const bad = await call('song_enable_outputs', { song: path, outputs: [{ track: 'Drums', outputs: ['Impact St 9'] }] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /no output "Impact St 9". Its outputs: 1 Impact St 1, 2 Impact St 2, 3 Impact M 1/);
});

test('song_setup reads Song Setup and meta information; song_setup_edit and live_set_song_setup write them (so-ciz.3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's1setup-'));
  const path = join(dir, 'Probe.song');
  copyFileSync(fileURLToPath(new URL('./fixtures/ccprobe.song', import.meta.url)), path);

  const r = await call('song_setup', { song: path });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual([r.data.sampleRate, r.data.bitDepth, r.data.end.seconds, r.data.metadata.title, r.data.masterWithEffects], [44100, 24, 300, 'ccprobe', true]);
  assert.equal(r.data.timecode.frameType, 1);

  const e = await call('song_setup_edit', { song: path, bitDepth: 32, end: '9', metadata: { genre: 'Ambient', year: '2027' }, timecode: { timeOffset: 3600 } });
  assert.equal(e.isError, false, e.text);
  assert.match(e.data.backup, /Probe before-setup\.song\.bak$/);
  assert.deepEqual(e.data.changed, ['bitDepth', 'metadata.genre', 'metadata.year', 'timecode.timeOffset', 'end']);
  const after = await call('song_setup', { song: path });
  assert.deepEqual([after.data.bitDepth, after.data.end.bar, after.data.lengthSeconds, after.data.metadata.genre, after.data.timecode.timeOffset], [32, 9, 16, 'Ambient', 3600]);

  // Not the song open in Studio One (no bridge here): the file is edited on disk.
  const live = await call('live_set_song_setup', { song: path, popup: true });
  assert.equal(live.isError, false, live.text);
  assert.equal((await call('song_setup', { song: path })).data.popup, true);

  const sr = await call('song_setup_edit', { song: path, sampleRate: 48000 });
  assert.equal(sr.isError, true);
  assert.match(sr.text, /sample rate cannot be changed here/);
});

test('live_io on a saved song with no audio device says so', async () => {
  const r = await call('live_io', { song: 'Demo Tune' });
  assert.equal(r.isError, true);
  assert.match(r.text, /no Devices\/audioiomanager\.xml in the song/);
});

test('live_plugin_preset checks its arguments before asking Studio One', async () => {
  const a = await call('live_plugin_preset', { action: 'save', channel: 'Vox' });
  assert.equal(a.isError, true);
  assert.match(a.text, /give channel and slot \(an insert\) or track/);
  const b = await call('live_plugin_preset', { action: 'load', channel: 'Vox', slot: 0 });
  assert.match(b.text, /load needs preset/);
  const c = await call('live_plugin_preset', { action: 'save', track: 'Keys' });
  assert.match(c.text, /save needs name/);
});

test('fx_chains lists FX chains and Multi Instruments from the preset folders (so-9jm.3)', async () => {
  const fx = await call('fx_chains');
  assert.equal(fx.isError, false);
  assert.deepEqual(fx.data.chains.map((c) => [c.preset, c.parts.map((p) => p.plugin)]), [['Mixing/De-Esser', ['Multiband Dynamics']]]);
  const multi = await call('fx_chains', { kind: 'multi' });
  assert.deepEqual(multi.data.chains.map((c) => c.preset), ['Split/80s Dream']);
});

test('live_channel_preset saves a channel of a saved song and loads it onto another; live_fat_channel needs Studio One (so-d4c.8)', async () => {
  const enc = (s) => new TextEncoder().encode(s);
  const chan = (label, uid, gain, slots) =>
    `<AudioTrackChannel gain="${gain}" pan="0.5" label="${label}"><UID x:id="uniqueID" uid="${uid}"/><Attributes x:id="Inserts">${slots}<Attributes x:id="Presets" pname="default" dirty="0"/></Attributes></AudioTrackChannel>`;
  const fat = '<Attributes name="FX01"><Attributes x:id="deviceData" name="Fat Channel"><UID x:id="uniqueID" uid="{DEV-1}"/></Attributes><Attributes x:id="ghostData"><Attributes x:id="classInfo" classID="{FAT}" name="Fat Channel" subCategory="(Native)/Mixing"/></Attributes><UID x:id="uniqueID" uid="{SLOT-1}"/><String x:id="presetPath" text="Presets/Channels/Vox/1 - Fat Channel.fxpreset"/></Attributes>';
  const mixer = `<AudioMixer><Attributes x:id="channels"><ChannelGroup name="AudioTrack">${chan('Vox', '{VOX}', '0.5', fat)}${chan('Gtr', '{GTR}', '1', '')}</ChannelGroup></Attributes></AudioMixer>`;
  const path = join(songs, 'Preset Probe.song');
  writeFileSync(path, zipSync({ 'metainfo.xml': enc('<MetaInformation/>'), 'Devices/audiomixer.xml': enc(mixer), 'Presets/Channels/Vox/1 - Fat Channel.fxpreset': enc('fat state') }));

  const saved = await call('live_channel_preset', { action: 'save', channel: 'Vox', name: 'Warm Vox', song: path });
  assert.equal(saved.isError, false, saved.text);
  assert.equal(saved.data.preset, 'Warm Vox');
  assert.equal(saved.data.settings.volumeDb, -6);
  const list = await call('live_channel_preset', { action: 'list' });
  assert.deepEqual(list.data.presets.map((p) => [p.preset, p.plugins]), [['Warm Vox', ['Fat Channel']]]);
  const loaded = await call('live_channel_preset', { action: 'load', channel: 'Gtr', preset: 'Warm Vox', song: path });
  assert.equal(loaded.isError, false, loaded.text);
  const files = unzipSync(readFileSync(path));
  const xml = new TextDecoder().decode(files['Devices/audiomixer.xml']);
  assert.match(xml, /<AudioTrackChannel gain="0.5" pan="0.5" label="Gtr">/);
  assert.match(xml, /presetPath" text="Presets\/Channels\/Gtr\/1 - Fat Channel.fxpreset"/);
  assert.equal(new TextDecoder().decode(files['Presets/Channels/Gtr/1 - Fat Channel.fxpreset']), 'fat state');

  const bad = await call('live_channel_preset', { action: 'load', channel: 'Gtr', preset: 'Nope', song: path });
  assert.match(bad.text, /no channel preset "Nope"/);
  const fc = await call('live_fat_channel', { channel: 'Vox', set: { 'comp.on': 1 } });
  assert.equal(fc.isError, true);
});

test('live_fx_chain and live_add_instrument_track check their arguments before asking Studio One (so-9jm.3)', async () => {
  const a = await call('live_fx_chain', { action: 'save', channel: 'Vox' });
  assert.equal(a.isError, true);
  assert.match(a.text, /save needs name/);
  const b = await call('live_fx_chain', { action: 'load', channel: 'Vox' });
  assert.match(b.text, /load needs chain/);
  const c = await call('live_fx_chain', { action: 'load', channel: 'Vox', chain: 'No Such Chain' });
  assert.match(c.text, /No FX chain "No Such Chain"/);
  const d = await call('live_add_instrument_track', { instrument: 'Mai Tai', multi_instrument: 'Split/80s Dream' });
  assert.match(d.text, /give instrument .* or multi_instrument/);
  const e = await call('live_add_instrument_track', {});
  assert.match(e.text, /give instrument .* or multi_instrument/);
  const f = await call('live_add_instrument_track', { multi_instrument: 'Nope' });
  assert.match(f.text, /No Multi Instrument "Nope"/);
});

test('song_list: newest first, autosave-only songs flagged, empty folders skipped', async () => {
  const { data } = await call('song_list');
  assert.deepEqual(data.map((s) => [s.title, !!s.unsaved, s.autosaves]), [
    ['Sketch', true, 1],
    ['Demo Tune', false, 2],
    ['Old Tune', false, 0],
  ]);
  assert.deepEqual((await call('song_list', { query: 'tune', limit: 1 })).data.map((s) => s.title), ['Demo Tune']);
});

test('song_read summary by exact title', async () => {
  const { data } = await call('song_read', { song: 'Demo Tune' });
  assert.equal(data.title, 'Demo Tune');
  assert.deepEqual(data.tempo, [120, 60]);
  assert.equal(data.tracks[0].name, 'Vox');
  assert.equal(data.otherMatches, undefined);
});

test('song_chords and song_chord_edit on a song with no chord track', async () => {
  const { data } = await call('song_chords', { song: 'Demo Tune', analyze: true });
  assert.equal(data.chordTrack, null);
  assert.match(data.note, /no chord track/);
  assert.match(data.analysis.note, /no instrument notes/);
  const edit = await call('song_chord_edit', { song: 'Demo Tune', chords: [{ chord: 'Am', at: '1' }] });
  assert.ok(edit.isError);
  assert.match(edit.text, /Open Chord Track/);
});

test('song_controller_edit writes a swell and song_controllers reads it back (so-23qmu)', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 's1cc-')), 'ccprobe.song');
  copyFileSync(fileURLToPath(new URL('./fixtures/ccprobe.song', import.meta.url)), path);
  const edit = await call('song_controller_edit', { song: path, track: 'ccprobe', shapes: [{ shape: 'ramp', controller: 11, from: 10, to: 120, start: '1.1', end: '1.2' }, { shape: 'scoop', semitones: 1 }] });
  assert.equal(edit.isError, false, edit.text);
  assert.match(edit.data.backup, /before-controllers\.song\.bak$/);
  const { data } = await call('song_controllers', { song: path, track: 'ccprobe' });
  const cc11 = data.parts[0].lanes.find((l) => l.lane === 'cc11');
  assert.equal(cc11.points[0].value, 10);
  assert.ok(cc11.points.some((p) => p.beats === 1 && p.value === 120));
  const bad = await call('song_controller_edit', { song: path, track: 'ccprobe', shapes: [{ shape: 'wobble' }] });
  assert.equal(bad.isError, true);
});

test('song_note_edit adds a note and song_part_notes reads it back (so-5nm.3)', async () => {
  const path = writeSong(join(mkdtempSync(join(tmpdir(), 's1notes-')), 'Notes.song'), { extras: true });
  const edit = await call('song_note_edit', { song: path, track: 'Keys', add: [{ at: '2.2', pitch: 62, length: 0.5, velocity: 80 }], delete: [2] });
  assert.equal(edit.isError, false, edit.text);
  assert.match(edit.data.backup, /before-notes\.song\.bak$/);
  const { data } = await call('song_part_notes', { song: path, track: 'Keys' });
  assert.deepEqual(data.parts[0].notes.map((n) => [n.id, n.pitch, n.velocity]), [[1, 60, 102], [4, 62, 80]]);
  const bad = await call('song_note_edit', { song: path, track: 'Keys', delete: [99] });
  assert.equal(bad.isError, true);
});

test('pitch names: list sets, apply one, then add notes and pattern steps by name (so-97c.6)', async () => {
  const sets = await call('pitch_name_sets');
  assert.deepEqual(sets.data.sets.map((x) => [x.name, x.count]), [['My Kit', 2], ['GM Drums', 47]]);
  assert.deepEqual((await call('pitch_name_sets', { set: 'my kit' })).data.names.map((n) => [n.pitch, n.name, n.note]), [[36, 'Kick', 'C1'], [38, 'Snare', 'D1']]);

  const path = join(mkdtempSync(join(tmpdir(), 's1pn-')), 'ccprobe.song');
  copyFileSync(fileURLToPath(new URL('./fixtures/ccprobe.song', import.meta.url)), path);
  assert.deepEqual((await call('song_pitch_names', { song: path })).data.tracks, [{ track: 'ccprobe CH1', drumMode: false, names: [] }]);
  const noNames = await call('song_note_edit', { song: path, track: 'ccprobe CH1', add: [{ at: '1.1', pitch: 'Kick', length: 0.25 }] });
  assert.equal(noNames.isError, true);
  assert.match(noNames.text, /no pitch names/);

  const edit = await call('song_pitch_name_edit', { song: path, track: 'ccprobe CH1', set: 'GM Drums', drum_mode: true, names: [{ pitch: 'C1', name: 'Kick' }] });
  assert.equal(edit.isError, false, edit.text);
  assert.match(edit.data.backup, /before-pitchnames\.song\.bak$/);
  const { data } = await call('song_pitch_names', { song: path, track: 'ccprobe CH1' });
  assert.equal(data.tracks[0].drumMode, true);
  assert.equal(data.tracks[0].names.length, 47);
  assert.deepEqual(data.tracks[0].names.find((n) => n.pitch === 36), { pitch: 36, name: 'Kick', note: 'C1' });

  const notes = await call('song_note_edit', { song: path, track: 'ccprobe CH1', add: [{ at: '1.1', pitch: 'Kick', length: 0.25 }, { at: '1.2', pitch: 'snare', length: 0.25 }, { at: '1.3', pitch: 'F#1', length: 0.25 }] });
  assert.equal(notes.isError, false, notes.text);
  const read = (await call('song_part_notes', { song: path, track: 'ccprobe CH1' })).data;
  for (const p of [36, 38, 42]) assert.ok(read.parts[0].notes.some((n) => n.pitch === p), `note ${p} written`);

  const pat = await call('song_pattern_edit', { song: path, edits: [{ track: 'ccprobe CH1', create: { at: '2.1' }, variations: [{ notes: [{ step: 1, pitch: 'Kick' }, { step: 5, pitch: 'Closed HiHat' }] }] }] });
  assert.equal(pat.isError, false, pat.text);
  assert.deepEqual(pat.data.patterns[0].readBack[0].variations[0].notes.map((n) => [n.step, n.pitch]), [[1, 36], [5, 42]]);

  const bad = await call('song_pitch_name_edit', { song: path, track: 'ccprobe CH1', set: 'No Such Set' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /no pitch-name set "No Such Set"; there are "My Kit", "GM Drums"/);
});

test('song_read: partial title picks the newest and names the others', async () => {
  const { data } = await call('song_read', { song: 'tune' });
  assert.equal(data.title, 'Demo Tune');
  assert.deepEqual(data.otherMatches, ['Old Tune']);
});

test('song_read full with a track filter; autosave-only songs are readable', async () => {
  const full = (await call('song_read', { song: 'Demo Tune', detail: 'full', track: 'vo' })).data;
  assert.equal(full.tracks.length, 1);
  assert.equal(full.tracks[0].layers.length, 2);
  assert.ok(full.mixer.length > 0);
  assert.equal((await call('song_read', { song: 'Sketch' })).data.tracks[0].name, 'Vox');
});

test('song_read: unknown song is a tool error, not a crash', async () => {
  const r = await call('song_read', { song: 'does not exist' });
  assert.equal(r.isError, true);
  assert.match(r.text, /No song matching/);
});

test('song_history: autosaves newest first, also for autosave-only songs', async () => {
  const { data } = await call('song_history', { song: 'Demo Tune' });
  assert.deepEqual(data.map((h) => h.file.split('/').pop()), ['Demo Tune 2 (Autosaved).song', 'Demo Tune 1 (Autosaved).song']);
  assert.equal((await call('song_history', { song: 'Sketch' })).data.length, 1);
});

test('song_diff: against the newest autosave by default, older to newer; errors without autosaves', async () => {
  const { data } = await call('song_diff', { song: 'Demo Tune' });
  // The save (2026-01-02) is newer than both autosaves, so the newest autosave is "from".
  assert.equal(data.from.split('/').pop(), 'Demo Tune 2 (Autosaved).song');
  assert.equal(data.to.split('/').pop(), 'Demo Tune.song');
  assert.deepEqual([data.changes, data.diff], [0, []]);
  const none = await call('song_diff', { song: 'Old Tune' });
  assert.equal(none.isError, true);
  assert.match(none.text, /no autosaves/);
});

test('live_status without a bridge explains how to install it', async () => {
  const { data } = await call('live_status');
  assert.equal(data.connected, false);
  assert.match(data.reason, /External Devices/);
});

test('live tools fail cleanly when the bridge is not loaded', async () => {
  const r = await call('live_channels');
  assert.equal(r.isError, true);
  assert.match(r.text, /bridge not loaded/);
});

test('live_status when Studio One closed the bridge', async () => {
  mkdirSync(join(mcpHome, 'mailbox'), { recursive: true });
  writeFileSync(join(mcpHome, 'mailbox', 'status.json'), '﻿' + JSON.stringify({ protocol: 1, closed: true }));
  const { data } = await call('live_status');
  assert.equal(data.connected, false);
  assert.match(data.reason, /closed/);
});

test('song_templates and live_new_song: a new song from a template, written into the Songs folder (so-ciz.2)', async () => {
  const { data: list } = await call('song_templates');
  assert.deepEqual(list.map((t) => [t.name, t.data.endsWith('Band Tracking.data')]), [['Band Tracking', true]]);
  const made = await call('live_new_song', { title: 'Night Drive', template: 'band', open: false });
  assert.equal(made.isError, false, made.text);
  assert.equal(made.data.created, join(songs, 'Night Drive', 'Night Drive.song'));
  assert.equal(made.data.opened, false);
  assert.equal((await call('song_read', { song: 'Night Drive' })).data.title, 'Night Drive');
  const again = await call('live_new_song', { title: 'Night Drive', template: 'band', open: false });
  assert.equal(again.isError, true);
  assert.match(again.text, /already exists/);
  const none = await call('live_new_song', { title: 'Other', template: 'orchestra', open: false });
  assert.equal(none.isError, true);
  assert.match(none.text, /No song template matching "orchestra"\. Templates: Band Tracking/);
});

test('live_open_song, live_switch_song and live_close_song fail cleanly without Studio One (so-ciz.2)', async () => {
  const missing = await call('live_open_song', { song: 'does not exist' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /No song matching/);
  // No bridge: the open is handed to the OS, which only macOS and Windows do.
  if (process.platform === 'linux') {
    const r = await call('live_switch_song', { song: 'Old Tune' });
    assert.equal(r.isError, true);
    assert.match(r.text, /only done on macOS and Windows/);
  }
  const close = await call('live_close_song');
  assert.equal(close.isError, true);
  assert.match(close.text, /bridge not loaded|closed/);
});

test('live_record refuses without confirm: true (it writes a take into the song)', async () => {
  const r = await client.callTool({ name: 'live_record', arguments: {} });
  assert.equal(r.isError, true);
  const r2 = await client.callTool({ name: 'live_record', arguments: { confirm: false } });
  assert.equal(r2.isError, true);
});

test('song_envelope_edit moves, thins and deletes points; song_envelopes reads them (so-hhn.3)', async () => {
  const path = writeSong(join(songs, 'Env Tune', 'Env Tune.song'), { title: 'Env Tune' });
  const entries = unzipSync(readFileSync(path));
  entries['Envelopes/Vox/Volume.envelopex'] = new Uint8Array(encodeUbjson({ events: [{ value: 0.5 }, { start: 1, value: 0.6 }, { start: 2, value: 0.7 }, { start: 3, value: 0.2 }] }));
  writeFileSync(path, zipSync(entries));
  const read = await call('song_envelopes', { song: path, channel: 'Vox' });
  assert.deepEqual(read.data.envelopes[0].points.map((p) => [p.index, p.beat, p.value]), [[1, 0, 0.5], [2, 1, 0.6], [3, 2, 0.7], [4, 3, 0.2]]);
  const moved = await call('song_envelope_edit', { song: path, channel: 'Vox', parameter: 'Volume', action: 'move', points: [4], shift: 1, value: 0.3 });
  assert.equal(moved.isError, false, moved.text);
  assert.match(moved.data.backup, /before-envelope\.song\.bak$/);
  assert.deepEqual(moved.data.points.map((p) => [p.beat, p.value]), [[0, 0.5], [1, 0.6], [2, 0.7], [4, 0.3]]);
  const thinned = await call('song_envelope_edit', { song: path, channel: 'Vox', parameter: 'Volume', action: 'thin', to: '1.3' });
  assert.deepEqual([thinned.data.removed, thinned.data.after], [1, 3]);
  const deleted = await call('song_envelope_edit', { song: path, channel: 'Vox', parameter: 'Volume', action: 'delete', points: [3] });
  assert.equal(deleted.data.after, 2);
  const after = await call('song_envelopes', { song: path });
  assert.deepEqual(after.data.envelopes.map((e) => [e.channel, e.parameter, e.points.length]), [['Vox', 'Volume', 2]]);
  const bad = await call('song_envelope_edit', { song: path, channel: 'Vox', parameter: 'Volume', action: 'move', points: [9], shift: 1 });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /no point 9/);
});

test('song_import_audio puts a WAV on a track; song_read shows it (so-ooa.2)', async () => {
  const path = writeSong(join(songs, 'Import Tune', 'Import Tune.song'), { title: 'Import Tune' });
  const wav = writeWav(join(mkdtempSync(join(tmpdir(), 's1wav-')), 'Shaker Loop.wav'), { channels: 2, frames: 88200 });
  const r = await call('song_import_audio', { song: path, file: wav, track: 'Vox', position: '2' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.data.backup, /before-import\.song\.bak$/);
  assert.deepEqual([r.data.imported.track, r.data.imported.name, r.data.imported.start.bar, r.data.imported.lengthBeats], ['Vox', 'Shaker Loop', 2, 4]);
  const read = await call('song_read', { song: path, detail: 'full' });
  assert.ok(read.data.tracks.find((t) => t.name === 'Vox').events.some((e) => e.file === wav && e.start.bar === 2));
  // live_import_audio on a song that is not open edits the file; create needs it open.
  const created = await call('live_import_audio', { song: path, file: wav, track: 'Shaker', create: true });
  assert.equal(created.isError, true);
  assert.match(created.text, /needs the song open/);
  const loop = await call('song_import_audio', { song: path, file: '/tmp/Beat.audioloop', track: 'Vox' });
  assert.equal(loop.isError, true);
  assert.match(loop.text, /packed Studio One audio loop/);
});

test('song_export_midi writes a saved song as a .mid beside it; live_import_midi checks its file first (so-ooa.3)', async () => {
  const path = writeSong(join(songs, 'Midi Tune', 'Midi Tune.song'), { title: 'Midi Tune', extras: true });
  const r = await call('song_export_midi', { song: path });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.file, join(songs, 'Midi Tune', 'Midi Tune.mid'));
  assert.deepEqual(r.data.tracks, [{ name: 'Keys', notes: 2 }]);
  const mid = readFileSync(r.data.file);
  assert.equal(mid.toString('latin1', 0, 4), 'MThd');
  const again = await call('song_export_midi', { song: path });
  assert.equal(again.isError, true);
  assert.match(again.text, /already exists; pass overwrite/);
  const some = await call('song_export_midi', { song: path, from: '2', to: '2.2', overwrite: true });
  assert.deepEqual(some.data.tracks, [{ name: 'Keys', notes: 1 }]);
  const saveClosed = await call('song_export_midi', { song: path, save: true, overwrite: true });
  assert.equal(saveClosed.isError, true);
  assert.match(saveClosed.text, /save is for the song open in Studio One/);

  const missing = await call('live_import_midi', { file: '/nonexistent/tune.mid' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no such file/);
  // A real file, but no Studio One to put it in.
  const noBridge = await call('live_import_midi', { file: r.data.file });
  assert.equal(noBridge.isError, true);
});
