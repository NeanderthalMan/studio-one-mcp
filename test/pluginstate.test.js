// A plug-in's saved state edited in the .song (so-5nm.2, ported from
// studio-one-file's vstpreset.py and ToontrackDriver). Like their
// test_vstpreset.py, the fixtures are built from the format as they verified
// it (VST3 preset container, JUCE VstW wrapper, Toontrack DSL text), not from
// the writer under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { VstPreset, parseDsl, toontrack, driverFor, readPluginState, pluginStateEdit, pluginTransplant, filePluginStateEdit, filePluginTransplant } from '../src/pluginstate.js';

const TRAILER = Buffer.concat([Buffer.alloc(8), Buffer.from('JUCEPrivateData'), Buffer.from([0, 1, 1]), Buffer.from('Bypass\0')]);
const DSL = 'PlugVersion 3.0.6\nSAMPLER {\nHQ {\nsoundlib "EZX3_EZdrummer3_MainRoom"\nmastervol 1\nmastervol2 1\n}\n}\n';
const KEYS_DSL = 'SAMPLER {\n  soundlib "EZkeys2_Grand"\n  channel {\n    volume 0.8\n  }\n  channel {\n    volume 0.5\n  }\n}\n';
const EZD = 'A'.repeat(32);
const KONTAKT = 'B'.repeat(32);

// A .vstpreset: header, Comp / Cont / Info chunks, chunk list.
function vstpreset(comp, classId = EZD, cont = Buffer.alloc(0)) {
  const chunks = [['Comp', Buffer.from(comp)], ['Cont', cont], ['Info', Buffer.from('<Info><x/></Info>')]];
  let off = 48;
  const entries = chunks.map(([id, blob]) => { const e = [id, off, blob.length]; off += blob.length; return e; });
  const header = Buffer.alloc(48);
  header.write('VST3', 0, 'latin1');
  header.writeInt32LE(1, 4);
  header.write(classId, 8, 'latin1');
  header.writeBigInt64LE(BigInt(off), 40);
  const list = Buffer.alloc(8 + 20 * entries.length);
  list.write('List', 0, 'latin1');
  list.writeInt32LE(entries.length, 4);
  entries.forEach(([id, o, s], i) => { list.write(id, 8 + 20 * i, 'latin1'); list.writeBigInt64LE(BigInt(o), 12 + 20 * i); list.writeBigInt64LE(BigInt(s), 20 + 20 * i); });
  return Buffer.concat([header, ...chunks.map((c) => c[1]), list]);
}

// EZdrummer / EZbass: the JUCE VstW wrapper round the text.
function wrapped(text) {
  const body = Buffer.concat([Buffer.from(text), TRAILER]);
  const total = 176 + body.length;
  const head = Buffer.alloc(176);
  head.write('VstW', 0, 'latin1');
  head.writeInt32BE(8, 4);
  head.writeInt32BE(1, 8);
  head.write('CcnK', 16, 'latin1');
  head.writeInt32BE(total - 24, 20);
  head.write('FBCh', 24, 'latin1');
  head.writeInt32BE(2, 28);
  head.write('EZd3', 32, 'latin1');
  head.writeInt32BE(total - 176, 172);
  return Buffer.concat([head, body]);
}
const raw = (text) => Buffer.concat([Buffer.from(text), TRAILER]); // EZkeys: no wrapper

const synth = (n, name, cls, path) => `
	<Attributes name="Inst0${n}">
		<UID x:id="deviceClassID" uid="${cls}"/>
		<Attributes x:id="deviceData" name="${name}"><UID x:id="uniqueID" uid="{DEV-${n}}"/></Attributes>
		<Attributes x:id="ghostData" presetType="vstpreset"><Attributes x:id="classInfo" classID="${cls}" name="${name}" category="AudioSynth" subCategory="Instrument"/></Attributes>
		<Attributes x:id="Presets" pname="default" dirty="0"/>
		<String x:id="presetPath" text="${path}"/>
	</Attributes>`;
const trackXml = (n, label, name) => `
			<MusicTrackChannel name="Channel0${n}" label="${label}">
				<Connection x:id="destination" objectID="{DEV-${n}}/MusicInput00" friendlyName="${n} - ${name}/Input"/>
			</MusicTrackChannel>`;
const DRUMS_STATE = 'Presets/Synths/1 - EZdrummer 3.vstpreset';
const KEYS_STATE = 'Presets/Synths/2 - EZkeys 2.vstpreset';
const KONTAKT_STATE = 'Presets/Synths/3 - Kontakt.vstpreset';

function song({ drums = wrapped(DSL), kontakt = Buffer.from([1, 2, 3, 4, 0, 9, 9]) } = {}) {
  return Buffer.from(zipSync({
    'metainfo.xml': strToU8('<MetaInformation/>'),
    'Devices/audiosynthfolder.xml': strToU8(`<AudioSynthFolder>${synth(1, 'EZdrummer 3', '{EZD3}', DRUMS_STATE)}${synth(2, 'EZkeys 2', '{EZK2}', KEYS_STATE)}${synth(3, 'Kontakt', '{KONTAKT}', KONTAKT_STATE)}
</AudioSynthFolder>`),
    'Devices/musictrackdevice.xml': strToU8(`<MusicTrackDevice>${trackXml(1, 'Drums', 'EZdrummer 3')}${trackXml(2, 'Keys', 'EZkeys 2')}${trackXml(3, 'Strings', 'Kontakt')}
</MusicTrackDevice>`),
    [DRUMS_STATE]: new Uint8Array(vstpreset(drums)),
    [KEYS_STATE]: new Uint8Array(vstpreset(raw(KEYS_DSL), 'C'.repeat(32))),
    [KONTAKT_STATE]: new Uint8Array(vstpreset(kontakt, KONTAKT, Buffer.from('ctrl'))),
    'Devices/untouched.txt': strToU8('untouched'),
  }));
}
const entry = (buf, name) => Buffer.from(unzipSync(new Uint8Array(buf))[name]);

// ---- container ----------------------------------------------------------------

test('VstPreset parses the container and rebuilds it byte for byte', () => {
  const data = vstpreset(wrapped(DSL));
  const v = new VstPreset(data);
  assert.equal(v.classId, EZD);
  assert.deepEqual(v.chunks.map((c) => c.id), ['Comp', 'Cont', 'Info']);
  assert.ok(v.rebuild({}).equals(data));
});

test('VstPreset rebuild with a longer Comp moves the later chunks and the list', () => {
  const v = new VstPreset(vstpreset(raw(DSL)));
  const comp = raw(DSL.replace('mastervol 1', 'mastervol 0.5'));
  const again = new VstPreset(v.rebuild({ Comp: comp }));
  assert.ok(again.chunkBytes('Comp').equals(comp));
  assert.ok(again.chunkBytes('Info').equals(v.chunkBytes('Info')));
  assert.equal(again.chunk('Info').offset, 48 + comp.length);
  assert.throws(() => new VstPreset(Buffer.from('nope')), /not a VST3 preset/);
});

// ---- Toontrack driver ---------------------------------------------------------

test('the Toontrack driver takes wrapped and bare state, and nothing else', () => {
  assert.equal(driverFor(wrapped(DSL))?.name, 'toontrack');
  assert.equal(driverFor(raw(KEYS_DSL))?.name, 'toontrack');
  assert.equal(driverFor(Buffer.from([0, 1, 2, 98, 105, 110])), null);
});

test('parseDsl gives block paths', () => {
  assert.deepEqual(parseDsl(DSL).map((p) => [p.path, p.key, p.value]), [
    ['', 'PlugVersion', '3.0.6'],
    ['SAMPLER/HQ', 'soundlib', '"EZX3_EZdrummer3_MainRoom"'],
    ['SAMPLER/HQ', 'mastervol', '1'],
    ['SAMPLER/HQ', 'mastervol2', '1'],
  ]);
});

test('toontrack.set changes one line and moves both VstW lengths by the same bytes', () => {
  const comp = wrapped(DSL);
  const { comp: next, change } = toontrack.set(comp, { path: 'SAMPLER/HQ', key: 'mastervol', value: '0.75' });
  assert.deepEqual(change, { path: 'SAMPLER/HQ', key: 'mastervol', before: '1', after: '0.75' });
  assert.equal(next.length, comp.length + 3);
  assert.equal(next.readInt32BE(20), next.length - 24);
  assert.equal(next.readInt32BE(172), next.length - 176);
  assert.ok(next.subarray(next.length - TRAILER.length).equals(TRAILER), 'the host trailer is kept');
  assert.ok(next.subarray(0, 20).equals(comp.subarray(0, 20)));
  assert.equal(toontrack.params(next).find((p) => p.key === 'mastervol').value, '0.75');
  assert.equal(toontrack.params(next).find((p) => p.key === 'mastervol2').value, '1');
});

test('toontrack.set refuses a wrapper whose lengths do not match, an unknown key and a line break', () => {
  const bad = wrapped(DSL);
  bad.writeInt32BE(5, 20);
  assert.throws(() => toontrack.set(bad, { path: 'SAMPLER/HQ', key: 'mastervol', value: '0' }), /length fields/);
  assert.throws(() => toontrack.set(wrapped(DSL), { path: 'SAMPLER/HQ', key: 'nope', value: '0' }), /no parameter SAMPLER\/HQ\/nope/);
  assert.throws(() => toontrack.set(wrapped(DSL), { path: 'SAMPLER/HQ', key: 'mastervol', value: '1\nx 2' }), /line break/);
});

// ---- in a song ----------------------------------------------------------------

test('readPluginState lists an EZdrummer 3 track\'s parameters, and says why Kontakt is not editable', () => {
  const r = readPluginState(song(), { track: 'Drums' });
  assert.equal(r.plugin, 'EZdrummer 3');
  assert.equal(r.editable, true);
  assert.equal(r.driver, 'toontrack');
  assert.equal(r.total, 4);
  assert.deepEqual(readPluginState(song(), { track: 'Drums', filter: 'vol' }).params.map((p) => p.key), ['mastervol', 'mastervol2']);
  const keys = readPluginState(song(), { track: 'Keys' });
  assert.deepEqual(keys.params.filter((p) => p.key === 'volume').map((p) => [p.path, p.value, p.occurrence]), [['SAMPLER/channel', '0.8', undefined], ['SAMPLER/channel', '0.5', 2]]);
  const k = readPluginState(song(), { track: 'Strings' });
  assert.equal(k.editable, false);
  assert.match(k.why, /song_plugin_transplant/);
});

test('pluginStateEdit sets EZdrummer 3 and EZkeys 2 parameters; only that state file changes', () => {
  const before = song();
  const r = pluginStateEdit(before, { track: 'Drums', set: [{ path: 'SAMPLER/HQ', key: 'mastervol', value: '0.5' }, { path: 'SAMPLER/HQ', key: 'soundlib', value: '"EZX3_EZdrummer3_Studio"' }] });
  assert.equal(r.changes.length, 2);
  const drums = readPluginState(r.buffer, { track: 'Drums' }).params;
  assert.equal(drums.find((p) => p.key === 'mastervol').value, '0.5');
  assert.equal(drums.find((p) => p.key === 'soundlib').value, '"EZX3_EZdrummer3_Studio"');
  for (const name of [KEYS_STATE, KONTAKT_STATE, 'Devices/audiosynthfolder.xml', 'Devices/untouched.txt']) assert.ok(entry(r.buffer, name).equals(entry(before, name)), name);
  const v = new VstPreset(entry(r.buffer, DRUMS_STATE));
  assert.ok(v.chunkBytes('Info').equals(new VstPreset(entry(before, DRUMS_STATE)).chunkBytes('Info')));

  const k = pluginStateEdit(before, { track: 'Keys', set: [{ path: 'SAMPLER/channel', key: 'volume', value: '0.25', occurrence: 2 }] });
  assert.deepEqual(readPluginState(k.buffer, { track: 'Keys' }).params.filter((p) => p.key === 'volume').map((p) => p.value), ['0.8', '0.25']);

  assert.throws(() => pluginStateEdit(before, { track: 'Strings', set: [{ key: 'x', value: '1' }] }), /not text this server can edit/);
  assert.throws(() => pluginStateEdit(before, { track: 'Drums', set: [] }), /give parameters to set/);
  assert.throws(() => pluginStateEdit(before, { track: 'Nobody', set: [{ key: 'x', value: '1' }] }), /No instrument track "Nobody"/);
});

test('pluginTransplant carries a whole Kontakt state from one song to another', () => {
  const dir = mkdtempSync(join(tmpdir(), 's1state-'));
  const donorPath = join(dir, 'Donor.song');
  const state = Buffer.from([7, 7, 7, 0, 1, 2, 3, 4, 5]);
  writeFileSync(donorPath, song({ kontakt: state }));
  const target = song();
  const r = pluginTransplant(target, { track: 'Strings', from: { song: donorPath, track: 'Strings' } });
  assert.equal(r.plugin, 'Kontakt');
  assert.ok(entry(r.buffer, KONTAKT_STATE).equals(entry(readFileSync(donorPath), KONTAKT_STATE)));
  assert.ok(new VstPreset(entry(r.buffer, KONTAKT_STATE)).chunkBytes('Comp').equals(state));
  assert.ok(entry(r.buffer, DRUMS_STATE).equals(entry(target, DRUMS_STATE)));
  // a different plug-in is refused unless forced
  assert.throws(() => pluginTransplant(target, { track: 'Strings', from: { song: donorPath, track: 'Drums' } }), /not the same plug-in/);
  const forced = pluginTransplant(target, { track: 'Strings', from: { song: donorPath, track: 'Drums' }, force: true });
  assert.ok(forced.forced.length);
  // the same state again changes nothing
  assert.match(pluginTransplant(r.buffer, { track: 'Strings', from: { song: donorPath, track: 'Strings' } }).unchanged, /already the same/);
});

test('pluginTransplant from a .vstpreset file', () => {
  const dir = mkdtempSync(join(tmpdir(), 's1state-'));
  const file = join(dir, 'Pads.vstpreset');
  writeFileSync(file, vstpreset(Buffer.from([9, 8, 7]), KONTAKT));
  const r = pluginTransplant(song(), { track: 'Strings', from: { file } });
  assert.ok(entry(r.buffer, KONTAKT_STATE).equals(readFileSync(file)));
  writeFileSync(file, vstpreset(Buffer.from([9, 8, 7]), 'D'.repeat(32)));
  assert.throws(() => pluginTransplant(song(), { track: 'Strings', from: { file } }), /VST3 class/);
});

test('the file versions keep a before-plugin backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 's1state-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const r = filePluginStateEdit(path, { track: 'Drums', set: [{ path: 'SAMPLER/HQ', key: 'mastervol2', value: '0.9' }] });
  assert.match(r.backup, /before-plugin\.song\.bak$/);
  assert.ok(existsSync(r.backup));
  assert.equal(readPluginState(readFileSync(path), { track: 'Drums' }).params.find((p) => p.key === 'mastervol2').value, '0.9');
  assert.equal(readPluginState(readFileSync(r.backup), { track: 'Drums' }).params.find((p) => p.key === 'mastervol2').value, '1');
  const donor = join(dir, 'Donor.song');
  writeFileSync(donor, song({ kontakt: Buffer.from([5, 5]) }));
  const t = filePluginTransplant(path, { track: 'Strings', from: { song: donor, track: 'Strings' } });
  assert.ok(existsSync(t.backup));
  assert.ok(new VstPreset(entry(readFileSync(path), KONTAKT_STATE)).chunkBytes('Comp').equals(Buffer.from([5, 5])));
});

test('live_reload_song plugin_state: the open song is saved, closed, edited and reopened', async () => {
  const { liveEditSong } = await import('../src/reload.js');
  const { fakeStudioOne } = await import('./helpers/studioone.js');
  const path = join(mkdtempSync(join(tmpdir(), 's1state-')), 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path);
  const r = await liveEditSong(s1.call, (buf) => pluginStateEdit(buf, { track: 'Drums', set: [{ path: 'SAMPLER/HQ', key: 'mastervol', value: '0.3' }] }), s1.opts);
  assert.equal(r.reopened, true);
  assert.match(r.backup, /before-edit\.song\.bak$/);
  assert.equal(readPluginState(readFileSync(path), { track: 'Drums' }).params.find((p) => p.key === 'mastervol').value, '0.3');
  assert.ok(s1.log.includes('reopen true'));
});
