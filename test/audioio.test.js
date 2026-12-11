// Song Setup audio I/O in a saved song's Devices/audioiomanager.xml (so-2cc8q).
// The layout is the one Studio One 5.5.2 wrote on 2026-12-05 for a song moved
// from a StudioLive 24.4.2 to the "StudioLive + PreSonus AudioBox iOne" aggregate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strToU8 } from 'fflate';
import { songIo, ioEdit, fileIoEdit, parseIo, IO } from '../src/audioio.js';
import { MIXER } from '../src/mixfile.js';
import { readArchive, writeArchive } from '../src/instruments.js';
import { liveEditSong } from '../src/reload.js';
import { fakeStudioOne } from './helpers/studioone.js';

const BOM = '﻿';
const AGG = '{29484E4F-0000-0043-4F52-45415544494F}';
const SL = '{B2AEEAA5-0000-0043-4F52-45415544494F}';
const IN = ['{IN1}', '{IN2}', '{IN3}', '{IN4}'];
const STEREO_IN = '{INLR}';
const MAIN = '{MAIN}';
const PHONES = '{PHONES}';

const inputChannel = (label, uid, type = 'Mono') =>
  `\t\t\t<AudioInputChannel gain="1" pan="0.5" name="Channel01" label="${label}" color="FFFFFFFF">\n` +
  `\t\t\t\t<SpeakerSetup x:id="speakerType" type="${type}"/>\n\t\t\t\t<UID x:id="uniqueID" uid="${uid}"/>\n` +
  `\t\t\t\t<Attributes x:id="InputFX" gain="0" invertPhaseL="0" invertPhaseR="0"/>\n\t\t\t</AudioInputChannel>\n`;
const outputChannel = (label, uid) =>
  `\t\t\t<AudioOutputChannel gain="1" pan="0.5" name="Channel01" label="${label}" mute="0"\n\t\t\t                    solo="0" soloSafe="0" color="FFFFFFFF">\n` +
  `\t\t\t\t<SpeakerSetup x:id="speakerType" type="Stereo"/>\n\t\t\t\t<UID x:id="uniqueID" uid="${uid}"/>\n\t\t\t</AudioOutputChannel>\n`;
const mixerXml = () => `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioMixer>
	<Attributes x:id="channels" name="Channels" flags="1">
		<ChannelGroup name="AudioOutput" flags="1">
${outputChannel('Main', MAIN)}${outputChannel('Phones', PHONES)}		</ChannelGroup>
		<ChannelGroup name="AudioInput" flags="1">
${IN.map((u, i) => inputChannel(`Channel ${i + 1}`, u)).join('')}${inputChannel('Main L/R', STEREO_IN, 'Stereo')}		</ChannelGroup>
	</Attributes>
</AudioMixer>
`;

const assign = (uid, dev, kind, ports) =>
  `\t\t\t\t<PortAssignment name="${uid}">\n` +
  ports.map((p, i) => `\t\t\t\t\t<Association key="${ports.length === 1 ? 'M' : 'LR'[i]}" value="${dev}/${kind}${String(p - 1).padStart(2, '0')}"/>\n`).join('') +
  `\t\t\t\t</PortAssignment>\n`;
// The aggregate: only inputs 1-2 mapped, main out on the iOne's outputs (27/28).
// The StudioLive the song was on before: every input mapped, main out on 25/26.
const ioXml = () => `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioIOManager previewChannel="${MAIN}">
	<List x:id="deviceList">
		<AudioIOAssignment deviceID="${AGG}" deviceName="StudioLive + PreSonus AudioBox iOne"
		                   machineID="Adam’s MacBook Pro M4" deviceType="CoreAudio" inputCount="42"
		                   outputCount="28">
			<Attributes x:id="inputs">
${assign(IN[0], AGG, 'AudioOutput', [1])}${assign(IN[1], AGG, 'AudioOutput', [2])}			</Attributes>
			<Attributes x:id="outputs">
${assign(MAIN, AGG, 'AudioInput', [27, 28])}			</Attributes>
		</AudioIOAssignment>
		<AudioIOAssignment deviceID="${SL}" deviceName="PreSonus STUDIOLIVE_2442_mk2 — ASFW"
		                   machineID="Adam’s MacBook Pro M4">
			<Attributes x:id="inputs">
${IN.map((u, i) => assign(u, SL, 'AudioOutput', [i + 1])).join('')}${assign(STEREO_IN, SL, 'AudioOutput', [25, 26])}			</Attributes>
			<Attributes x:id="outputs">
${assign(MAIN, SL, 'AudioInput', [25, 26])}			</Attributes>
		</AudioIOAssignment>
	</List>
</AudioIOManager>
`;
const song = (io = ioXml()) =>
  writeArchive([
    { name: 'metainfo.xml', data: strToU8(`${BOM}<MetaInformation/>`), method: 8 },
    { name: MIXER, data: strToU8(mixerXml()), method: 8 },
    { name: IO, data: strToU8(io), method: 8 },
  ]);
const ioOf = (buf) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(readArchive(buf).find((e) => e.name === IO).data);
const ports = (side, list) => Object.fromEntries(side.map((r) => [r.input ?? r.output, r.ports]));

test('songIo: each input and output with its device ports, and the port counts', () => {
  const io = songIo(song());
  assert.equal(io.device, 'StudioLive + PreSonus AudioBox iOne');
  assert.equal(io.current, true);
  assert.deepEqual([io.inputCount, io.outputCount], [42, 28]);
  assert.deepEqual(ports(io.inputs), { 'Channel 1': [1], 'Channel 2': [2], 'Channel 3': [], 'Channel 4': [], 'Main L/R': [] });
  assert.deepEqual(io.inputs[4].channels, 'stereo');
  assert.deepEqual(io.outputs, [
    { output: 'Main', main: true, channels: 'stereo', ports: [27, 28] },
    { output: 'Phones', channels: 'stereo', ports: [] },
  ]);
  assert.deepEqual(io.otherDevices, ['PreSonus STUDIOLIVE_2442_mk2 — ASFW']);
  assert.ok(io.warnings.some((w) => /3 of 5 song inputs have no device port/.test(w)));
});

test('songIo: another device by part of its name, or all of them', () => {
  const sl = songIo(song(), { device: '2442' });
  assert.equal(sl.current, false);
  assert.equal(sl.inputCount, null, 'only the current device carries counts');
  assert.deepEqual(ports(sl.inputs)['Main L/R'], [25, 26]);
  assert.equal(songIo(song(), { device: 'all' }).devices.length, 2);
  assert.throws(() => songIo(song(), { device: 'studiolive' }), /more than one device matches/);
  assert.throws(() => songIo(song(), { device: 'Scarlett' }), /no device "Scarlett".*devices: "StudioLive/);
});

test('songIo: ports past what the device reported are flagged once per side', () => {
  const io = songIo(song(ioXml().replace('inputCount="42"', 'inputCount="1"')));
  const w = io.warnings.filter((x) => /beyond/.test(x));
  assert.equal(w.length, 1);
  assert.match(w[0], /1 song inputs \("Channel 2"\) use ports beyond the 1 inputs .* recording device/);
});

test('ioEdit: Channel 1..N to device inputs 1..N and the main out pair', () => {
  const { buffer, changes, io, warnings } = ioEdit(song(), { inputs_in_order: true, main_out: [25, 26] });
  assert.equal(warnings, undefined);
  assert.deepEqual(ports(io.inputs), { 'Channel 1': [1], 'Channel 2': [2], 'Channel 3': [3], 'Channel 4': [4], 'Main L/R': [5, 6] });
  assert.deepEqual(io.outputs[0].ports, [25, 26]);
  assert.deepEqual(changes.at(-1), { output: 'Main', from: [27, 28], to: [25, 26] });
  // What live_io reads back from the written song is the same.
  assert.deepEqual(songIo(buffer).inputs, io.inputs);
  const xml = ioOf(buffer);
  assert.ok(xml.startsWith(BOM), 'BOM kept');
  assert.match(xml, new RegExp(`<PortAssignment name="${STEREO_IN}">\\n\\t\\t\\t\\t\\t<Association key="L" value="\\${AGG}/AudioOutput04"/>\\n\\t\\t\\t\\t\\t<Association key="R" value="\\${AGG}/AudioOutput05"/>`));
  assert.match(xml, new RegExp(`<Association key="L" value="\\${AGG}/AudioInput24"/>`));
  // The other device is untouched.
  assert.equal(xml.slice(xml.indexOf(SL)), ioXml().slice(ioXml().indexOf(SL)));
});

test('ioEdit: inputs_in_order with a first port and a count', () => {
  const { io } = ioEdit(song(), { inputs_in_order: { first_port: 9, count: 2 } });
  assert.deepEqual(ports(io.inputs), { 'Channel 1': [9], 'Channel 2': [10], 'Channel 3': [], 'Channel 4': [], 'Main L/R': [] });
});

test('ioEdit: copy every mapping from the previous device', () => {
  const { io, changes } = ioEdit(song(), { copy_from: '2442' });
  assert.deepEqual(ports(io.inputs), { 'Channel 1': [1], 'Channel 2': [2], 'Channel 3': [3], 'Channel 4': [4], 'Main L/R': [25, 26] });
  assert.deepEqual(io.outputs[0].ports, [25, 26]);
  assert.ok(changes.every((c) => c.by === 'copy from PreSonus STUDIOLIVE_2442_mk2 — ASFW'));
  assert.throws(() => ioEdit(song(), { copy_from: 'iOne' }), /copy_from is the device being edited/);
});

test('ioEdit: single inputs and outputs by label, unmapping, and refusals', () => {
  const { io } = ioEdit(song(), { inputs: [{ input: 'channel 3', ports: [7] }, { input: 'Channel 1', ports: [] }], outputs: [{ output: 'Phones', ports: [3, 4] }] });
  assert.deepEqual(ports(io.inputs)['Channel 3'], [7]);
  assert.deepEqual(ports(io.inputs)['Channel 1'], []);
  assert.deepEqual(ports(io.outputs).Phones, [3, 4]);
  assert.deepEqual(ports(ioEdit(song(), { inputs: [{ input: '4', ports: [8] }] }).io.inputs)['Channel 4'], [8], 'a number is the Nth input');
  assert.throws(() => ioEdit(song(), { inputs: [{ input: 'Main L/R', ports: [1] }] }), /is stereo: give 2 ports, not 1/);
  assert.throws(() => ioEdit(song(), { inputs: [{ input: 'Guitar', ports: [1] }] }), /no song input "Guitar"/);
  assert.throws(() => ioEdit(song(), {}), /nothing to change/);
  const { warnings } = ioEdit(song(), { main_out: [41, 42] });
  assert.match(warnings[0], /beyond the 28 outputs .* playback device/);
});

test('ioEdit: a device with no outputs section gets one', () => {
  const bare = ioXml().replace(/(<AudioIOAssignment deviceID="\{B2AEEAA5[\s\S]*?)\t\t\t<Attributes x:id="outputs">[\s\S]*?<\/Attributes>\n/, '$1');
  assert.equal(parseIo(bare).devices[1].sections.outputs, null);
  const { buffer, io } = ioEdit(song(bare), { device: '2442', main_out: [1, 2] });
  assert.deepEqual(io.outputs[0].ports, [1, 2]);
  assert.match(ioOf(buffer), /\t\t\t<Attributes x:id="outputs">\n\t\t\t\t<PortAssignment name="\{MAIN\}">[\s\S]*?\t\t\t<\/Attributes>\n\t\t<\/AudioIOAssignment>\n\t<\/List>/);
});

test('fileIoEdit: a closed song, keeping a backup', () => {
  const path = join(mkdtempSync(join(tmpdir(), 's1io-')), 'Tune.song');
  writeFileSync(path, song());
  const r = fileIoEdit(path, { main_out: [25, 26] });
  assert.ok(existsSync(r.backup) && /before-io\.song\.bak$/.test(r.backup));
  assert.deepEqual(songIo(readFileSync(path)).outputs[0].ports, [25, 26]);
  assert.deepEqual(songIo(readFileSync(r.backup)).outputs[0].ports, [27, 28]);
});

test('liveEditSong with ioEdit: the open song is saved, closed, edited and reopened', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 's1io-')), 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path);
  const r = await liveEditSong(s1.call, (buf) => ioEdit(buf, { inputs_in_order: true }), { ...s1.opts, backupAs: 'io' });
  assert.equal(r.reopened, true);
  assert.match(r.backup, /before-io\.song\.bak$/);
  assert.deepEqual(ports(r.io.inputs)['Channel 4'], [4]);
  assert.deepEqual(ports(songIo(readFileSync(path)).inputs)['Channel 4'], [4]);
  assert.deepEqual(s1.log.slice(0, 4), ['song', 'command Transport/Stop', 'command File/Save?', 'save']);
});
