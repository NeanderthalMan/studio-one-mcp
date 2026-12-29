import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { readSong, summarizeSong } from '../src/song.js';
import { audioFileInfo, importAudio, fileImportAudio, liveImportAudio } from '../src/audioimport.js';
import { fixture, writeWav, writeAiff } from './helpers/fixtures.js';
import { fakeStudioOne } from './helpers/studioone.js';
import { readSongSetup, songSetup, songSetupEdit, fileSongSetupEdit } from '../src/songsetup.js';
import { liveEditSong } from '../src/reload.js';

test('tempo, time signature and metadata', () => {
  const s = readSong(fixture());
  assert.equal(s.title, 'Fixture Song');
  assert.deepEqual(s.tempo.map((t) => t.bpm), [120, 60]);
  assert.deepEqual(s.timeSignatures.map((t) => t.signature), ['4/4', '3/4']);
  assert.equal(s.key, null);
});

test('markers convert beats to bars and seconds', () => {
  const s = readSong(fixture());
  assert.deepEqual(s.markers.map((m) => [m.name, m.bar, m.beat, m.seconds]), [
    ['Start', 1, 1, 0],
    ['Chorus', 5, 1, 8],
  ]);
});

test('takes: active layer drives track events; positions cross tempo and meter changes', () => {
  const [vox] = readSong(fixture()).tracks;
  assert.equal(vox.name, 'Vox');
  assert.deepEqual(vox.layers.map((l) => [l.name, l.active]), [['Vox Take 1', false], ['Vox Take 2', true]]);
  const [ev] = vox.events;
  assert.equal(ev.name, 'take2');
  // beat 34 = 32 beats at 0.5s (16s) + 2 beats at 1s → 18s; bar 9 is at beat 32 so this is bar 9 beat 3.
  assert.deepEqual([ev.start.bar, ev.start.beat, ev.start.seconds, ev.lengthSeconds], [9, 3, 18, 3]);
  assert.equal(ev.file, '/tmp/Media/Vox 2.wav');
  assert.equal(vox.layers[0].events[0].file, '/tmp/Media/Vox 1.wav', 'a file URL is the plain path');
});

test('mixer: dB, pan, mute, inserts without rack state entries', () => {
  const s = readSong(fixture());
  const vox = s.mixer.find((c) => c.label === 'Vox');
  assert.equal(vox.volumeDb, -6.02);
  assert.equal(vox.pan, -0.5);
  assert.equal(vox.mute, true);
  assert.deepEqual(vox.inserts.map((i) => i.name), ['Pro EQ']);
  assert.equal(s.tracks[0].mixer.output, 'Main');
});

test('transport positions are seconds', () => {
  const { transport } = readSong(fixture());
  assert.deepEqual([transport.position.seconds, transport.position.beats, transport.position.bar], [20, 36, 10]);
  assert.equal(transport.loop.end.beats, 8);
  assert.equal(transport.loop.active, true);
});

test('summary is compact', () => {
  const sum = summarizeSong(readSong(fixture()));
  assert.deepEqual(sum.tracks, [{ name: 'Vox', type: 'Audio', events: 1, notes: undefined, automation: undefined, takes: 2, activeTake: 'Vox Take 2', volumeDb: -6.02, mute: true, solo: undefined, inserts: ['Pro EQ'] }]);
  assert.deepEqual(sum.markers, ['Start @ bar 1', 'Chorus @ bar 5']);
});

test('instrument part notes from the clip performance (UBJSON), placed by the part offset', () => {
  const s = readSong(fixture({ extras: true }));
  const part = s.tracks.find((t) => t.name === 'Keys').events[0];
  assert.deepEqual(part.notes.map((n) => [n.pitch, n.velocity, n.start.beats, n.start.seconds, n.lengthBeats]), [
    [60, 102, 4.5, 2.25, 0.5],
    [64, 127, 6, 3, 1],
  ]);
  assert.ok(!('performance' in s.media.find((m) => m.id === '{CLIP-M}')), 'raw performance not echoed in media');
  assert.equal(summarizeSong(s).tracks.find((t) => t.name === 'Keys').notes, 2);
});

test('song notes and channel notes (empty ones left out), also in the summary', () => {
  const s = readSong(fixture({ extras: true }));
  assert.equal(s.notes, 'Verse 1: keep the breath before the chorus');
  assert.deepEqual(s.channelNotes, [{ channel: 'Vox', text: 'Take 2 is the keeper' }]);
  const sum = summarizeSong(s);
  assert.equal(sum.notes, 'Verse 1: keep the breath before the chorus');
  assert.deepEqual(sum.channelNotes, ['Vox: Take 2 is the keeper']);
  const plain = readSong(fixture());
  assert.deepEqual([plain.notes, plain.channelNotes, summarizeSong(plain).notes], ['', [], undefined]);
});

test('insert settings from the saved preset; automation mode and envelopes with points', () => {
  const s = readSong(fixture({ extras: true }));
  const vox = s.mixer.find((c) => c.label === 'Vox');
  assert.deepEqual(vox.inserts[0].settings, { format: 'fxpreset', values: { lffreq: 40, lfgain: -3.5 } });
  assert.equal(vox.automation, 'read');
  assert.deepEqual(s.automation, [{ channel: 'Vox', parameter: 'Volume', bipolar: false, points: [{ time: 0, value: 0.5 }, { time: 8, value: 1 }] }]);
  const sum = summarizeSong(s);
  assert.deepEqual(sum.automation, ['Vox/Volume: 2 points']);
  assert.equal(sum.tracks.find((t) => t.name === 'Vox').automation, 'read');
});

// ---- importing audio onto tracks (so-ooa.2) ------------------------------------------

const audioDir = () => mkdtempSync(join(tmpdir(), 's1audio-'));

test('audioFileInfo reads WAV and AIFF headers without the audio', () => {
  const dir = audioDir();
  assert.deepEqual(audioFileInfo(writeWav(join(dir, 'a.wav'), { channels: 2, sampleRate: 48000, bits: 24, frames: 1000 })), { format: 'wav', frameCount: 1000, numChannels: 2, sampleRate: 48000, bitDepth: 24 });
  assert.deepEqual(audioFileInfo(writeAiff(join(dir, 'b.aif'))), { format: 'aiff', numChannels: 2, frameCount: 48000, bitDepth: 24, sampleRate: 48000 });
  writeFileSync(join(dir, 'c.mp3'), 'ID3 nope');
  assert.throws(() => audioFileInfo(join(dir, 'c.mp3')), /not a WAV or AIFF/);
});

test('importAudio puts a clip in the pool and an event on the active take, sized through the tempo map', () => {
  const path = fixture();
  // 3 s from bar 8 (beat 28, 14 s): 2 s at 120 bpm reach beat 32, the last 1 s at 60 bpm is 1 beat.
  const wav = writeWav(join(audioDir(), 'Loop 1.wav'), { frames: 3 * 44100 });
  const { buffer, imported } = importAudio(readFileSync(path), { file: wav, track: 'vox', position: '8' }, { path });
  assert.deepEqual([imported.track, imported.name, imported.start.beats, imported.start.bar, imported.lengthBeats, imported.lengthSeconds], ['Vox', 'Loop 1', 28, 8, 5, 3]);
  assert.deepEqual(imported.format, { type: 'wav', sampleRate: 44100, channels: 1, bitDepth: 16, frames: 132300 });
  assert.equal(imported.overlaps, undefined, 'it ends at beat 33; take2 starts at 34');
  const s = readSong(path, { buffer });
  const vox = s.tracks.find((t) => t.name === 'Vox');
  assert.deepEqual(vox.layers.map((l) => l.events.length), [1, 2], 'into the active take only');
  const ev = vox.events.find((e) => e.name === 'Loop 1');
  assert.equal(ev.file, wav);
  const clip = s.media.find((m) => m.id === imported.clipId);
  assert.deepEqual([clip.durationSeconds, clip.sampleRate, clip.channels, clip.bitDepth, clip.useCount], [3, 44100, 1, 16, 1]);
  assert.match(imported.clipId, /^\{[0-9A-F-]{36}\}$/);

  // The same file again, at 17 s (beat 33, 60 bpm): the clip is reused and counted, and it runs over take2.
  const again = importAudio(buffer, { file: wav, track: 'Vox', position: 17, name: 'Again' }, { path });
  assert.deepEqual([again.imported.clipId, again.imported.reusedClip, again.imported.start.beats, again.imported.lengthBeats, again.imported.overlaps], [imported.clipId, true, 33, 3, ['take2']]);
  const s2 = readSong(path, { buffer: again.buffer });
  assert.equal(s2.media.filter((m) => m.file === wav).length, 1);
  assert.equal(s2.media.find((m) => m.id === imported.clipId).useCount, 2);
});

test('importAudio writes the clip and event the way Studio One saves them (so-ooa.6)', () => {
  const path = fixture();
  // Studio One reads a clip URL literally: percent-encoded, the file is "missing".
  const wav = writeWav(join(audioDir(), "Loop 50%20 #1 é & 'x'.wav"), { frames: 3 * 44100 });
  const { buffer, imported } = importAudio(readFileSync(path), { file: wav, track: 'Vox', position: '8' }, { path });
  const files = unzipSync(buffer);
  const clip = strFromU8(files['Song/mediapool.xml']).split('<AudioClip').find((c) => c.includes(imported.clipId));
  assert.ok(clip.includes(`url="file://${wav.replace(/&/g, '&amp;')}"`), clip);
  assert.match(clip, /<AudioTempoMap x:id="tempoMap" tempoApproved="1"\/>/);
  // The length is in seconds (timeFormat 0), the start in beats. A length in beats
  // is taken at 120 bpm whatever the song's tempo, which cut the audio short.
  const event = strFromU8(files['Song/song.xml']).match(/<AudioEvent\b[^>]*name="Loop[^>]*>/)[0];
  assert.match(event, / timeFormat="0" start="28" length="3" /);
  assert.equal(readSong(path, { buffer }).tracks[0].events.find((e) => e.clipId === imported.clipId).file, wav);
});

test('importAudio sizes an event on a clip with a file tempo in the clip\'s beats', () => {
  const path = fixture();
  const wav = writeWav(join(audioDir(), 'Loop.wav'), { frames: 3 * 44100 });
  const withClip = (segments) => {
    const entries = unzipSync(readFileSync(path));
    entries['Song/mediapool.xml'] = strToU8(strFromU8(entries['Song/mediapool.xml']).replace('</MediaFolder>', `<AudioClip mediaID="{CLIP-T}" useCount="1"><Url x:id="path" type="1" url="file://${wav}"/><AudioTempoMap x:id="tempoMap" tempoApproved="1">${segments}</AudioTempoMap></AudioClip></MediaFolder>`));
    return Buffer.from(zipSync(entries));
  };
  // 3 s at the clip's 80 bpm is 4 beats, stretched to 2 s where the song runs at 120.
  const { buffer, imported } = importAudio(withClip('<AudioTempoMapSegment offset="0" tempo="0.75"/>'), { file: wav, track: 'Vox', position: '2' }, { path });
  assert.deepEqual([imported.clipId, imported.reusedClip, imported.stretchedFromBpm, imported.lengthBeats, imported.lengthSeconds], ['{CLIP-T}', true, 80, 4, 2]);
  assert.match(strFromU8(unzipSync(buffer)['Song/song.xml']), /clipID="\{CLIP-T\}" timeFormat="2" start="4" length="4"/);
  const two = withClip('<AudioTempoMapSegment offset="0" tempo="0.75"/><AudioTempoMapSegment offset="1" tempo="0.5"/>');
  assert.throws(() => importAudio(two, { file: wav, track: 'Vox', position: '2' }, { path }), /tempo map of its own/);
});

test('an event Studio One saved in seconds (timeFormat 0) reads at its real length', () => {
  const path = fixture();
  const entries = unzipSync(readFileSync(path));
  // Beat 28 is 14 s; 3 s from there cross into 60 bpm at beat 32, so 5 beats.
  entries['Song/song.xml'] = strToU8(strFromU8(entries['Song/song.xml']).replace('<AudioEvent clipID="{CLIP-2}" timeFormat="2" start="34" length="3"', '<AudioEvent clipID="{CLIP-2}" timeFormat="0" start="28" length="3" offset="1.5"'));
  const ev = readSong(path, { buffer: Buffer.from(zipSync(entries)) }).tracks[0].events[0];
  assert.deepEqual([ev.start.beats, ev.lengthBeats, ev.lengthSeconds, ev.clipOffsetSeconds, ev.clipOffsetBeats], [28, 5, 3, 1.5, undefined]);
});

test('importAudio onto a track with no events yet, and into a pool with no Audio folder', () => {
  const path = fixture();
  const entries = unzipSync(readFileSync(path));
  const xml = strFromU8(entries['Song/song.xml']).replace('<ArrangerTrack', '<MediaTrack mediaType="Audio" name="Drums" trackID="{TR-DR}" timeFormat="2"><UID x:id="channelID" uid="{CH-DR}"/></MediaTrack>\n      <ArrangerTrack');
  entries['Song/song.xml'] = strToU8(xml);
  entries['Song/mediapool.xml'] = strToU8('<MediaPool><Attributes x:id="rootFolder"></Attributes></MediaPool>');
  const buf = zipSync(entries);
  const wav = writeWav(join(audioDir(), 'Kick & Snare.wav'), { channels: 2, frames: 44100 });
  const { buffer, imported } = importAudio(buf, { file: wav, track: 'Drums', position: '2.3' }, { path });
  assert.deepEqual([imported.start.beats, imported.lengthBeats], [6, 2]);
  const drums = readSong(path, { buffer }).tracks.find((t) => t.name === 'Drums');
  assert.deepEqual(drums.events.map((e) => [e.name, e.file]), [['Kick & Snare', wav]]);
});

test('importAudio refuses what it cannot place', () => {
  const path = fixture({ extras: true });
  const buf = readFileSync(path);
  const dir = audioDir();
  const wav = writeWav(join(dir, 'x.wav'));
  assert.throws(() => importAudio(buf, { file: wav, track: 'Bass' }, { path }), /no track named Bass; audio tracks: Vox/);
  assert.throws(() => importAudio(buf, { file: wav, track: 'Keys' }, { path }), /Keys is not an audio track/);
  assert.throws(() => importAudio(buf, { file: 'x.wav', track: 'Vox' }, { path }), /absolute path/);
  assert.throws(() => importAudio(buf, { file: join(dir, 'gone.wav'), track: 'Vox' }, { path }), /no such file/);
  assert.throws(() => importAudio(buf, { file: join(dir, 'Beat.audioloop'), track: 'Vox' }, { path }), /packed Studio One audio loop/);
  assert.throws(() => importAudio(buf, { file: join(dir, 'Keys.musicloop'), track: 'Vox' }, { path }), /live_add_notes/);
  assert.throws(() => importAudio(buf, { file: wav, track: 'Vox', position: 'soon' }, { path }), /position must be/);
});

test('fileImportAudio writes the song and keeps a backup; create needs the song open', () => {
  const path = fixture();
  const wav = writeWav(join(audioDir(), 'pad.wav'));
  const r = fileImportAudio(path, { file: wav, track: 'Vox', position: 1 });
  assert.match(r.backup, /before-import\.song\.bak$/);
  assert.ok(readSong(path).tracks[0].events.some((e) => e.file === wav));
  assert.equal(readSong(r.backup).tracks[0].events.length, 1);
  assert.throws(() => fileImportAudio(path, { file: wav, track: 'New', create: true }), /needs the song open/);
});

test('liveImportAudio adds and names a missing track live, then writes the event through the reload pass', async () => {
  const path = fixture();
  const wav = writeWav(join(audioDir(), 'Gtr.wav'), { channels: 2 });
  const s1 = fakeStudioOne(path);
  let live = [{ name: 'Vox', channel: 'Vox' }];
  const ops = [];
  const call = async (op, args = {}) => {
    ops.push(op);
    if (op === 'tracks') return live.filter((t) => !args.name || t.name === args.name);
    if (op === 'addTrack') {
      live.push({ name: 'Audio 1', channel: 'Audio 1' });
      return { added: ['Audio 1'], trackCount: 2 };
    }
    if (op === 'setChannelLabel') {
      live = live.map((t) => (t.channel === args.channel ? { name: args.name, channel: args.name } : t));
      return {};
    }
    if (op === 'save') {
      // Studio One saves the new (empty) track with the song.
      const entries = unzipSync(readFileSync(path));
      entries['Song/song.xml'] = strToU8(strFromU8(entries['Song/song.xml']).replace('<ArrangerTrack', '<MediaTrack mediaType="Audio" name="Guitar" trackID="{TR-G}" timeFormat="2"><UID x:id="channelID" uid="{CH-G}"/></MediaTrack><ArrangerTrack'));
      writeFileSync(path, zipSync(entries));
    }
    return s1.call(op, args);
  };
  const r = await liveImportAudio(call, path, { file: wav, track: 'Guitar', position: '3', create: true }, s1.opts);
  assert.deepEqual(r.created, { track: 'Guitar', type: 'audioStereo' });
  assert.equal(r.reopened, true);
  assert.match(r.backup, /before-import\.song\.bak$/);
  assert.deepEqual([r.imported.track, r.imported.start.beats], ['Guitar', 8]);
  assert.ok(ops.indexOf('addTrack') < ops.indexOf('save'), 'the track is added before the song is saved');
  assert.deepEqual(readSong(path).tracks.find((t) => t.name === 'Guitar').events.map((e) => e.file), [wav]);

  // Without create, a missing track is refused before anything changes.
  const before = ops.length;
  await assert.rejects(liveImportAudio(call, path, { file: wav, track: 'Bass' }, s1.opts), /no track named Bass/);
  assert.deepEqual(ops.slice(before), ['tracks']);
});

// ---- Song Setup and meta information (so-ciz.3) -------------------------------------

const ccprobe = () => readFileSync(new URL('./fixtures/ccprobe.song', import.meta.url));

test('readSongSetup reads Song Setup and meta information from a song Studio One saved', () => {
  const s = readSongSetup(ccprobe());
  assert.equal(s.sampleRate, 44100);
  assert.equal(s.bitDepth, 24);
  assert.deepEqual(s.start, { beats: 0, bar: 1, beat: 1, seconds: 0 });
  assert.deepEqual(s.end, { beats: 600, bar: 151, beat: 1, seconds: 300 });
  assert.equal(s.lengthSeconds, 300);
  assert.deepEqual(s.timecode, { frameType: 1, frameOffset: 0, timeOffset: 0, barOffset: 0 });
  assert.deepEqual(s.metadata, { title: 'ccprobe', artist: 'Adam Morgan', artistPage: '', genre: '', year: '2026', creator: 'Adam Morgan' });
  assert.deepEqual([s.popup, s.copyrighted, s.masterWithEffects], [false, false, true]);
  assert.deepEqual(s.otherMetadata, { 'Media:Artwork': 'artwork.png' });
});

test('songSetupEdit writes each setting, reads it back, and keeps every other byte', () => {
  const buf = ccprobe();
  const r = songSetupEdit(buf, {
    bitDepth: 32,
    start: '2',
    end: '9',
    timecode: { frameType: 3, timeOffset: 3600, barOffset: 1 },
    metadata: { title: 'Renamed', genre: 'Ambient & "Drone"' },
    copyrighted: true,
    masterWithEffects: false,
  });
  assert.deepEqual(r.changed, ['bitDepth', 'metadata.title', 'metadata.genre', 'copyrighted', 'masterWithEffects', 'timecode.frameType', 'timecode.timeOffset', 'timecode.barOffset', 'start', 'end']);
  const s = readSongSetup(r.buffer);
  assert.equal(s.bitDepth, 32);
  assert.deepEqual([s.start.bar, s.start.seconds, s.end.bar, s.end.seconds, s.lengthSeconds], [2, 2, 9, 16, 16]);
  assert.deepEqual(s.timecode, { frameType: 3, frameOffset: 0, timeOffset: 3600, barOffset: 1 });
  assert.deepEqual([s.metadata.title, s.metadata.genre, s.metadata.artist], ['Renamed', 'Ambient & "Drone"', 'Adam Morgan']);
  assert.deepEqual([s.popup, s.copyrighted, s.masterWithEffects], [false, true, false]);
  assert.equal(s.sampleRate, 44100);

  const before = unzipSync(new Uint8Array(buf));
  const after = unzipSync(new Uint8Array(r.buffer));
  for (const name of Object.keys(before)) {
    if (name === 'metainfo.xml' || name === 'Song/song.xml') continue;
    assert.deepEqual(after[name], before[name], `${name} is unchanged`);
  }
  const meta = strFromU8(after['metainfo.xml']);
  assert.match(meta, /<Attribute id="Media:Genre" value="Ambient &amp; &quot;Drone&quot;"\/>/);
  assert.match(meta, /<Attribute id="Media:Length" value="16"\/>/);
  assert.match(meta, /<Attribute id="Media:FrameType" value="3"\/>/);
  const song = strFromU8(after['Song/song.xml']);
  assert.match(song, /<MarkerEvent markerType="2" timeFormat="2" name="Start" start="4"\/>/);
  assert.match(song, /<MarkerEvent markerType="3" start="32" timeFormat="2" name="End"\/>/);
  assert.match(song, /<Attributes x:id="Root"[^>]* length="16">/);
  // Only the edited start tags changed in song.xml.
  const strip = (x) => x.replace(/<Song [^>]*>/, '').replace(/<Attributes x:id="(Root|timeContext)"[^>]*>/g, '').replace(/<MarkerEvent [^>]*>/g, '');
  assert.equal(strip(song), strip(strFromU8(before['Song/song.xml'])));
});

test('songSetupEdit adds attributes a song lacks, and refuses what it cannot do', () => {
  const path = fixture();
  const buf = readFileSync(path);
  const r = songSetupEdit(buf, { bitDepth: 24, metadata: { artist: 'Someone' }, popup: true, timecode: { frameType: 2 } }, { path });
  const s = readSongSetup(r.buffer, { path });
  assert.deepEqual([s.bitDepth, s.metadata.artist, s.popup, s.timecode.frameType], [24, 'Someone', true, 2]);

  assert.throws(() => songSetupEdit(buf, { sampleRate: 48000 }, { path }), /sample rate cannot be changed here/);
  assert.throws(() => songSetupEdit(buf, { bitDepth: 20 }, { path }), /bitDepth is one of 16, 24, 32, 64/);
  assert.throws(() => songSetupEdit(buf, { metadata: { album: 'x' } }, { path }), /metadata takes title, artist/);
  assert.throws(() => songSetupEdit(buf, { metadata: { title: ' ' } }, { path }), /title cannot be empty/);
  assert.throws(() => songSetupEdit(buf, { timecode: { barOffset: 1.5 } }, { path }), /whole number/);
  assert.throws(() => songSetupEdit(buf, { end: '9' }, { path }), /no End marker/);
  assert.throws(() => songSetupEdit(buf, {}, { path }), /nothing to change/);
  assert.throws(() => songSetupEdit(ccprobe(), { start: '10', end: '9' }), /must be after the start/);
  assert.throws(() => songSetupEdit(ccprobe(), { start: 400 }), /must be after the start/);
});

test('fileSongSetupEdit keeps a backup; the live edit runs inside the reload pass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 's1setup-'));
  const path = join(dir, 'Probe.song');
  writeFileSync(path, ccprobe());
  const r = fileSongSetupEdit(path, { metadata: { year: '2027' } });
  assert.match(r.backup, /Probe before-setup\.song\.bak$/);
  assert.equal(songSetup(path).metadata.year, '2027');
  assert.equal(songSetup(r.backup).metadata.year, '2026');

  const s1 = fakeStudioOne(path);
  const live = await liveEditSong(s1.call, (b) => songSetupEdit(b, { end: '5' }, { path }), { backupAs: 'setup', ...s1.opts });
  assert.equal(live.reopened, true);
  assert.deepEqual(live.changed, ['end']);
  assert.equal(songSetup(path).end.bar, 5);
  assert.ok(s1.log.indexOf('closeSong') < s1.log.findIndex((l) => l.startsWith('reopen')));
});
