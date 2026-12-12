// The chord track and key (GH #3, so-5nm.1). Theory cases follow studio-one-file's
// tests/test_chords.py and tests/test_chords_song.py (MIT, halkawasemi), in beats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync, strToU8, unzipSync, strFromU8 } from 'fflate';
import {
  parseChordName, decodeChord, encodeChord, fifthsOfPc, keyName, estimateKey, estimateChords, mergeChords, chordName, isDrumTrack, writeChordEvents, readKeySignatures,
} from '../src/chords.js';
import { songChords, chordEdit, fileChordEdit, planChords } from '../src/chordfile.js';
import { readSong, summarizeSong, buildTimeline } from '../src/song.js';
import { parseXml } from '../src/xml.js';
import { encodeUbjson } from './helpers/fixtures.js';

// ---- theory --------------------------------------------------------------------

test('chord names parse to root, quality and bass', () => {
  assert.deepEqual(parseChordName('Dm7'), { root: 2, quality: 'm7', bass: null });
  assert.deepEqual(parseChordName('Bbmaj7'), { root: 10, quality: 'maj7', bass: null });
  assert.deepEqual(parseChordName('F#dim'), { root: 6, quality: 'dim', bass: null });
  assert.deepEqual(parseChordName('C'), { root: 0, quality: 'maj', bass: null });
  assert.deepEqual(parseChordName('C/E'), { root: 0, quality: 'maj', bass: 4 });
  assert.deepEqual(parseChordName('Am'), { root: 9, quality: 'min', bass: null });
  assert.deepEqual(parseChordName('Ebm7b5'), { root: 3, quality: 'm7b5', bass: null });
  assert.throws(() => parseChordName('H7'), /not a chord name/);
  assert.throws(() => parseChordName('Cblah'), /unknown chord quality/);
});

test('chord events decode the way Studio One displays them', () => {
  // Bbm7 as stored: root -2 (Bb), minor seventh tones.
  assert.equal(decodeChord(-2, 'FF 0 0 FF 0 0 0 FF 0 0 FF 0').name, 'Bbm7');
  // A sixth chord is a major triad plus "6" in slot 9.
  assert.equal(decodeChord(7, 'FF 0 0 0 FF 0 0 FF 0 6 0 0').name, 'C#6');
  // The degree form newer versions write.
  assert.equal(decodeChord(0, '1 0 0 3 0 0 0 5 0 0 0 0').name, 'Cm');
  assert.equal(decodeChord(0, '1 0 2 0 0 0 0 5 0 0 0 0').name, 'Csus2');
  assert.equal(decodeChord(1, 'FF 0 0 0 FF 0 0 FF 0 0 0 0').name, 'G');
  assert.equal(decodeChord(0, 'FF FF 0 0 0 0 0 0 0 0 0 0').name, 'C(0,1)');
});

test('chords encode as Studio One stores them and decode back', () => {
  assert.deepEqual(encodeChord(9, 'min'), { root: 3, intervals: 'FF 0 0 FF 0 0 0 FF 0 0 0 0', type: 1 });
  assert.deepEqual(encodeChord(7, '7'), { root: 1, intervals: 'FF 0 0 0 FF 0 0 FF 0 0 FF 0', type: 0 });
  assert.equal(encodeChord(0, 'sus2').type, 4);
  assert.equal(encodeChord(0, 'sus4').type, 5);
  assert.equal(encodeChord(0, '6').intervals, 'FF 0 0 0 FF 0 0 FF 0 6 0 0');
  for (const q of ['maj', 'min', '7', 'maj7', 'm7', 'dim', 'aug', 'sus2', 'sus4', '6', 'm6', 'dim7', 'm7b5', '5', 'add9', '9', 'm9', 'mMaj7']) {
    for (let pc = 0; pc < 12; pc++) {
      const e = encodeChord(pc, q);
      assert.equal(decodeChord(e.root, e.intervals).name, chordName(pc, q), `${pc} ${q}`);
    }
  }
});

test('roots are spelled for the key', () => {
  assert.equal(fifthsOfPc(10, 0), -2); // Bb, not A#
  assert.equal(fifthsOfPc(6, 0), 6); // F#
  assert.equal(fifthsOfPc(6, -5), -6); // Gb in Db major
  assert.equal(fifthsOfPc(3, 4), 9); // D# in E major
  assert.equal(keyName(1, 'major'), 'G major');
  assert.equal(keyName(1, 'minor'), 'E minor');
  assert.equal(keyName(-3, 'minor'), 'C minor');
  assert.equal(chordName(10, 'm7', -3), 'Bbm7');
  assert.equal(chordName(0, 'maj', 0, 4), 'C/E');
});

// Notes in beats, 4/4: one block chord per bar with its root in the bass.
const bars = (list) =>
  list.flatMap(([root, iv], bar) => [
    ...iv.map((i) => ({ pitch: 60 + root + i, startBeats: bar * 4, lengthBeats: 4 })),
    { pitch: 36 + root, startBeats: bar * 4, lengthBeats: 4 },
  ]);
const TRIAD = [0, 4, 7];
const MINOR = [0, 3, 7];
const t44 = buildTimeline(parseXml('<Song><Attributes x:id="Root"/></Song>'));

test('the key is estimated from the notes', () => {
  assert.equal(estimateKey(bars([[0, TRIAD], [5, TRIAD], [7, TRIAD], [0, TRIAD]])).key, 'C major');
  const minor = bars([[9, MINOR], [5, TRIAD], [7, TRIAD], [9, MINOR], [9, MINOR], [4, TRIAD], [9, MINOR], [9, MINOR]]);
  const k = estimateKey(minor);
  assert.equal(k.key, 'A minor');
  assert.equal(k.mode, 'minor');
  assert.equal(estimateKey([]), null);
});

test('one chord per bar, carried through silence, merged for the chord track', () => {
  const segs = estimateChords(bars([[0, TRIAD], [5, TRIAD], [7, TRIAD], [0, TRIAD]]), t44);
  assert.deepEqual(segs.map((s) => chordName(s.root, s.quality)), ['C', 'F', 'G', 'C']);
  assert.deepEqual(segs.map((s) => s.startBeats), [0, 4, 8, 12]);

  const d5 = [
    ...[0, 7].map((i) => ({ pitch: 50 + i, startBeats: 0, lengthBeats: 4 })),
    ...[0, 7].map((i) => ({ pitch: 50 + i, startBeats: 8, lengthBeats: 4 })),
  ];
  const s2 = estimateChords(d5, t44);
  assert.deepEqual(s2.map((s) => [chordName(s.root, s.quality), !!s.carried]), [['D5', false], ['D5', true], ['D5', false]]);
  assert.deepEqual(mergeChords(s2), [{ startBeats: 0, lengthBeats: 12, root: 2, quality: '5' }]);

  const half = estimateChords(bars([[0, TRIAD]]), t44, { half: true });
  assert.deepEqual(half.map((s) => [s.startBeats, s.lengthBeats]), [[0, 2], [2, 2]]);
});

test('drum tracks are recognised by name', () => {
  for (const n of ['Drums', 'Kick', '5 Snare 1', 'Hihat', 'Tom-Low', 'ドラム', 'Impact XT']) assert.ok(isDrumTrack(n), n);
  for (const n of ['Keys', 'Bass', 'Strings', 'Trumpet', 'Vox']) assert.ok(!isDrumTrack(n), n);
});

// ---- the song file -------------------------------------------------------------

// A song in Studio One's shape, with a chord track (two chords, stored in
// descending order as Studio One writes them), a key signature of C minor, and
// an instrument track playing Cm - Ab - Eb - Bb, one bar each. 4/4 then 3/4 from bar 5.
const CHORD_TRACK = `
      <ChordTrack version="1" timeFormat="2" followEnabled="1">
        <Attributes x:id="attributes" hidden="0"/>
        <ChordEvent start="4" timeFormat="2" length="4">
          <Attributes x:id="chord" root="-4" intervals="FF 0 0 0 FF 0 0 FF 0 0 0 0" type="0"/>
        </ChordEvent>
        <ChordEvent start="0" timeFormat="2" length="4">
          <Attributes x:id="chord" root="0" intervals="FF 0 0 FF 0 0 0 FF 0 0 0 0" type="1"/>
        </ChordEvent>
        <UID x:id="channelID" uid="{CHORDS}"/>
      </ChordTrack>`;
const songXml = (chordTrack = CHORD_TRACK) => `﻿<?xml version="1.0" encoding="UTF-8"?>
<Song>
  <Attributes x:id="Root" defaultTimeFormat="2" length="60">
    <Attributes x:id="timeContext" sampleRate="44100">
      <TempoMap x:id="tempoMap"><TempoMapSegment curveType="0" start="0" end="1e200" tempo="0.5"/></TempoMap>
      <TimeSignatureMap x:id="timeSignatureMap">
        <TimeSignatureMapSegment start="0" numerator="4" denominator="4"/>
        <TimeSignatureMapSegment start="16" numerator="3" denominator="4"/>
      </TimeSignatureMap>
      <KeySignatureMap x:id="keySignatureMap"><KeySignatureMapSegment start="0" root="-3" scale="minor"/></KeySignatureMap>
    </Attributes>
    <List x:id="Tracks">${chordTrack}
      <MediaTrack mediaType="Music" name="Keys" trackID="{TR-KEYS}" timeFormat="2">
        <List x:id="Layers"><Attributes id="0" layerName="Keys.1"><List x:id="Events">
          <MusicPart clipID="{CLIP-K}" timeFormat="2" start="0" length="16" name="Keys"/>
        </List></Attributes></List>
      </MediaTrack>
      <MediaTrack mediaType="Music" name="Drums" trackID="{TR-DR}" timeFormat="2">
        <List x:id="Layers"><Attributes id="0" layerName="Drums.1"><List x:id="Events">
          <MusicPart clipID="{CLIP-D}" timeFormat="2" start="0" length="16" name="Drums"/>
        </List></Attributes></List>
      </MediaTrack>
    </List>
  </Attributes>
</Song>`;
const mediaXml = `<MediaPool><Attributes x:id="rootFolder"><MediaFolder name="Music">
  <MusicClip mediaID="{CLIP-K}" name="Keys"><Url x:id="dataPath" type="1" url="media:///Performances/Keys/Keys(0).musicx"/></MusicClip>
  <MusicClip mediaID="{CLIP-D}" name="Drums"><Url x:id="dataPath" type="1" url="media:///Performances/Drums/Drums(0).musicx"/></MusicClip>
</MediaFolder></Attributes></MediaPool>`;
// Cm, Ab, Eb, Bb, one bar each; the drum part would pull the estimate off if it counted.
const keysNotes = [[0, MINOR], [8, TRIAD], [3, TRIAD], [10, TRIAD]].flatMap(([root, iv], bar) =>
  [...iv.map((i) => 60 + root + i), 36 + root].map((pitch, n) => ({ start: bar * 4, pitch, noteId: bar * 10 + n, length: 4, velocity: 0.8 })),
);
const drumNotes = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({ start: i * 2, pitch: 42, noteId: 100 + i, length: 0.25, velocity: 1 }));

function chordSong(chordTrack) {
  const path = join(mkdtempSync(join(tmpdir(), 's1chords-')), 'Chords.song');
  writeFileSync(path, zipSync({
    'metainfo.xml': strToU8('<MetaInformation><Attribute id="Document:Title" value="Chords"/></MetaInformation>'),
    'Song/song.xml': strToU8(songXml(chordTrack)),
    'Song/mediapool.xml': strToU8(mediaXml),
    'Performances/Keys/Keys(0).musicx': encodeUbjson({ timeFormat: 2, events: keysNotes, envelopes: [] }),
    'Performances/Drums/Drums(0).musicx': encodeUbjson({ timeFormat: 2, events: drumNotes, envelopes: [] }),
  }));
  return path;
}
const songXmlOf = (path) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(unzipSync(readFileSync(path))['Song/song.xml']);

test('song_read shows the chord track and key signature, not as a track', () => {
  const s = readSong(chordSong());
  assert.deepEqual(s.chords.map((c) => [c.chord, c.start.bar, c.lengthBeats]), [['Cm', 1, 4], ['Ab', 2, 4]]);
  assert.deepEqual(s.keySignatures, [{ atBeat: 0, fifths: -3, scale: 'minor', key: 'C minor', bar: 1 }]);
  assert.ok(!s.tracks.some((tr) => tr.type === 'ChordTrack'));
  const sum = summarizeSong(s);
  assert.equal(sum.chords, 'Cm @ 1, Ab @ 2');
  assert.deepEqual(sum.keySignatures, ['C minor']);
  assert.equal(JSON.parse(JSON.stringify(s))._t, undefined); // the timeline stays out of the JSON
});

test('a song without a chord track says so', () => {
  const r = songChords(chordSong(''));
  assert.equal(r.chordTrack, null);
  assert.match(r.note, /no chord track/);
});

test('song_chords analyze estimates key and chords from the notes, drums left out', () => {
  const r = songChords(chordSong(), { analyze: true });
  assert.deepEqual(r.analysis.tracks, ['Keys']);
  assert.equal(r.analysis.key.key, 'Eb major'); // Cm Ab Eb Bb: Eb major or its relative C minor
  assert.deepEqual(r.analysis.chords.map((c) => c.chord), ['Cm', 'Ab', 'Eb', 'Bb']); // spelled in the song's C minor
  assert.deepEqual(r.analysis.chords.map((c) => c.start.bar), [1, 2, 3, 4]);
  const only = songChords(chordSong(), { analyze: true, tracks: ['nothing'] });
  assert.match(only.analysis.note, /no notes on tracks matching nothing/);
});

test('bars are placed through meter changes', () => {
  const t = readSong(chordSong())._t;
  assert.equal(t.toBeats('1'), 0);
  assert.equal(t.toBeats('2.3'), 6);
  assert.equal(t.toBeats('5'), 16); // 3/4 from bar 5
  assert.equal(t.toBeats('6'), 19);
  assert.equal(t.toBeats('6.2.3'), 20.5);
  assert.equal(t.toBeats(2), 4); // seconds at 120 bpm
  assert.throws(() => t.toBeats('0'), /count from 1/);
  assert.throws(() => t.toBeats('1.1.1.50'), /ticks/);
  const plan = planChords([{ chord: 'Fm', at: '5' }, { chord: 'Cm', at: '1' }, { chord: 'G7', at: '3', until: '4.3' }], t);
  assert.deepEqual(plan.map((p) => [p.startBeats, p.lengthBeats]), [[0, 8], [8, 6], [16, 3]]); // the last runs to the end of its 3/4 bar
  assert.throws(() => planChords([{ chord: 'C', at: '1', until: '3' }, { chord: 'F', at: '2' }], t), /runs past the start of the next chord/);
  assert.throws(() => planChords([{ chord: 'C/E', at: '1' }], t), /slash chords/);
  assert.throws(() => planChords([{ chord: 'C', at: '1' }, { chord: 'F', at: '1' }], t), /same place/);
});

test('song_chord_edit replaces the chord track, keeps the rest of the file, and backs up', () => {
  const path = chordSong();
  const before = songXmlOf(path);
  const r = fileChordEdit(path, { chords: [{ chord: 'Cm', at: '1' }, { chord: 'Bbsus4', at: '3' }, { chord: 'G7', at: '4.3' }] });
  assert.ok(existsSync(r.backup) && r.backup.endsWith('Chords before-chords.song.bak'));
  assert.equal(r.replaced, 2);
  assert.deepEqual(r.chords, [
    { chord: 'Cm', bar: 1, beat: 1, lengthBeats: 8 },
    { chord: 'Bbsus4', bar: 3, beat: 1, lengthBeats: 6 },
    { chord: 'G7', bar: 4, beat: 3, lengthBeats: 2 },
  ]);
  const after = songXmlOf(path);
  // Descending start order, after the track's Attributes, UID kept; nothing else touched.
  const events = [...after.matchAll(/<ChordEvent start="([\d.]+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(events, [14, 8, 0]);
  assert.match(after, /<Attributes x:id="attributes" hidden="0"\/>\s*<ChordEvent start="14"/);
  assert.match(after, /<\/ChordEvent>\s*<UID x:id="channelID" uid="\{CHORDS\}"\/>/);
  const strip = (x) => x.replace(/<ChordTrack[\s\S]*<\/ChordTrack>/, '');
  assert.equal(strip(after), strip(before));
  assert.ok(after.startsWith('﻿'), 'the BOM is kept');
  assert.match(after, /<Attributes x:id="chord" root="-2" intervals="FF 0 0 0 0 FF 0 FF 0 0 0 0" type="5"\/>/); // Bb spelled flat in C minor
  assert.deepEqual(readSong(path).chords.map((c) => c.chord), ['Cm', 'Bbsus4', 'G7']);
});

test('from_notes fills the chord track with the merged estimate; clear empties it', () => {
  const path = chordSong();
  const r = fileChordEdit(path, { from_notes: true });
  assert.deepEqual(r.chords.map((c) => [c.chord, c.bar]), [['Cm', 1], ['Ab', 2], ['Eb', 3], ['Bb', 4]]);
  assert.deepEqual(r.from.tracks, ['Keys']);
  const c = fileChordEdit(path, { clear: true });
  assert.deepEqual(c.chords, []);
  assert.equal(c.replaced, 4);
  assert.deepEqual(readSong(path).chords, []);
  assert.match(songXmlOf(path), /<Attributes x:id="attributes" hidden="0"\/>\s*<UID x:id="channelID"/);
});

test('edits are refused before anything is written', () => {
  const path = chordSong();
  const bytes = readFileSync(path);
  assert.throws(() => fileChordEdit(path, {}), /exactly one of chords, from_notes or clear/);
  assert.throws(() => fileChordEdit(path, { chords: [{ chord: 'Cx', at: '1' }] }), /unknown chord quality/);
  assert.throws(() => fileChordEdit(path, { chords: [{ chord: 'C', at: 'soon' }] }), /chord 1 \(C\): position must be/);
  assert.deepEqual(readFileSync(path), bytes);
  assert.throws(() => fileChordEdit(chordSong(''), { chords: [{ chord: 'C', at: '1' }] }), /no chord track/);
  assert.throws(() => writeChordEvents('<ChordTrack version="1"/>', []), /cannot add to/);
});

test('chordEdit on a buffer, as live_reload_song applies it', () => {
  const path = chordSong();
  const { buffer, chords } = chordEdit(readFileSync(path), { chords: [{ chord: 'Ebmaj7', at: '1' }] });
  assert.deepEqual(chords.map((c) => c.chord), ['Ebmaj7']);
  assert.match(strFromU8(unzipSync(buffer)['Song/song.xml']), /root="-3" intervals="FF 0 0 0 FF 0 0 FF 0 0 0 FF" type="0"/);
});

test('a key map with no scale set (as Studio One 5.5 saves new songs) is no key', () => {
  const unset = parseXml('<Song><KeySignatureMap x:id="keySignatureMap"><Attributes root="0" scale="" start="0" anchor="1"/></KeySignatureMap></Song>');
  assert.deepEqual(readKeySignatures(unset), [{ atBeat: 0, fifths: 0, scale: '', key: null }]);
  const set = parseXml('<Song><KeySignatureMap x:id="keySignatureMap"><Attributes root="2" scale="major" start="0" anchor="1"/></KeySignatureMap></Song>');
  assert.equal(readKeySignatures(set)[0].key, 'D major');
});
