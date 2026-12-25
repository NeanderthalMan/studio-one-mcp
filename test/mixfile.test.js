// Routing and sends written into a saved song's Devices/audiomixer.xml (mp-4st).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { strToU8 } from 'fflate';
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
