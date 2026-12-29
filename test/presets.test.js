// Loading and storing plug-in presets through the .song file (live_plugin_preset).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { fakeStudioOne } from './helpers/studioone.js';
import { loadPreset, savePreset, insertAt, readPresetFile, livePluginPreset, checkRequest } from '../src/presets.js';
import { listPresets } from '../src/instruments.js';
import { songMixer } from '../src/mixfile.js';

const BOM = '﻿';
const PROEQ = '{PROEQ-0000}';
const COMP = '{COMP-0000}';
const MAITAI = '{B625F134-4485-4A50-A3C8-C9CF0C5495E1}';
const dec = (u8) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(u8);

// An insert as Studio One 5.5.2 writes it under a channel's Inserts.
const insert = (n, cls, name, sub, path, pname = 'default') => `
					<Attributes name="FX0${n}">
						<UID x:id="deviceClassID" uid="${cls}"/>
						<Attributes x:id="deviceData" name="${name}"/>
						<Attributes x:id="ghostData" presetType="fxpreset">
							<Attributes x:id="classInfo" classID="${cls}" name="${name}" category="AudioEffect" subCategory="${sub}"/>
						</Attributes>
						<Attributes x:id="Presets" pname="${pname}" dirty="1"/>
						<String x:id="presetPath" text="${path}"/>
					</Attributes>`;

const mixer = `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioMixer>
	<Attributes x:id="channels">
		<ChannelGroup name="AudioTrack">
			<AudioTrackChannel label="Vox" gain="1">
				<UID x:id="uniqueID" uid="{CH-VOX}"/>
				<Connection x:id="destination" objectID="{CH-MAIN}/Input" friendlyName="Main"/>
				<Attributes x:id="Inserts">${insert(1, PROEQ, 'Pro EQ', '(Native)/EQ', 'Presets/Channels/Vox/1 - Pro EQ.fxpreset')}${insert(2, COMP, 'Compressor', '(Native)/Dynamics', 'Presets/Channels/Vox/2 - Compressor.fxpreset', 'Gentle')}
					<Attributes x:id="Presets" pname="default" dirty="0"/>
				</Attributes>
			</AudioTrackChannel>
			<AudioTrackChannel label="Gtr" gain="1">
				<UID x:id="uniqueID" uid="{CH-GTR}"/>
				<Attributes x:id="Inserts">
					<Attributes x:id="Presets" pname="default" dirty="0"/>
				</Attributes>
			</AudioTrackChannel>
		</ChannelGroup>
		<ChannelGroup name="AudioOutput">
			<AudioOutputChannel label="Main"><UID x:id="uniqueID" uid="{CH-MAIN}"/></AudioOutputChannel>
		</ChannelGroup>
	</Attributes>
</AudioMixer>`;

const synths = `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioSynthFolder>
	<Attributes name="Inst01">
		<UID x:id="deviceClassID" uid="${MAITAI}"/>
		<Attributes x:id="deviceData" name="Mai Tai">
			<UID x:id="uniqueID" uid="{DEV-1}"/>
		</Attributes>
		<Attributes x:id="ghostData" presetType="fxpreset">
			<Attributes x:id="classInfo" classID="${MAITAI}" name="Mai Tai" category="AudioSynth" subCategory="(Native)/Synth"/>
			<Attributes x:id="IO">
				<List x:id="audioOutputs">
					<PortDescription flags="3" subType="3" label="Out 1"/>
				</List>
				<List x:id="musicInputs">
					<PortDescription flags="3" label="Synth Input"/>
				</List>
			</Attributes>
		</Attributes>
		<Attributes x:id="Presets" pname="default" dirty="0"/>
		<String x:id="presetPath" text="Presets/Synths/1 - Mai Tai.fxpreset"/>
	</Attributes>
</AudioSynthFolder>`;

const tracks = `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<MusicTrackDevice>
			<MusicTrackChannel name="Channel01" label="Keys">
				<UID x:id="uniqueID" uid="{TRACK-1}"/>
				<Connection x:id="destination" objectID="{DEV-1}/MusicInput00" friendlyName="1 - Mai Tai/Synth Input"/>
			</MusicTrackChannel>
</MusicTrackDevice>`;

const eqState = (gain) => `${BOM}<?xml version="1.0" encoding="UTF-8"?>\r\n<AudioEffectPreset cid="${PROEQ}"><Attributes x:id="ParameterData" lffreq="40" lfgain="${gain}"/></AudioEffectPreset>`;
const synthState = (cid, tag) => `${BOM}<AudioEffectPreset cid="${cid}" version="2"><Attributes x:id="programData" tag="${tag}"/></AudioEffectPreset>`;

function song() {
  return Buffer.from(zipSync({
    'metainfo.xml': strToU8(`${BOM}<MetaInformation/>`),
    'Devices/audiomixer.xml': strToU8(mixer),
    'Devices/audiosynthfolder.xml': strToU8(synths),
    'Devices/musictrackdevice.xml': strToU8(tracks),
    'Presets/Channels/Vox/1 - Pro EQ.fxpreset': strToU8(eqState('-3.5')),
    'Presets/Channels/Vox/2 - Compressor.fxpreset': strToU8(`${BOM}<AudioEffectPreset cid="${COMP}"/>`),
    'Presets/Synths/1 - Mai Tai.fxpreset': strToU8(synthState(MAITAI, 'init')),
  }));
}

const meta = (cid, name, title, dataFile = 'data.fxpreset') => `${BOM}<?xml version="1.0" encoding="UTF-8"?>\r\n<MetaInformation>\r\n\t<Attribute id="Class:ID" value="${cid}"/>\r\n\t<Attribute id="Class:Name" value="${name}"/>\r\n\t<Attribute id="Class:Category" value="AudioEffect"/>\r\n\t<Attribute id="Document:Creator" value="PreSonus"/>\r\n\t<Attribute id="Document:Title" value="${title}"/>\r\n\t<Attribute id="Preset:DataFile" value="${dataFile}"/>\r\n</MetaInformation>\r\n`;

function writePreset(path, cid, name, title, data, dataFile = 'data.fxpreset') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, zipSync({ 'metainfo.xml': strToU8(meta(cid, name, title, dataFile)), [dataFile]: strToU8(data) }));
}

// A factory library: Pro EQ and Compressor presets under PreSonus, a Mai Tai patch.
function library() {
  const root = mkdtempSync(join(tmpdir(), 's1fx-'));
  writePreset(join(root, 'PreSonus', 'Pro EQ', 'Vocals', 'Bright Vox.preset'), PROEQ, 'Pro EQ', 'Bright Vox', eqState('6'));
  writePreset(join(root, 'PreSonus', 'Pro EQ', 'Odd.preset'), PROEQ, 'Pro EQ', 'Odd', '{"parameters":{}}', 'data.dsppreset');
  writePreset(join(root, 'PreSonus', 'Compressor', 'Squash.preset'), COMP, 'Compressor', 'Squash', `<AudioEffectPreset cid="${COMP}"/>`);
  writePreset(join(root, 'PreSonus', 'Mai Tai', 'Keys', 'Soft Keys.preset'), MAITAI, 'Mai Tai', 'Soft Keys', synthState(MAITAI, 'Soft Keys'));
  return root;
}

const entry = (buf, name) => dec(unzipSync(new Uint8Array(buf))[name]);

test('insertAt: slots count from 0 among the rack\'s plug-ins, as live_inserts does', () => {
  const s = insertAt(mixer, 'Vox', 1);
  assert.deepEqual([s.className, s.classId, s.preset, s.presetPath], ['Compressor', COMP, 'Gentle', 'Presets/Channels/Vox/2 - Compressor.fxpreset']);
  assert.equal(insertAt(mixer, 'vox', 0).className, 'Pro EQ'); // label case is forgiven
  assert.throws(() => insertAt(mixer, 'Vox', 2), /No insert in slot 2 on "Vox" \(slots 0\.\.1\)/);
  assert.throws(() => insertAt(mixer, 'Gtr', 0), /it has no inserts/);
  assert.throws(() => insertAt(mixer, 'Bass', 0), /No mixer channel "Bass". Channels: Vox, Gtr, Main/);
});

test('loadPreset: an insert gets the preset\'s state and name; nothing else in the song moves', () => {
  const roots = [library()];
  const { buffer, loaded } = loadPreset(song(), { channel: 'Vox', slot: 0, preset: 'Vocals/Bright Vox' }, { roots });
  assert.deepEqual([loaded.plugin, loaded.before, loaded.after], ['Pro EQ', 'default', 'Bright Vox']);
  assert.match(entry(buffer, 'Presets/Channels/Vox/1 - Pro EQ.fxpreset'), /lfgain="6"/);
  const xml = entry(buffer, 'Devices/audiomixer.xml');
  assert.equal(insertAt(xml, 'Vox', 0).preset, 'Bright Vox');
  assert.match(xml, /<Attributes x:id="Presets" pname="Bright Vox" dirty="0"\/>/);
  assert.equal(insertAt(xml, 'Vox', 1).preset, 'Gentle'); // the next insert keeps its own
  assert.equal(xml.length, mixer.length + 'Bright Vox'.length - 'default'.length);
  assert.deepEqual(songMixer(buffer), songMixer(song())); // routing untouched
  assert.equal(entry(buffer, 'Presets/Channels/Vox/2 - Compressor.fxpreset'), `${BOM}<AudioEffectPreset cid="${COMP}"/>`);
});

test('loadPreset refuses a preset for another plug-in, or one in a format the slot does not keep', () => {
  const roots = [library()];
  assert.throws(() => loadPreset(song(), { channel: 'Vox', slot: 0, preset: 'Compressor/Squash' }, { roots }), /Squash\.preset is a Compressor preset; slot 0 on "Vox" holds Pro EQ/);
  assert.throws(() => loadPreset(song(), { channel: 'Vox', slot: 0, preset: 'Pro EQ/Odd' }, { roots }), /keeps its state as \.dsppreset, but the song keeps this Pro EQ's as \.fxpreset/);
  assert.throws(() => loadPreset(song(), { channel: 'Vox', slot: 0, preset: 'Nope' }, { roots }), /No preset "Nope"/);
});

test('loadPreset onto a track loads its instrument, as live_load_sounds does', () => {
  const roots = [library()];
  const { buffer, loaded } = loadPreset(song(), { track: 'Keys', preset: 'Soft Keys' }, { roots });
  assert.equal(loaded.after.sound, 'Soft Keys');
  assert.match(entry(buffer, 'Presets/Synths/1 - Mai Tai.fxpreset'), /tag="Soft Keys"/);
});

test('savePreset: an insert\'s saved state becomes a .preset in the plug-in\'s vendor folder', () => {
  const factory = library();
  const user = mkdtempSync(join(tmpdir(), 's1user-'));
  const r = savePreset(song(), { channel: 'Vox', slot: 0, name: 'My Vox', folder: 'Vocals' }, { root: user, roots: [factory] });
  assert.equal(r.saved, join(user, 'PreSonus', 'Pro EQ', 'Vocals', 'My Vox.preset'));
  assert.deepEqual([r.plugin, r.channel, r.slot, r.preset], ['Pro EQ', 'Vox', 0, 'Vocals/My Vox']);
  const p = readPresetFile(r.saved);
  assert.equal(dec(p.data), eqState('-3.5'));
  assert.deepEqual([p.meta['Class:ID'], p.meta['Class:Name'], p.meta['Document:Title'], p.meta['Preset:DataFile'], p.meta['Document:Creator']],
    [PROEQ, 'Pro EQ', 'My Vox', 'data.fxpreset', 'PreSonus']); // the factory preset's metainfo was the template
  // instrument_presets (and loadPreset) find it by name.
  assert.deepEqual(listPresets({ instrument: 'Pro EQ', roots: [user] }).presets.map((x) => `${x.folder}/${x.name}`), ['Vocals/My Vox']);
  const back = loadPreset(song(), { channel: 'Vox', slot: 0, preset: 'Vocals/My Vox' }, { roots: [user] });
  assert.equal(back.loaded.after, 'My Vox');
  assert.throws(() => savePreset(song(), { channel: 'Vox', slot: 0, name: 'My Vox', folder: 'Vocals' }, { root: user, roots: [factory] }), /already exists; pass overwrite: true/);
  assert.ok(savePreset(song(), { channel: 'Vox', slot: 0, name: 'My Vox', folder: 'Vocals', overwrite: true }, { root: user, roots: [factory] }).saved);
});

test('savePreset with no preset of that plug-in on disk writes its own metainfo', () => {
  const user = mkdtempSync(join(tmpdir(), 's1user-'));
  const r = savePreset(song(), { track: 'Keys', name: 'Pad: warm/1' }, { root: user, roots: [] });
  assert.equal(r.saved, join(user, 'PreSonus', 'Mai Tai', 'Pad_ warm_1.preset')); // native class: PreSonus; unsafe characters replaced
  assert.equal(r.track, 'Keys');
  const p = readPresetFile(r.saved);
  assert.deepEqual([p.meta['Class:ID'], p.meta['Class:Name'], p.meta['Class:Category'], p.meta['Class:SubCategory'], p.meta['Document:Title']],
    [MAITAI, 'Mai Tai', 'AudioSynth', '(Native)/Synth', 'Pad: warm/1']);
  assert.match(dec(p.data), /tag="init"/);
});

test('checkRequest: one target, and what each action needs', () => {
  assert.throws(() => checkRequest({ action: 'load', channel: 'Vox', slot: 0, track: 'Keys', preset: 'x' }), /not both/);
  assert.throws(() => checkRequest({ action: 'load', channel: 'Vox', preset: 'x' }), /give channel and slot/);
  assert.throws(() => checkRequest({ action: 'save', track: 'Keys', name: '  ' }), /save needs name/);
  assert.doesNotThrow(() => checkRequest({ action: 'save', channel: 'Vox', slot: 0, name: 'x' }));
});

test('live load: saves, closes, writes the preset, reopens; a bad request closes nothing', async () => {
  const roots = [library()];
  const dir = mkdtempSync(join(tmpdir(), 's1live-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path);
  const r = await livePluginPreset(s1.call, { action: 'load', channel: 'Vox', slot: 0, preset: 'Bright Vox' }, { roots, ...s1.opts });
  assert.deepEqual(s1.log, ['song', 'command Transport/Stop', 'command File/Save?', 'save', 'command File/Save?', 'closeSong', 'reopen true', 'song']);
  assert.equal(r.reopened, true);
  assert.match(r.backup, /Tune before-preset\.song\.bak$/);
  assert.equal(r.loaded.after, 'Bright Vox');
  assert.match(entry(readFileSync(path), 'Presets/Channels/Vox/1 - Pro EQ.fxpreset'), /lfgain="6"/);

  const s2 = fakeStudioOne(path);
  await assert.rejects(livePluginPreset(s2.call, { action: 'load', channel: 'Vox', slot: 0, preset: 'Squash' }, { roots, ...s2.opts }), /is a Compressor preset/);
  assert.ok(!s2.log.includes('closeSong'));
});

test('live save: saves the song only when it has changes, then stores the preset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's1live-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const user = mkdtempSync(join(tmpdir(), 's1user-'));
  const s1 = fakeStudioOne(path, { dirty: false });
  const r = await livePluginPreset(s1.call, { action: 'save', channel: 'Vox', slot: 1, name: 'Vox Comp' }, { root: user, roots: [] });
  assert.deepEqual(s1.log, ['song', 'command File/Save?']);
  assert.equal(r.songSaved, false);
  assert.ok(existsSync(join(user, 'PreSonus', 'Compressor', 'Vox Comp.preset')));
  const s2 = fakeStudioOne(path);
  const r2 = await livePluginPreset(s2.call, { action: 'save', channel: 'Vox', slot: 1, name: 'Vox Comp 2' }, { root: user, roots: [] });
  assert.deepEqual(s2.log, ['song', 'command File/Save?', 'save']);
  assert.equal(r2.songSaved, true);
});
