// Loading sounds into instrument tracks by editing the .song file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { fakeStudioOne } from './helpers/studioone.js';
import {
  songInstruments, loadSounds, fileLoadSounds, liveLoadSounds, listPresets, resolvePreset, readArchive, writeArchive, KNOWN_INSTRUMENTS,
} from '../src/instruments.js';

const BOM = '﻿';
const MAITAI = KNOWN_INSTRUMENTS['Mai Tai'].classId;
const PRESENCE = KNOWN_INSTRUMENTS.Presence.classId;
const IMPACT = KNOWN_INSTRUMENTS.Impact.classId;
const MOJITO = '{MOJITO-0000}';
const dec = (u8) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(u8);

// An instrument block as Studio One 5.5.2 writes it into audiosynthfolder.xml.
function inst(slot, n, { cls, className, deviceName, sub, outputs, input, uid, preset = '<Attributes x:id="Presets" pname="default" dirty="0"/>' }) {
  return `	<Attributes name="${slot}">
		<UID x:id="uniqueID" uid="{SLOT-${n}}"/>
		<UID x:id="deviceClassID" uid="${cls}"/>
		<Attributes x:id="deviceData" name="${deviceName}">
			<UID x:id="uniqueID" uid="${uid}"/>
		</Attributes>
		<Attributes x:id="ghostData" presetType="fxpreset">
			<Attributes x:id="classInfo" classID="${cls}" name="${className}" category="AudioSynth"
			            subCategory="${sub}"/>
			<Attributes x:id="IO">
				<List x:id="audioOutputs">
${outputs.map((o, i) => `					<PortDescription ${i ? '' : 'flags="3" '}subType="3" label="${o}"/>`).join('\n')}
				</List>
				<List x:id="musicInputs">
					<PortDescription flags="3" label="${input}"/>
				</List>
			</Attributes>
		</Attributes>
		<Attributes x:id="Automation" mode="0"/>
		${preset}
		<String x:id="presetPath" text="Presets/Synths/${n} - ${deviceName}.fxpreset"/>
		<List x:id="synthChannels">
			<UID uid="{SYNTHCH-${n}}"/>
		</List>
	</Attributes>`;
}

const track = (n, label, uid, friendly) => `			<MusicTrackChannel transpose="0" velocity="0" name="Channel0${n}" label="${label}" mute="0" solo="0" soloSafe="0"
			                   color="FF3C8DDE">
				<Connection x:id="instrumentOut" objectID="{SYNTHCH-${n}}/Input" friendlyName="${label}"/>
				<UID x:id="uniqueID" uid="{TRACK-${n}}"/>
				<Connection x:id="destination" objectID="${uid}/MusicInput00" friendlyName="${friendly}"/>
				<Attributes x:id="Inserts">
					<Attributes x:id="Presets" pname="default" dirty="0"/>
				</Attributes>
			</MusicTrackChannel>`;

const impactState = (pads) => `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioEffectPreset cid="${IMPACT}" version="2">
	<Attributes x:id="ComponentData" bypass="0" voiceLimit="32">
		<Attributes x:id="programData" name="New Program" preset="${pads ? 'Funky Kit' : ''}" generator="Studio One">
			<List x:id="layers">
${[36, 48, 70].map((k) => (pads && k !== 70
    ? `				<Layer name="" title="${k === 36 ? 'Kick' : 'Tamb'}" variation="2" enabled="1">
					<Attributes x:id="attributes" solo="0" triggerKey1="${k}" triggerKey2="-1" output="${k === 36 ? 0 : 3}"
					            playMode="0"/>
					<List x:id="zones">
						<Zone rootNote="0" lowKey="${k}" highKey="-1" output="${k === 36 ? 0 : 3}">
							<Attributes x:id="file" type="1" url="package://samplemagic.studioone.impactxt/Kits/K/${k}.wav"/>
						</Zone>
					</List>
				</Layer>`
    : `				<Layer name="" variation="2" enabled="1">
					<Attributes x:id="attributes" solo="0" color="0" triggerKey1="${k}" triggerKey2="-1" output="0" playMode="0"/>
				</Layer>`)).join('\n')}
			</List>
		</Attributes>
	</Attributes>
</AudioEffectPreset>`;
const synthState = (cid, tag) => `${BOM}<?xml version="1.0" encoding="UTF-8"?>\r\n<AudioEffectPreset cid="${cid}" version="2">\r\n\t<Attributes x:id="ComponentData" tag="${tag}"/>\r\n</AudioEffectPreset>\r\n`;

// Drums (Impact, empty kit), Bass (Mai Tai), Keys (Presence) — the shape of a
// fresh foundation with no Presence content.
function song({ drumsKit = false } = {}) {
  const sf = `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioSynthFolder>
${inst('Inst01', 1, { cls: IMPACT, className: 'Impact', deviceName: 'Impact', sub: '(Native)/Sampler/Drum', outputs: KNOWN_INSTRUMENTS.Impact.outputs, input: 'Sampler Input', uid: '{DEV-1}' })}
${inst('Inst02', 2, { cls: MAITAI, className: 'Mai Tai', deviceName: 'Mai Tai', sub: '(Native)/Synth', outputs: ['Out 1'], input: 'Synth Input', uid: '{DEV-2}' })}
${inst('Inst03', 3, { cls: PRESENCE, className: 'Presence', deviceName: 'Presence', sub: '(Native)/Sampler', outputs: ['Out 1'], input: 'Sampler Input', uid: '{DEV-3}' })}
</AudioSynthFolder>`;
  const mt = `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<MusicTrackDevice>
	<Attributes x:id="Channels">
		<ChannelGroup name="MusicTrack" flags="1">
${track(1, 'Drums', '{DEV-1}', '1 - Impact/Sampler Input')}
${track(2, 'Bass', '{DEV-2}', '2 - Mai Tai/Synth Input')}
${track(3, 'Keys', '{DEV-3}', '3 - Presence/Sampler Input')}
${track(4, 'Ext &amp; Co', '{EXTERNAL}', 'CTK-3200/Any')}
		</ChannelGroup>
	</Attributes>
</MusicTrackDevice>`;
  return writeArchive([
    { name: 'metainfo.xml', data: strToU8(`${BOM}<MetaInformation/>`), method: 8 },
    { name: 'ARA/ModelData/aramodel(1).dat', data: strToU8('stored-bytes'), method: 0 },
    { name: 'Devices/audiosynthfolder.xml', data: strToU8(sf), method: 8 },
    { name: 'Devices/musictrackdevice.xml', data: strToU8(mt), method: 8 },
    { name: 'Presets/Synths/1 - Impact.fxpreset', data: strToU8(impactState(drumsKit)), method: 8 },
    { name: 'Presets/Synths/2 - Mai Tai.fxpreset', data: strToU8(synthState(MAITAI, 'init')), method: 8 },
    { name: 'Presets/Synths/3 - Presence.fxpreset', data: strToU8(synthState(PRESENCE, 'empty')), method: 8 },
  ]);
}

const meta = (cid, name, sub, title) => `${BOM}<?xml version="1.0" encoding="UTF-8"?>\r\n<MetaInformation>\r\n\t<Attribute id="Class:ID" value="${cid}"/>\r\n\t<Attribute id="Class:Name" value="${name}"/>\r\n\t<Attribute id="Class:SubCategory" value="${sub}"/>\r\n\t<Attribute id="Document:Title" value="${title}"/>\r\n\t<Attribute id="Preset:DataFile" value="data.fxpreset"/>\r\n</MetaInformation>\r\n`;
function writePreset(root, rel, cid, name, sub) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  const title = rel.split('/').pop().replace('.preset', '');
  writeFileSync(p, zipSync({ 'metainfo.xml': strToU8(meta(cid, name, sub, title)), 'data.fxpreset': strToU8(synthState(cid, title)) }));
  return p;
}
function library() {
  const root = mkdtempSync(join(tmpdir(), 's1sounds-'));
  writePreset(root, 'PreSonus/Mai Tai/Poly/Mai Rhodorgan.preset', MAITAI, 'Mai Tai', '(Native)/Synth');
  writePreset(root, 'PreSonus/Mai Tai/Poly/Blade Brass.preset', MAITAI, 'Mai Tai', '(Native)/Synth');
  writePreset(root, 'PreSonus/Mai Tai/Bass/Fat Bass.preset', MAITAI, 'Mai Tai', '(Native)/Synth');
  writePreset(root, 'PreSonus/Mojito/Fat Bass.preset', MOJITO, 'Mojito', '(Native)/Synth');
  writePreset(root, 'PreSonus/Presence/Keys/Grand.preset', PRESENCE, 'Presence', '(Native)/Sampler');
  writeFileSync(join(root, 'PreSonus', 'filefilter.xml'), '<x/>');
  return root;
}
const entry = (buf, name) => readArchive(buf).find((e) => e.name === name);
const text = (buf, name) => dec(entry(buf, name).data);

test('songInstruments: each instrument track, its instrument and sound; tracks without one say where they go', () => {
  assert.deepEqual(songInstruments(song()), [
    { track: 'Drums', instrument: 'Impact', className: 'Impact', sound: 'default', samples: 0 },
    { track: 'Bass', instrument: 'Mai Tai', className: 'Mai Tai', sound: 'default' },
    { track: 'Keys', instrument: 'Presence', className: 'Presence', sound: 'default' },
    { track: 'Ext & Co', instrument: null, output: 'CTK-3200/Any' },
  ]);
  assert.equal(songInstruments(song({ drumsKit: true }))[0].sound, 'Funky Kit');
});

test('listPresets and resolvePreset: by name, folder/name, instrument; the track\'s instrument wins a tie', () => {
  const roots = [library()];
  assert.deepEqual(listPresets({ instrument: 'mai tai', roots }).presets.map((p) => `${p.folder}/${p.name}`), ['Bass/Fat Bass', 'Poly/Blade Brass', 'Poly/Mai Rhodorgan']);
  assert.deepEqual(listPresets({ filter: 'fat', roots }).presets.map((p) => p.instrument), ['Mai Tai', 'Mojito']);
  assert.match(resolvePreset('Mai Rhodorgan', { roots }), /Poly\/Mai Rhodorgan\.preset$/);
  assert.match(resolvePreset('poly/blade brass', { roots }), /Blade Brass\.preset$/);
  assert.match(resolvePreset('Fat Bass', { roots, className: 'Mojito' }), /Mojito\/Fat Bass\.preset$/);
  assert.match(resolvePreset('Mai Tai/Bass/Fat Bass', { roots }), /Mai Tai\/Bass\/Fat Bass\.preset$/);
  assert.throws(() => resolvePreset('Fat Bass', { roots, className: 'Presence' }), /matches 2 presets/);
  assert.throws(() => resolvePreset('Nope', { roots }), /No preset "Nope"/);
});

test('a preset for the same instrument replaces its state and names the preset; nothing else changes', () => {
  const roots = [library()];
  const before = song();
  const { buffer, loaded } = loadSounds(before, [{ track: 'Bass', preset: 'Blade Brass' }], { roots });
  assert.deepEqual(loaded[0].after, { instrument: 'Mai Tai', className: 'Mai Tai', sound: 'Blade Brass' });
  assert.equal(loaded[0].changedInstrument, false);
  assert.match(text(buffer, 'Presets/Synths/2 - Mai Tai.fxpreset'), /tag="Blade Brass"/);
  const sf = text(buffer, 'Devices/audiosynthfolder.xml');
  assert.match(sf, /<Attributes x:id="Presets" pname="Blade Brass" dirty="0">\n\t\t\t<Attributes x:id="url" type="1" url="file:\/\/\/.*Poly\/Blade Brass\.preset"\/>\n\t\t<\/Attributes>/);
  // Order, stored entries, BOMs and every other file are as they were.
  const a = readArchive(before), b = readArchive(buffer);
  assert.deepEqual(b.map((e) => [e.name, e.method]), a.map((e) => [e.name, e.method]));
  for (const e of a) if (!/audiosynthfolder|2 - Mai Tai/.test(e.name)) assert.deepEqual(Buffer.from(entry(buffer, e.name).data), Buffer.from(e.data), e.name);
  assert.ok(sf.startsWith(BOM));
});

test('Presence -> Mai Tai: class swapped in place, UIDs and routing kept, device name made unique', () => {
  const roots = [library()];
  const { buffer, loaded } = loadSounds(song(), [{ track: 'keys', preset: 'Mai Rhodorgan' }], { roots });
  assert.deepEqual(loaded[0].before, { instrument: 'Presence', className: 'Presence', sound: 'default' });
  assert.deepEqual(loaded[0].after, { instrument: 'Mai Tai 2', className: 'Mai Tai', sound: 'Mai Rhodorgan' });
  assert.equal(loaded[0].changedInstrument, true);
  const sf = text(buffer, 'Devices/audiosynthfolder.xml');
  const block = sf.match(/<Attributes name="Inst03">[\s\S]*?\n\t<\/Attributes>/)[0];
  assert.ok(!block.includes(PRESENCE) && !block.includes('Presence"') && !block.includes('Sampler'));
  assert.match(block, new RegExp(`deviceClassID" uid="${MAITAI}"`));
  assert.match(block, /deviceData" name="Mai Tai 2">\s*<UID x:id="uniqueID" uid="\{DEV-3\}"/);
  assert.match(block, /classID="[^"]+" name="Mai Tai" category="AudioSynth"\s+subCategory="\(Native\)\/Synth"/);
  assert.match(block, /label="Synth Input"/);
  assert.match(block, /uid="\{SLOT-3\}"[\s\S]*uid="\{SYNTHCH-3\}"/);
  assert.match(block, /presetPath" text="Presets\/Synths\/3 - Presence\.fxpreset"/); // the file keeps its name
  assert.match(text(buffer, 'Presets/Synths/3 - Presence.fxpreset'), new RegExp(`cid="${MAITAI}"[\\s\\S]*tag="Mai Rhodorgan"`));
  const mt = text(buffer, 'Devices/musictrackdevice.xml');
  assert.match(mt, /objectID="\{DEV-3\}\/MusicInput00" friendlyName="3 - Mai Tai 2\/Synth Input"/);
  assert.match(mt, /friendlyName="2 - Mai Tai\/Synth Input"/);
  assert.deepEqual(songInstruments(buffer)[2], { track: 'Keys', instrument: 'Mai Tai 2', className: 'Mai Tai', sound: 'Mai Rhodorgan' });
  // The other instruments are untouched.
  assert.equal(sf.replace(block, ''), text(song(), 'Devices/audiosynthfolder.xml').replace(text(song(), 'Devices/audiosynthfolder.xml').match(/<Attributes name="Inst03">[\s\S]*?\n\t<\/Attributes>/)[0], ''));
});

test('changing to an instrument with other outputs, or unknown ones, is refused before anything is written', () => {
  const roots = [library()];
  assert.throws(() => loadSounds(song(), [{ track: 'Drums', preset: 'Mai Rhodorgan' }], { roots }), /Impact \(outputs: Impact St 1.*Mai Tai has different outputs/);
  assert.throws(() => loadSounds(song(), [{ track: 'Keys', preset: 'Mojito/Fat Bass' }], { roots }), /changing it to Mojito needs that instrument's outputs/);
  assert.throws(() => loadSounds(song(), [{ track: 'Ext & Co', preset: 'Blade Brass' }], { roots }), /does not play a Studio One instrument/);
  assert.throws(() => loadSounds(song(), [{ track: 'Lead', preset: 'Blade Brass' }], { roots }), /No instrument track "Lead". Instrument tracks: Drums, Bass, Keys, Ext & Co/);
  assert.throws(() => loadSounds(song(), [{ track: 'Bass' }], { roots }), /give preset/);
});

test('an Impact kit from another song: pads onto output 1, a pad copied to another note', () => {
  const dir = mkdtempSync(join(tmpdir(), 's1kit-'));
  const kitSong = join(dir, 'Kit.song');
  writeFileSync(kitSong, song({ drumsKit: true }));
  const { buffer, loaded } = loadSounds(song(), [{ track: 'Drums', from_song: kitSong, copy_pads: [{ from: 48, to: 70, title: 'Shaker' }] }]);
  assert.deepEqual(loaded[0].after, { instrument: 'Impact', className: 'Impact', sound: 'Funky Kit' });
  assert.deepEqual(loaded[0].padsCopied, [{ from: 48, to: 70, title: 'Shaker' }]);
  const kit = text(buffer, 'Presets/Synths/1 - Impact.fxpreset');
  assert.ok(kit.startsWith(BOM));
  assert.ok(!/output="[1-9]/.test(kit));
  assert.match(kit, /<Layer name="" title="Shaker" variation="2" enabled="1">\s*<Attributes x:id="attributes"[^>]*triggerKey1="70"[\s\S]*?lowKey="70"[\s\S]*?K\/48\.wav/);
  assert.match(kit, /title="Tamb"[\s\S]*triggerKey1="48"/); // the source pad stays
  assert.equal(songInstruments(buffer)[0].samples, 3);
  assert.equal(text(buffer, 'Devices/audiosynthfolder.xml').match(/name="Inst01">[\s\S]*?\n\t<\/Attributes>/)[0].match(/pname="([^"]*)"/)[1], 'Funky Kit');

  const kept = loadSounds(song(), [{ track: 'Drums', from_song: kitSong, pad_outputs: 'keep' }]).buffer;
  assert.match(text(kept, 'Presets/Synths/1 - Impact.fxpreset'), /output="3"/);
  assert.throws(() => loadSounds(song(), [{ track: 'Drums', from_song: kitSong, copy_pads: [{ from: 70, to: 36 }] }]), /No pad with a sample on note 70/);
  assert.throws(() => loadSounds(song(), [{ track: 'Bass', preset: 'x', from_song: kitSong }]), /not both/);
});

test('fileLoadSounds writes the song and keeps every earlier version as a numbered backup', () => {
  const roots = [library()];
  const dir = mkdtempSync(join(tmpdir(), 's1file-'));
  const path = join(dir, 'Tune.song');
  const original = song();
  writeFileSync(path, original);
  const r = fileLoadSounds(path, [{ track: 'Keys', preset: 'Mai Rhodorgan' }], { roots });
  assert.equal(r.backup, join(dir, 'Tune before-sounds.song.bak'));
  assert.deepEqual(readFileSync(r.backup), original);
  assert.equal(songInstruments(readFileSync(path))[2].instrument, 'Mai Tai 2');
  const r2 = fileLoadSounds(path, [{ track: 'Keys', preset: 'Blade Brass' }], { roots });
  assert.equal(r2.backup, join(dir, 'Tune before-sounds 2.song.bak'));
  assert.equal(songInstruments(readFileSync(path))[2].sound, 'Blade Brass');
});

test('liveLoadSounds: stops, saves, closes, writes, reopens and waits for the song', async () => {
  const roots = [library()];
  const dir = mkdtempSync(join(tmpdir(), 's1live-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path);
  const r = await liveLoadSounds(s1.call, [{ track: 'Keys', preset: 'Mai Rhodorgan' }], { roots, ...s1.opts });
  assert.deepEqual(s1.log, ['song', 'command Transport/Stop', 'command File/Save?', 'save', 'closeSong', 'reopen true', 'song']);
  assert.equal(r.reopened, true);
  assert.equal(r.saved, true);
  assert.ok(existsSync(r.backup));
  assert.match(r.backup, /Tune before-sounds\.song\.bak$/);
  assert.equal(songInstruments(readFileSync(path))[2].instrument, 'Mai Tai 2');
});

test('a close the bridge does not mark is seen from the bridge going quiet', async () => {
  const roots = [library()];
  const dir = mkdtempSync(join(tmpdir(), 's1live-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path, { marksClosed: false });
  const r = await liveLoadSounds(s1.call, [{ track: 'Keys', preset: 'Mai Rhodorgan' }], { roots, ...s1.opts });
  assert.deepEqual(s1.log.slice(4), ['closeSong', 'song', 'song', 'song', 'reopen true', 'song']);
  assert.equal(r.reopened, true);
});

test('liveLoadSounds on an unmodified song skips the save File/Save would refuse (mp-clj)', async () => {
  const roots = [library()];
  const dir = mkdtempSync(join(tmpdir(), 's1live-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path, { dirty: false });
  const r = await liveLoadSounds(s1.call, [{ track: 'Keys', preset: 'Mai Rhodorgan' }], { roots, ...s1.opts });
  assert.ok(!s1.log.includes('save'));
  assert.equal(r.saved, false);
  assert.equal(r.reopened, true);
});

test('liveLoadSounds: a bad request, an old bridge, or a song that will not close leaves the file alone', async () => {
  const roots = [library()];
  const dir = mkdtempSync(join(tmpdir(), 's1live-'));
  const path = join(dir, 'Tune.song');
  const original = song();
  writeFileSync(path, original);
  const bad = fakeStudioOne(path);
  await assert.rejects(liveLoadSounds(bad.call, [{ track: 'Drums', preset: 'Mai Rhodorgan' }], { roots, ...bad.opts }), /different outputs/);
  assert.ok(!bad.log.includes('closeSong'));
  const old = fakeStudioOne(path, { bridge: 'old' });
  await assert.rejects(liveLoadSounds(old.call, [{ track: 'Keys', preset: 'Mai Rhodorgan' }], { roots, ...old.opts }), /install-device/);
  assert.ok(!old.log.some((l) => l.includes('File/Close')), 'never falls back to File/Close inline');
  const stuck = fakeStudioOne(path, { closes: false });
  await assert.rejects(liveLoadSounds(stuck.call, [{ track: 'Keys', preset: 'Mai Rhodorgan' }], { roots, ...stuck.opts, closeTimeoutMs: 5000 }), /did not close "Tune".*Nothing was written/);
  assert.deepEqual(readFileSync(path), original);
});

test('readArchive / writeArchive round trip keeps order and stored entries', () => {
  const buf = song();
  const again = writeArchive(readArchive(buf));
  assert.deepEqual(readArchive(again).map((e) => [e.name, e.method]), readArchive(buf).map((e) => [e.name, e.method]));
  assert.deepEqual(Object.keys(unzipSync(again)), Object.keys(unzipSync(buf)));
});
