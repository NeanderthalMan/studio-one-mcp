// Routing and sends written into a saved song's Devices/audiomixer.xml (mp-4st).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strToU8, unzipSync } from 'fflate';
import { saveChannelPreset, readChannelPreset, applyChannelPreset, channelPreset, listChannelPresets, fatChannel, bySection, ENTRY } from '../src/channelpresets.js';
import { channelInserts } from '../src/presets.js';
import { songMixer, mixEdit, fileMixEdit, parseMixer, MIXER, liveAddSendTo } from '../src/mixfile.js';
import { readArchive, writeArchive } from '../src/instruments.js';
import { liveEditSong, closesSong } from '../src/reload.js';
import { fakeStudioOne } from './helpers/studioone.js';

const BOM = '﻿';
const dec = (d) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(d);
const dest = (uid, label) => `<Connection x:id="destination" objectID="${uid}/Input" friendlyName="${label}"/>`;
const sendsBlock = (sends) =>
  `\t\t\t\t<Attributes x:id="Sends">\n` +
  sends.map(([n, level, uid, label]) => `\t\t\t\t\t<Attributes name="Send0${n}" bypass="0" prefader="0" level="${level}" pan="0.5">\n\t\t\t\t\t\t${dest(uid, label)}\n\t\t\t\t\t</Attributes>\n`).join('') +
  `\t\t\t\t\t<Attributes x:id="Presets" pname="default" dirty="0"/>\n\t\t\t\t</Attributes>\n`;
// A channel as Studio One 5.5.2 writes one; an audio track's inserts hold nested
// UIDs and Connections that must not be taken for the channel's own.
const channel = (tag, label, uid, out, sends = [], extra = '') =>
  `\t\t\t<${tag} gain="1" pan="0.5" name="Channel01" label="${label}" mute="0"\n\t\t\t                   solo="0" soloSafe="0" color="FF5FBF5F">\n` +
  `\t\t\t\t<SpeakerSetup x:id="speakerType" type="Stereo"/>\n\t\t\t\t<UID x:id="uniqueID" uid="${uid}"/>\n` +
  (out ? `\t\t\t\t${dest(...out)}\n` : '') +
  extra +
  (sends ? sendsBlock(sends) : '') +
  `\t\t\t</${tag}>\n`;
const INSERT = `\t\t\t\t<Attributes x:id="Inserts">\n\t\t\t\t\t<Attributes name="FX01"><UID x:id="uniqueID" uid="{PLUGIN}"/><Connection x:id="destination" objectID="{SIDE}/Input" friendlyName="Side"/></Attributes>\n\t\t\t\t</Attributes>\n`;

const MAIN = ['{MAIN}', 'Main'];
const MUSIC = ['{MUSIC}', 'Music Bus'];
const VERB = ['{VERB}', 'Verb'];
function mixerXml() {
  return `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioMixer>
	<Attributes x:id="channels" name="Channels" flags="1">
		<ChannelGroup name="AudioOutput" flags="1">
${channel('AudioOutputChannel', 'Main', '{MAIN}', null, null)}		</ChannelGroup>
		<ChannelGroup name="AudioInput" flags="1">
${channel('AudioInputChannel', 'Input 1', '{IN1}', null, null)}		</ChannelGroup>
		<ChannelGroup name="AudioSynth" flags="1">
${channel('AudioSynthChannel', 'Bass', '{BASS}', MAIN)}${channel('AudioSynthChannel', 'Horns &amp; Co', '{HORNS}', MUSIC)}		</ChannelGroup>
		<ChannelGroup name="AudioTrack" flags="1">
${channel('AudioTrackChannel', 'Guitar', '{GTR}', MUSIC, [[1, '0.4', ...VERB]], INSERT)}${channel('AudioTrackChannel', 'Twin', '{T1}', MAIN)}${channel('AudioTrackChannel', 'Twin', '{T2}', MAIN)}		</ChannelGroup>
		<ChannelGroup name="AudioGroup" flags="1">
${channel('AudioGroupChannel', 'Music Bus', '{MUSIC}', MAIN)}		</ChannelGroup>
		<ChannelGroup name="AudioEffect" flags="1">
${channel('AudioEffectChannel', 'Verb', '{VERB}', MAIN)}		</ChannelGroup>
	</Attributes>
</AudioMixer>
`;
}
const song = () =>
  writeArchive([
    { name: 'metainfo.xml', data: strToU8(`${BOM}<MetaInformation/>`), method: 8 },
    { name: 'ARA/ModelData/aramodel(1).dat', data: strToU8('stored-bytes'), method: 0 },
    { name: MIXER, data: strToU8(mixerXml()), method: 8 },
  ]);
const mixerOf = (buf) => dec(readArchive(buf).find((e) => e.name === MIXER).data);

test('songMixer: outputs and sends by label, inputs left out, nested connections ignored', () => {
  const m = songMixer(song());
  assert.deepEqual(m.map((c) => c.channel), ['Main', 'Bass', 'Horns & Co', 'Guitar', 'Twin', 'Twin', 'Music Bus', 'Verb']);
  const gtr = m.find((c) => c.channel === 'Guitar');
  assert.deepEqual(gtr, { channel: 'Guitar', kind: 'audio', output: 'Music Bus', sends: [{ to: 'Verb', levelDb: -8, prefader: false }] });
  assert.equal(parseMixer(mixerXml()).find((c) => c.label === 'Guitar').uid, '{GTR}');
});

test('route and send: only those lines change, in the shape Studio One writes', () => {
  const before = mixerXml();
  const { buffer, changes } = mixEdit(song(), {
    routes: [{ channel: 'Bass', to: 'Music Bus' }],
    sends: [{ channel: 'Horns & Co', to: 'Verb', level_db: -10 }],
  });
  assert.deepEqual(changes, [
    { route: 'Bass', from: 'Main', to: 'Music Bus' },
    { send: 'Horns & Co', to: 'Verb', levelDb: -10, prefader: false, added: 'Send01' },
  ]);
  const after = mixerOf(buffer);
  assert.ok(after.startsWith(BOM), 'BOM kept');
  const a = before.split('\n');
  const b = after.split('\n');
  assert.equal(b.length, a.length + 3);
  const bass = a.findIndex((l) => l.includes('label="Bass"'));
  assert.equal(b[bass + 4], `\t\t\t\t${dest(...MUSIC)}`);
  const horns = b.findIndex((l) => l.includes('label="Horns &amp; Co"'));
  const sendAt = b.findIndex((l, i) => i > horns && l.includes('name="Send01"'));
  assert.match(b[sendAt], /^\t\t\t\t\t<Attributes name="Send01" bypass="0" prefader="0" level="0\.316\d*" pan="0\.5">$/);
  assert.equal(b[sendAt + 1], `\t\t\t\t\t\t${dest(...VERB)}`);
  assert.equal(b[sendAt + 2], '\t\t\t\t\t</Attributes>');
  assert.equal(b[sendAt + 3], '\t\t\t\t\t<Attributes x:id="Presets" pname="default" dirty="0"/>');
  // Everything else is as it was, and the other zip entries keep their compression.
  assert.deepEqual(b.filter((_, i) => i !== bass + 4 && (i < sendAt || i > sendAt + 2)), a.filter((_, i) => i !== bass + 4));
  assert.deepEqual(readArchive(buffer).map((e) => e.method), [8, 0, 8]);
  assert.deepEqual(songMixer(buffer).find((c) => c.channel === 'Bass').output, 'Music Bus');
});

test('a send that already exists has its level set; a new one is numbered after the last and is silent by default', () => {
  const { buffer, changes } = mixEdit(song(), { sends: [{ channel: 'Guitar', to: 'Verb', level_db: 0, prefader: true }, { channel: 'Guitar', to: 'Music Bus' }] });
  assert.deepEqual(changes, [
    { send: 'Guitar', to: 'Verb', levelDb: 0, prefader: true, updated: true },
    { send: 'Guitar', to: 'Music Bus', levelDb: null, prefader: false, added: 'Send02' },
  ]);
  assert.deepEqual(songMixer(buffer).find((c) => c.channel === 'Guitar').sends, [
    { to: 'Verb', levelDb: 0, prefader: true },
    { to: 'Music Bus', levelDb: null, prefader: false },
  ]);
});

test('"main" is the main out; loops, inputs, instruments as targets, ambiguous and unknown labels are refused', () => {
  assert.equal(songMixer(mixEdit(song(), { routes: [{ channel: 'Guitar', to: 'main' }] }).buffer).find((c) => c.channel === 'Guitar').output, 'Main');
  assert.throws(() => mixEdit(song(), { routes: [{ channel: 'Music Bus', to: 'Music Bus' }] }), /itself/);
  // Guitar -> Music Bus already; Music Bus sending back to Guitar's target chain is fine, but Music Bus -> Verb -> Music Bus is a loop.
  const viaVerb = mixEdit(song(), { routes: [{ channel: 'Verb', to: 'Music Bus' }] }).buffer;
  assert.throws(() => mixEdit(viaVerb, { sends: [{ channel: 'Music Bus', to: 'Verb' }] }), /loop/);
  assert.throws(() => mixEdit(song(), { routes: [{ channel: 'Bass', to: 'Guitar' }] }), /audio channel, which cannot be a target/);
  assert.throws(() => mixEdit(song(), { routes: [{ channel: 'Input 1', to: 'Music Bus' }] }), /an input/);
  assert.throws(() => mixEdit(song(), { routes: [{ channel: 'Twin', to: 'Music Bus' }] }), /more than one channel is named "Twin"/);
  assert.throws(() => mixEdit(song(), { sends: [{ channel: 'Guitar', to: 'Nope' }] }), /no channel named "Nope" \(targets: Music Bus, Verb\)/);
  assert.throws(() => mixEdit(song(), { sends: [{ channel: 'Guitar', to: 'Verb', level_db: 12 }] }), /level_db/);
  assert.throws(() => mixEdit(song(), {}), /nothing to change/);
});

test('fileMixEdit writes the song and keeps the old one as a backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 's1mix-'));
  const path = join(dir, 'Tune.song');
  const original = song();
  writeFileSync(path, original);
  const r = fileMixEdit(path, { routes: [{ channel: 'Bass', to: 'Music Bus' }] });
  assert.equal(r.backup, join(dir, 'Tune before-mix.song.bak'));
  assert.deepEqual(readFileSync(r.backup), original);
  assert.equal(songMixer(readFileSync(path)).find((c) => c.channel === 'Bass').output, 'Music Bus');
});

test('live: the reload pass applies routes and sends; with nothing to change it only closes and reopens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's1mixlive-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path);
  const r = await liveEditSong(s1.call, (buf) => mixEdit(buf, { sends: [{ channel: 'Bass', to: 'Verb', level_db: -6 }] }), s1.opts);
  assert.equal(r.reopened, true);
  assert.deepEqual(r.changes, [{ send: 'Bass', to: 'Verb', levelDb: -6, prefader: false, added: 'Send01' }]);
  assert.ok(existsSync(r.backup));
  assert.deepEqual(songMixer(readFileSync(path)).find((c) => c.channel === 'Bass').sends, [{ to: 'Verb', levelDb: -6, prefader: false }]);

  const before = readFileSync(path);
  const plain = fakeStudioOne(path, { dirty: false });
  const again = await liveEditSong(plain.call, null, plain.opts);
  assert.deepEqual(plain.log, ['song', 'command Transport/Stop', 'command File/Save?', 'closeSong', 'reopen true', 'song']);
  assert.equal(again.reopened, true);
  assert.equal(again.backup, undefined);
  assert.deepEqual(readFileSync(path), before);
});

test('live_add_send to: a send to an existing FX channel, through the reload pass (#4)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's1sendto-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, song());
  const s1 = fakeStudioOne(path);
  const r = await liveAddSendTo(s1.call, { channel: 'Bass', to: 'Verb', level_db: -12 }, s1.opts);
  assert.equal(r.reopened, true);
  assert.equal(r.channel, 'Bass');
  assert.equal(r.backup, join(dir, 'Tune before-send.song.bak'));
  assert.deepEqual(r.sends, [{ to: 'Verb', levelDb: -12, prefader: false }]);
  assert.deepEqual(r.changes, [{ send: 'Bass', to: 'Verb', levelDb: -12, prefader: false, added: 'Send01' }]);

  // A bad target is refused before the song is closed, and nothing is written.
  const before = readFileSync(path);
  const s2 = fakeStudioOne(path);
  await assert.rejects(liveAddSendTo(s2.call, { channel: 'Bass', to: 'Nope' }, s2.opts), /no channel named "Nope"/);
  assert.ok(!s2.log.includes('closeSong'), 'the song stays open');
  assert.deepEqual(readFileSync(path), before);
});

test('closesSong: the commands the bridge defers', () => {
  for (const [c, n] of [['File', 'Close'], ['file', 'close all'], ['File', 'Revert'], ['Application', 'Quit']]) assert.ok(closesSong(c, n), `${c}/${n}`);
  for (const [c, n] of [['File', 'Save'], ['File', 'Save As'], ['Edit', 'Close Gap'], ['View', 'Close']]) assert.ok(!closesSong(c, n), `${c}/${n}`);
});

// ---- channel presets and the Fat Channel (so-d4c.8) -------------------------

const cpInsert = (n, cls, name, uid, path) =>
  `\t\t\t\t\t<Attributes name="FX0${n}">\n` +
  `\t\t\t\t\t\t<UID x:id="deviceClassID" uid="${cls}"/>\n` +
  `\t\t\t\t\t\t<Attributes x:id="deviceData" name="${name}">\n\t\t\t\t\t\t\t<UID x:id="uniqueID" uid="${uid.slice(0, -1)}-DEV}"/>\n\t\t\t\t\t\t</Attributes>\n` +
  `\t\t\t\t\t\t<Attributes x:id="ghostData" presetType="fxpreset">\n\t\t\t\t\t\t\t<Attributes x:id="classInfo" classID="${cls}" name="${name}" category="AudioEffect" subCategory="(Native)/Dynamics"/>\n\t\t\t\t\t\t</Attributes>\n` +
  `\t\t\t\t\t\t<UID x:id="uniqueID" uid="${uid}"/>\n` +
  `\t\t\t\t\t\t<String x:id="presetPath" text="${path}"/>\n` +
  `\t\t\t\t\t</Attributes>\n`;
const rack = (slots) => `\t\t\t\t<Attributes x:id="Inserts">\n${slots}\t\t\t\t\t<Attributes x:id="Presets" pname="default" dirty="0"/>\n\t\t\t\t</Attributes>\n`;
const cpChannel = (label, uid, gain, pan, slots, input = '') =>
  `\t\t\t<AudioTrackChannel gain="${gain}" pan="${pan}" name="Channel01" label="${label}" mute="0" solo="0">\n` +
  `\t\t\t\t<UID x:id="uniqueID" uid="${uid}"/>\n\t\t\t\t${dest('{MAIN}', 'Main')}\n${rack(slots)}${input}\t\t\t</AudioTrackChannel>\n`;
const cpMixer = () => `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioMixer>
	<Attributes x:id="channels" name="Channels" flags="1">
		<ChannelGroup name="AudioTrack" flags="1">
${cpChannel('Vox', '{VOX}', '0.5', '0.25', cpInsert(1, '{FAT}', 'Fat Channel', '{S1}', 'Presets/Channels/Vox/1 - Fat Channel.fxpreset') + cpInsert(2, '{EQ}', 'Pro EQ', '{S2}', 'Presets/Channels/Vox/2 - Pro EQ.fxpreset'), '\t\t\t\t<Attributes x:id="InputFX" gain="6" invertPhaseL="1" invertPhaseR="1"/>\n')}${cpChannel('Gtr', '{GTRC}', '1', '0.5', cpInsert(1, '{COMP}', 'Compressor', '{S3}', 'Presets/Channels/Gtr/1 - Compressor.fxpreset'), '\t\t\t\t<Attributes x:id="InputFX" gain="0" invertPhaseL="0" invertPhaseR="0"/>\n')}${cpChannel('Keys', '{KEYS}', '1', '0.5', '')}		</ChannelGroup>
		<ChannelGroup name="AudioOutput" flags="1">
${channel('AudioOutputChannel', 'Main', '{MAIN}', null, null)}		</ChannelGroup>
	</Attributes>
</AudioMixer>
`;
const cpSong = () =>
  writeArchive([
    { name: 'metainfo.xml', data: strToU8(`${BOM}<MetaInformation/>`), method: 8 },
    { name: MIXER, data: strToU8(cpMixer()), method: 8 },
    { name: 'Presets/Channels/Vox/1 - Fat Channel.fxpreset', data: strToU8('<AudioEffectPreset cid="{FAT}">fat state</AudioEffectPreset>'), method: 8 },
    { name: 'Presets/Channels/Vox/2 - Pro EQ.fxpreset', data: strToU8('<AudioEffectPreset cid="{EQ}">eq state</AudioEffectPreset>'), method: 8 },
    { name: 'Presets/Channels/Gtr/1 - Compressor.fxpreset', data: strToU8('comp state'), method: 8 },
  ]);
const entryOf = (buf, name) => {
  const e = readArchive(buf).find((x) => x.name === name);
  return e ? dec(e.data) : null;
};
const tmpDir = () => mkdtempSync(join(tmpdir(), 's1cp-'));
const allUids = (xml) => [...xml.matchAll(/x:id="uniqueID" uid="([^"]+)"/g)].map((m) => m[1]);

test('channel preset: save stores the inserts, their state and the settings, as an FX chain too', () => {
  const dir = tmpDir();
  const r = saveChannelPreset(cpSong(), { channel: 'Vox', name: 'Lead Vox', folder: 'Vocals' }, { dir });
  assert.equal(r.preset, 'Vocals/Lead Vox');
  assert.deepEqual(r.plugins.map((p) => p.plugin), ['Fat Channel', 'Pro EQ']);
  assert.deepEqual(r.settings, { volumeDb: -6, pan: -0.5, inputGainDb: 6, polarityInverted: true });
  const files = unzipSync(readFileSync(r.saved));
  // Studio One's FX chain files are there, so the inserts load as an FX chain too.
  assert.ok(files['metainfo.xml'] && files['presetparts.xml'] && files[ENTRY]);
  assert.equal((dec(files['presetparts.xml']).match(/<PresetPart>/g) || []).length, 2);
  const p = readChannelPreset(r.saved);
  assert.deepEqual(p.settings, { gain: '0.5', pan: '0.25', input: { gain: '6', invertPhaseL: '1', invertPhaseR: '1' } });
  assert.deepEqual(p.inserts.map((i) => [i.plugin, dec(i.data)]), [['Fat Channel', '<AudioEffectPreset cid="{FAT}">fat state</AudioEffectPreset>'], ['Pro EQ', '<AudioEffectPreset cid="{EQ}">eq state</AudioEffectPreset>']]);
  assert.match(p.inserts[0].block, /^<Attributes name="FX01">/);
  assert.throws(() => saveChannelPreset(cpSong(), { channel: 'Vox', name: 'Lead Vox', folder: 'Vocals' }, { dir }), /already exists/);
  assert.throws(() => saveChannelPreset(cpSong(), { channel: 'Nope', name: 'X' }, { dir }), /No mixer channel "Nope"/);
  assert.deepEqual(listChannelPresets({ dir }).presets.map((x) => [x.preset, x.from, x.plugins]), [['Vocals/Lead Vox', 'Vox', ['Fat Channel', 'Pro EQ']]]);
});

test('channel preset: load replaces the inserts, re-keys them and sets volume, pan and input', () => {
  const dir = tmpDir();
  const p = readChannelPreset(saveChannelPreset(cpSong(), { channel: 'Vox', name: 'Lead Vox' }, { dir }).saved);
  const out = applyChannelPreset(cpSong(), p, { channel: 'Gtr' });
  assert.deepEqual(out.inserts.map((i) => i.plugin), ['Fat Channel', 'Pro EQ']);
  assert.equal(out.replaced, 1);
  const xml = entryOf(out.buffer, MIXER);
  const gtr = channelInserts(xml, 'Gtr');
  assert.deepEqual(gtr.blocks.map((b) => [b.className, b.presetPath]), [
    ['Fat Channel', 'Presets/Channels/Gtr/1 - Fat Channel.fxpreset'],
    ['Pro EQ', 'Presets/Channels/Gtr/2 - Pro EQ.fxpreset'],
  ]);
  assert.match(gtr.blocks[1].block, /^<Attributes name="FX02">/);
  assert.equal(entryOf(out.buffer, 'Presets/Channels/Gtr/1 - Fat Channel.fxpreset'), '<AudioEffectPreset cid="{FAT}">fat state</AudioEffectPreset>');
  assert.equal(entryOf(out.buffer, 'Presets/Channels/Gtr/2 - Pro EQ.fxpreset'), '<AudioEffectPreset cid="{EQ}">eq state</AudioEffectPreset>');
  // Every UID in the mixer is still unique: the copies got new ones.
  const uids = allUids(xml);
  assert.equal(new Set(uids).size, uids.length);
  assert.ok(!gtr.blocks.some((b) => /Compressor/.test(b.block)));
  // Settings on the channel tag and its Input Controls; the source is untouched.
  assert.match(xml, /<AudioTrackChannel gain="0.5" pan="0.25" name="Channel01" label="Gtr"/);
  assert.match(xml, /label="Gtr"[\s\S]*?<Attributes x:id="InputFX" gain="6" invertPhaseL="1" invertPhaseR="1"\/>/);
  assert.deepEqual(channelInserts(xml, 'Vox').blocks.map((b) => b.presetPath), ['Presets/Channels/Vox/1 - Fat Channel.fxpreset', 'Presets/Channels/Vox/2 - Pro EQ.fxpreset']);
  assert.equal(songMixer(out.buffer).length, 4); // the file still parses
  // The rack's Presets line keeps its place and indentation.
  assert.match(xml, /\t\t\t\t\t<\/Attributes>\n\t\t\t\t\t<Attributes x:id="Presets" pname="default" dirty="0"\/>\n\t\t\t\t<\/Attributes>\n\t\t\t\t<Attributes x:id="InputFX" gain="6"/);
});

test('channel preset: onto a channel with no inserts and no Input Controls; parts kept on request', () => {
  const dir = tmpDir();
  const p = readChannelPreset(saveChannelPreset(cpSong(), { channel: 'Vox', name: 'V' }, { dir }).saved);
  const keys = applyChannelPreset(cpSong(), p, { channel: 'Keys' });
  assert.equal(keys.replaced, 0);
  assert.match(keys.note, /no Input Controls/);
  assert.deepEqual(channelInserts(entryOf(keys.buffer, MIXER), 'Keys').blocks.map((b) => b.className), ['Fat Channel', 'Pro EQ']);
  // Twice onto one song: still no repeated UID.
  const twice = applyChannelPreset(keys.buffer, p, { channel: 'Gtr' });
  const uids = allUids(entryOf(twice.buffer, MIXER));
  assert.equal(new Set(uids).size, uids.length);
  const onlySettings = entryOf(applyChannelPreset(cpSong(), p, { channel: 'Gtr', inserts: false }).buffer, MIXER);
  assert.deepEqual(channelInserts(onlySettings, 'Gtr').blocks.map((b) => b.className), ['Compressor']);
  assert.match(onlySettings, /gain="0.5" pan="0.25" name="Channel01" label="Gtr"/);
  const onlyInserts = entryOf(applyChannelPreset(cpSong(), p, { channel: 'Gtr', settings: false }).buffer, MIXER);
  assert.match(onlyInserts, /gain="1" pan="0.5" name="Channel01" label="Gtr"/);
  assert.equal(channelInserts(onlyInserts, 'Gtr').blocks.length, 2);
  assert.throws(() => applyChannelPreset(cpSong(), p, { channel: 'Gtr', inserts: false, settings: false }), /nothing to load/);
});

test('live_channel_preset: save from and load into the open song, or a saved file', async () => {
  const dir = tmpDir();
  const path = join(dir, 'Tune.song');
  writeFileSync(path, cpSong());
  const s1 = fakeStudioOne(path);
  const saved = await channelPreset(s1.call, { action: 'save', channel: 'Vox', name: 'Lead' }, { dir });
  assert.equal(saved.songSaved, true);
  assert.ok(existsSync(saved.saved));
  const loaded = await channelPreset(s1.call, { action: 'load', channel: 'Gtr', preset: 'lead' }, { dir, ...s1.opts });
  assert.equal(loaded.reopened, true);
  assert.ok(existsSync(loaded.backup));
  assert.ok(s1.log.includes('closeSong') && s1.log.includes('reopen true'));
  assert.deepEqual(channelInserts(entryOf(readFileSync(path), MIXER), 'Gtr').blocks.map((b) => b.className), ['Fat Channel', 'Pro EQ']);
  // With song: the file alone, Studio One not asked.
  const other = join(dir, 'Other.song');
  writeFileSync(other, cpSong());
  const none = async () => assert.fail('Studio One was asked');
  const r = await channelPreset(none, { action: 'load', channel: 'Keys', preset: 'Lead', song: other }, { dir });
  assert.ok(existsSync(r.backup));
  assert.equal(channelInserts(entryOf(readFileSync(other), MIXER), 'Keys').blocks.length, 2);
  await assert.rejects(channelPreset(none, { action: 'load', channel: 'Keys', preset: 'Nope', song: other }, { dir }), /no channel preset "Nope" \(have: Lead\)/);
  await assert.rejects(channelPreset(none, { action: 'save', name: 'x' }, { dir }), /needs channel/);
  assert.deepEqual((await channelPreset(none, { action: 'list' }, { dir })).presets.map((p) => p.preset), ['Lead']);
});

// A bridge with one channel's inserts and the Fat Channel's parameters.
function fatBridge(inserts) {
  const log = [];
  const params = { 'comp.threshold': { value: -10, text: '-10.0 dB' }, 'comp.on': { value: 0, text: 'Off' }, 'eq.on': { value: 1, text: 'On' } };
  const call = async (op, args = {}) => {
    log.push(op);
    if (op === 'inserts') return [{ channel: args.channel, inserts: inserts.map((name, slot) => ({ slot, name, bypassed: false })) }];
    if (op === 'trackTask') {
      inserts.push(args.ops[0].plugin);
      return { results: [{ added: args.ops[0].plugin }] };
    }
    if (op === 'setPluginParam') {
      const before = { ...params[args.param] };
      params[args.param] = { value: args.value ?? Number(String(args.text).replace(/[^-\d.]/g, '')), text: args.text ?? String(args.value) };
      return { before, after: params[args.param] };
    }
    if (op === 'pluginParams') return { params: args.names.filter((n) => params[n]).map((name) => ({ name, ...params[name] })) };
    if (op === 'setInsertBypass') return {};
    throw new Error(`unexpected ${op}`);
  };
  return { call, log };
}

test('live_fat_channel: finds or adds the Fat Channel, sets several parameters, reads it back by section', async () => {
  const names = ['comp.threshold', 'comp.on', 'eq.on'];
  const b = fatBridge(['Pro EQ']);
  await assert.rejects(fatChannel(b.call, { channel: 'Vox' }, { names }), /no Fat Channel on "Vox"; pass add: true/);
  const r = await fatChannel(b.call, { channel: 'Vox', add: true, set: { 'comp.threshold': '-20 dB', 'comp.on': 1 } }, { names });
  assert.equal(r.slot, 1);
  assert.equal(r.added, true);
  assert.deepEqual(r.changes.map((c) => [c.param, c.before.value, c.after.value]), [['comp.threshold', -10, -20], ['comp.on', 0, 1]]);
  assert.deepEqual(r.sections, { comp: { threshold: { value: -20, text: '-20 dB' }, on: { value: 1, text: '1' } }, eq: { on: { value: 1, text: 'On' } } });
  const eq = await fatChannel(b.call, { channel: 'Vox', section: 'eq', bypassed: true }, { names });
  assert.equal(eq.added, undefined);
  assert.deepEqual(Object.keys(eq.sections), ['eq']);
  assert.ok(b.log.includes('setInsertBypass'));
  await assert.rejects(fatChannel(fatBridge(['Fat Channel', 'Fat Channel']).call, { channel: 'Vox' }, { names }), /has 2 Fat Channels \(slots 0, 1\); give slot/);
  await assert.rejects(fatChannel(b.call, { channel: 'Vox', slot: 0 }, { names }), /slot 0 on "Vox" is not a Fat Channel/);
  assert.deepEqual(bySection([{ name: 'bypass', value: 0 }]), { other: { bypass: { value: 0 } } });
});
