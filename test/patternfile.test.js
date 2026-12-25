// Patterns written into a saved song (so-97c.4). The format is the one in the
// factory "House Techno" template of Studio One 5.5.2 (KICK below has the shape
// of its Kick pattern); the song is test/fixtures/ccprobe.song, which has one
// instrument track and no patterns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync, strFromU8 } from 'fflate';
import { parsePatternBank, writePatternBank, readPatterns, patternEdit, patternEdits, filePatternEdit } from '../src/patternfile.js';
import { readSong } from '../src/song.js';

const PROBE = new URL('./fixtures/ccprobe.song', import.meta.url).pathname;
const TRACK = 'ccprobe CH1';
const probe = () => readFileSync(PROBE);
const entries = (buf) => unzipSync(new Uint8Array(buf));
const text = (buf, name) => strFromU8(entries(buf)[name]);

const KICK = `﻿<?xml version="1.0" encoding="UTF-8"?>
<PatternBank>
	<List x:id="performances">
		<PatternPerformance stepCount="16" stepLength="0.25" id="{1BB61380-3E56-2640-A6E0-7B5AEB3EC41E}" title="Variation 1">
			<PatternStep pitch="60" velocity="0.60000002384185791015625"/>
			<PatternStep start="4" pitch="60" velocity="0.60000002384185791015625"/>
		</PatternPerformance>
		<PatternPerformance stepCount="16" stepLength="0.25" id="{14636D72-75CA-CB47-868B-8E45E5FA5191}" title="Variation 2">
			<PatternStep pitch="60" velocity="0.60000002384185791015625"/>
			<PatternStep start="10" pitch="60" velocity="0.60000002384185791015625" mute="1"/>
		</PatternPerformance>
	</List>
</PatternBank>
`;

const BEAT = {
  track: TRACK,
  create: { at: '2.1', name: 'Beat' },
  steps: 16,
  step_length: 0.25,
  variations: [
    { notes: [{ step: 1, pitch: 36 }, { step: 5, pitch: 38, velocity: 90 }, { step: 9, pitch: 36 }, { step: 13, pitch: 38, muted: true }] },
    { title: 'Fill', notes: [{ step: 16, pitch: 38 }, { step: 1, pitch: 36 }, { step: 15, pitch: 38 }] },
  ],
};

test('parsePatternBank reads Studio One\'s pattern file and writePatternBank writes it back the same', () => {
  const bank = parsePatternBank(KICK);
  assert.equal(bank.length, 2);
  assert.deepEqual(bank[1].steps[1], { start: '10', pitch: '60', velocity: '0.60000002384185791015625', mute: '1' });
  assert.equal(writePatternBank(bank), KICK, 'byte for byte, BOM and tabs included');
});

test('create puts a pattern part on the track, with its clip in the pool and its file in Performances/', () => {
  const r = patternEdit(probe(), { ...BEAT, active: 2 });
  assert.equal(r.track, TRACK);
  assert.match(r.created.entry, /^Performances\/ccprobe CH1\/Beat\(1\)\.pattern$/, 'numbered past the musicx (0)');
  const pool = text(r.buffer, 'Song/mediapool.xml');
  assert.match(pool, new RegExp(`<MediaFolder name="Pattern"><MusicPatternClip mediaID="\\${r.created.clipId.slice(0, -1)}\\}" useCount="1"><Url x:id="dataPath" type="1" url="media:///Performances/ccprobe CH1/Beat\\(1\\)\\.pattern"/>`));
  const song = text(r.buffer, 'Song/song.xml');
  const ev = /<MusicPatternPart\b[^>]*\/>/.exec(song)[0];
  assert.match(ev, / start="4"/, 'bar 2 in 4/4 is beat 4');
  assert.match(ev, / length="4"/, 'default length is one loop: 16 x 0.25 beats');
  assert.match(ev, / name="Beat"/);
  const bank = parsePatternBank(text(r.buffer, r.created.entry));
  assert.match(ev, new RegExp(`activePatternID="\\${bank[1].attrs.id.slice(0, -1)}\\}"`), 'active: 2 points the part at the Fill variation');
  assert.deepEqual(bank[0].steps.map((s) => [s.start, s.pitch, s.mute]), [[undefined, '36', undefined], ['4', '38', undefined], ['8', '36', undefined], ['12', '38', '1']]);
  assert.equal(Number(bank[0].steps[1].velocity), Math.fround(90 / 127));
  const [p] = r.readBack;
  assert.equal(p.activeVariation, 2);
  assert.deepEqual(p.variations.map((v) => v.title), ['Variation 1', 'Fill']);
  assert.deepEqual(p.variations[1].notes.map((n) => n.step), [1, 15, 16], 'steps sorted');
  assert.deepEqual(p.variations[0].notes[3], { step: 13, pitch: 38, velocity: 100, muted: true });
  // The rest of the song still reads, and the new part is an event of the track.
  const s = readSong('ccprobe.song', { buffer: r.buffer });
  const tr = s.tracks.find((t) => t.name === TRACK);
  assert.ok(tr.events.some((e) => e.type === 'MusicPatternPart' && e.name === 'Beat' && e.start.beats === 4 && e.lengthBeats === 4));
  assert.ok(tr.events.some((e) => e.type === 'MusicPart'), 'the old part is still there');
});

test('readPatterns lists every pattern part of every instrument track, and none on a song without them', () => {
  assert.deepEqual(readPatterns(probe()).tracks, []);
  assert.deepEqual(readPatterns(probe(), { track: TRACK }).tracks, [{ track: TRACK, patterns: [] }]);
  const { buffer } = patternEdit(probe(), BEAT);
  const r = readPatterns(buffer);
  assert.equal(r.tracks[0].patterns.length, 1);
  const v = r.tracks[0].patterns[0];
  assert.equal(v.activeVariation, 1, 'without active the first variation plays');
  assert.equal(v.variations[0].lengthBeats, 4);
});

test('editing a part keeps variation ids, keeps steps it is not given, and sets length, active and new variations', () => {
  const made = patternEdit(probe(), BEAT);
  const before = parsePatternBank(text(made.buffer, made.created.entry));
  const r = patternEdit(made.buffer, {
    track: TRACK,
    part: 1,
    variations: [{}, { notes: [{ step: 2, pitch: 40 }] }, { title: 'Half', steps: 8, step_length: 0.5 }],
    active: 'Half',
    length: 16,
  });
  const bank = parsePatternBank(text(r.buffer, made.created.entry));
  assert.equal(bank[0].attrs.id, before[0].attrs.id);
  assert.equal(bank[1].attrs.id, before[1].attrs.id);
  assert.deepEqual(bank[0].steps, before[0].steps, 'variation 1 untouched');
  assert.equal(bank[1].attrs.title, 'Fill', 'the title stays when not given');
  assert.deepEqual(bank[1].steps.map((s) => [s.start, s.pitch]), [['1', '40']]);
  assert.deepEqual([bank[2].attrs.stepCount, bank[2].attrs.stepLength, bank[2].attrs.title, bank[2].steps.length], ['8', '0.5', 'Half', 0]);
  const ev = /<MusicPatternPart\b[^>]*\/>/.exec(text(r.buffer, 'Song/song.xml'))[0];
  assert.match(ev, / length="16"/);
  assert.match(ev, new RegExp(`activePatternID="\\${bank[2].attrs.id.slice(0, -1)}\\}"`));
  assert.equal(r.readBack[0].activeVariation, 3);
  // Back to the first variation: the attribute goes, as Studio One leaves it out.
  const back = patternEdit(r.buffer, { track: TRACK, active: 1 });
  assert.doesNotMatch(/<MusicPatternPart\b[^>]*\/>/.exec(text(back.buffer, 'Song/song.xml'))[0], /activePatternID/);
});

test('removing the active variation points the part back at the first', () => {
  const made = patternEdit(probe(), { ...BEAT, active: 2 });
  const r = patternEdit(made.buffer, { track: TRACK, variations: [{}] });
  assert.equal(r.readBack[0].activeVariation, 1);
  assert.equal(r.readBack[0].variations.length, 1);
});

test('steps / step_length / melodic at the top apply to every variation; shrinking past a note is refused', () => {
  const made = patternEdit(probe(), BEAT);
  const r = patternEdit(made.buffer, { track: TRACK, steps: 32, melodic: true });
  assert.deepEqual(r.readBack[0].variations.map((v) => [v.steps, v.melodic, v.lengthBeats]), [[32, true, 8], [32, true, 8]]);
  assert.throws(() => patternEdit(made.buffer, { track: TRACK, steps: 8 }), /notes on step\(s\) 9, 13, past the new 8 steps/);
});

test('bad requests are refused before anything is written', () => {
  const made = patternEdit(probe(), BEAT);
  assert.throws(() => patternEdit(probe(), { track: TRACK, variations: [{}] }), /has no pattern parts; pass create/);
  assert.throws(() => patternEdit(probe(), { track: 'nope', create: { at: 0 } }), /no track named nope; instrument tracks: ccprobe CH1/);
  assert.throws(() => patternEdit(probe(), { track: TRACK, create: {} }), /give create.at/);
  assert.throws(() => patternEdit(probe(), { track: TRACK, create: { at: 0 }, variations: [{ notes: [{ step: 17, pitch: 36 }] }] }), /step is 1-16/);
  assert.throws(() => patternEdit(probe(), { track: TRACK, create: { at: 0 }, variations: [{ notes: [{ step: 1, pitch: 36 }, { step: 1, pitch: 36 }] }] }), /step 1 already has pitch 36/);
  assert.throws(() => patternEdit(probe(), { track: TRACK, create: { at: 0 }, variations: [{ notes: [{ step: 1, pitch: 36, velocity: 0 }] }] }), /velocity is 1-127/);
  assert.throws(() => patternEdit(probe(), { track: TRACK, create: { at: 0 }, steps: 0 }), /steps is a whole number/);
  assert.throws(() => patternEdit(probe(), { track: TRACK, create: { at: 0 }, variations: [] }), /at least one variation/);
  assert.throws(() => patternEdit(made.buffer, { track: TRACK }), /give variations, steps/);
  assert.throws(() => patternEdit(made.buffer, { track: TRACK, part: 2, length: 4 }), /part must be 1 to 1/);
  assert.throws(() => patternEdit(made.buffer, { track: TRACK, active: 'Nope' }), /active is a variation number 1-2 or a title/);
  assert.throws(() => patternEdit(made.buffer, { track: TRACK, part: 1, create: { at: 0 } }), /not both/);
});

test('a second pattern on the track gets its own file; parts are numbered in time order', () => {
  const one = patternEdit(probe(), BEAT);
  const two = patternEdit(one.buffer, { track: TRACK, create: { at: 0, name: 'Intro' } });
  assert.match(two.created.entry, /Intro\(2\)\.pattern$/);
  const r = readPatterns(two.buffer, { track: TRACK }).tracks[0].patterns;
  assert.deepEqual(r.map((p) => [p.part, p.name, p.start.beats]), [[1, 'Intro', 0], [2, 'Beat', 4]]);
  assert.deepEqual(r[0].variations[0].notes, [], 'a new pattern with no notes given is empty');
  assert.throws(() => patternEdit(two.buffer, { track: TRACK, length: 4 }), /2 pattern parts; give part/);
  const both = patternEdits(probe(), [BEAT, { track: TRACK, create: { at: 0, name: 'Intro' } }]);
  assert.equal(both.patterns.length, 2);
});

test('filePatternEdit writes the song and keeps a backup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pattern-'));
  const path = join(dir, 'ccprobe.song');
  copyFileSync(PROBE, path);
  const r = filePatternEdit(path, [BEAT]);
  assert.ok(existsSync(r.backup));
  assert.ok(readFileSync(r.backup).equals(probe()));
  assert.equal(readPatterns(readFileSync(path)).tracks[0].patterns[0].name, 'Beat');
});
