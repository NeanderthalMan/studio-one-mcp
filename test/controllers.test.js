// MIDI controllers and pitch bend in instrument parts (so-23qmu). ccprobe.song
// is what Studio One 5.5.2 saved from test/fixtures/ccprobe.mid: one 4-beat
// note with CC1 stepping 0, 40, 80, 127 at beats 0..3, CC11 30 then 110 at beat
// 2, sustain on 0..3, and pitch bend 0, 8192, 16383, 4096 at beats 0..3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync, zipSync } from 'fflate';
import { decodeUbjson, encodeUbjson, spansAt } from '../src/ubjson.js';
import { readControllers, controllerEdit, fileControllerEdit, songControllers, toRaw, fromRaw } from '../src/controllers.js';
import { readSong } from '../src/song.js';
import { fixture, encodeUbjson as fixtureEncode } from './helpers/fixtures.js';

const PROBE = new URL('./fixtures/ccprobe.song', import.meta.url).pathname;
const PART = 'Performances/ccprobe CH1/ccprobe CH1(0).musicx';
const probe = () => readFileSync(PROBE);
const musicx = (buf, entry = PART) => Buffer.from(unzipSync(new Uint8Array(buf))[entry]);
const lane = (r, name, part = 0) => r.parts[part].lanes.find((l) => l.lane === name);
const FLOATS = new Set(['start', 'value', 'length', 'velocity']);

test('encodeUbjson writes the probe musicx back byte for byte', () => {
  const b = musicx(probe());
  assert.ok(encodeUbjson(decodeUbjson(b), { floatKeys: FLOATS }).equals(b));
  // and the spans cover the file: top-level keys in Studio One's order
  const top = spansAt(b, 0);
  assert.deepEqual(top.entries.map((e) => e.key), ['timeFormat', 'events', 'envelopes']);
  assert.equal(top.close, b.length - 1);
  const lanes = spansAt(b, top.entries[2].start).items;
  assert.equal(lanes.length, 4);
  assert.deepEqual(lanes.map((it) => decodeUbjson(b.subarray(it.start, it.end)).identity), ['Control/1', 'Control/11', 'Control/64', 'Control/128']);
});

test('value scales: CC v/127 and 14-bit bend/16383, as float32, as Studio One stores them', () => {
  assert.equal(toRaw(1, 40), 0.31496062874794006);
  assert.equal(toRaw(11, 110), 0.8661417365074158);
  assert.equal(toRaw(128, 0, 2), 0.500030517578125);
  assert.equal(toRaw(128, -1, 2), 0.2500152587890625);
  assert.equal(toRaw(128, 2, 2), 1);
  assert.equal(toRaw(128, -2, 2), 0);
  assert.equal(fromRaw(128, 0.5, 2), 0, 'the reset point reads as 0, not -0.0001');
  assert.equal(fromRaw(1, 0.31496062874794006), 40);
});

test('readControllers reads the probe lanes at song positions', () => {
  const r = readControllers(probe(), { track: 'ccprobe' });
  assert.equal(r.track, 'ccprobe CH1');
  assert.equal(r.parts[0].notes, 1);
  assert.deepEqual(r.parts[0].lanes.map((l) => l.lane), ['cc1', 'cc11', 'cc64', 'pitchbend']);
  assert.deepEqual(lane(r, 'cc1').points.map((p) => [p.beats, p.value]), [[0, 0], [1, 0], [1, 40], [2, 40], [2, 80], [3, 80], [3, 127]]);
  assert.deepEqual(lane(r, 'cc11').points.map((p) => p.value), [30, 30, 110]);
  assert.deepEqual(lane(r, 'pitchbend').points.map((p) => p.value), [0, -2, -2, 0, 0, 2, 2, -1]);
  assert.equal(lane(r, 'cc1').title, 'Modulation');
  assert.equal(lane(r, 'pitchbend').points[1].bar, 1);
});

test('the song reader no longer drops a note at clip beat 0 (Studio One leaves start out)', () => {
  const s = readSong(PROBE);
  assert.equal(s.tracks[0].events[0].notes.length, 1);
  assert.equal(s.tracks[0].events[0].notes[0].pitch, 60);
});

test('controllerEdit: a swell on a new CC7 lane, notes and other lanes byte-identical', () => {
  const before = musicx(probe());
  const { buffer, parts, readBack } = controllerEdit(probe(), { track: 'ccprobe', shapes: [{ shape: 'ramp', controller: 7, from: 20, to: 100, start: '1.1', end: '1.3' }] });
  const after = musicx(buffer);
  assert.equal(parts[0].lanes[0].lane, 'cc7');
  assert.equal(parts[0].lanes[0].newLane, true);
  const d = decodeUbjson(after);
  assert.deepEqual(d.events, decodeUbjson(before).events);
  assert.deepEqual(d.envelopes.map((e) => e.identity), ['Control/1', 'Control/7', 'Control/11', 'Control/64', 'Control/128'], 'in controller order');
  // every untouched lane is the same bytes
  const raw = (b) => spansAt(b, spansAt(b, 0).entries[2].start).items.map((it) => b.subarray(it.start, it.end).toString('hex'));
  const [old, now] = [raw(before), raw(after)];
  assert.deepEqual([now[0], now[2], now[3], now[4]], old);
  // the note bytes too
  const ev = (b) => { const e = spansAt(b, 0).entries[1]; return b.subarray(e.start, e.end).toString('hex'); };
  assert.equal(ev(after), ev(before));
  const r = readControllers(buffer, { track: 'ccprobe' });
  const cc7 = lane(r, 'cc7');
  assert.equal(cc7.title, 'Volume');
  assert.equal(cc7.points[0].value, 20);
  assert.equal(cc7.points.at(-1).value, 100);
  assert.equal(cc7.points.at(-1).beats, 2);
  assert.deepEqual(readBack[0].lanes.find((l) => l.lane === 'cc7'), { lane: 'cc7', points: cc7.points.length });
  // a whole-beat start is still float64, and a 0 start is left out, as Studio One does
  assert.ok(d.envelopes[1].events.every((e) => e.start === undefined || e.start > 0));
});

test('controllerEdit merges into an existing lane: the span it covers is replaced, steps outside kept', () => {
  const { buffer, parts } = controllerEdit(probe(), { track: 'ccprobe', shapes: [{ shape: 'points', controller: 1, points: [{ at: '1.2.3', value: 64 }, { at: '1.3', value: 70 }] }] });
  assert.deepEqual(parts[0].lanes[0], { lane: 'cc1', title: 'Modulation', written: 2, before: 7, after: 7 });
  const pts = lane(readControllers(buffer, { track: 'ccprobe' }), 'cc1').points.map((p) => [p.beats, p.value]);
  // the two points at beat 2 (40 -> 80) were inside 1.5..2 and went; the step at 1 and 3 stayed
  assert.deepEqual(pts, [[0, 0], [1, 0], [1, 40], [1.5, 64], [2, 70], [3, 80], [3, 127]]);
});

test('scoop and fall write pitch bend round the notes, in semitones over the bend range', () => {
  const { buffer } = controllerEdit(probe(), {
    track: 'ccprobe CH1',
    bend_range: 12,
    shapes: [{ shape: 'scoop', semitones: 1, beats: 0.5 }, { shape: 'fall', semitones: 3, beats: 1 }],
    clear: ['pitchbend'],
  });
  const pb = lane(readControllers(buffer, { track: 'ccprobe', bend_range: 12 }), 'pitchbend').points.map((p) => [p.beats, p.value]);
  assert.ok(pb[0][0] <= 0 && pb[0][1] === 0, 'a new pitch-bend lane starts with the reset point, a hair before the part');
  const m = decodeUbjson(musicx(buffer));
  assert.deepEqual(m.envelopes.at(-1).events[0], { start: -0.0005, value: 0.5 });
  assert.deepEqual([m.envelopes.at(-1).bipolar, m.envelopes.at(-1).autoreset], [1, 1]);
  assert.deepEqual(pb.slice(1, 3), [[0, 0], [0, -1]], 'the scoop steps down at the note start');
  assert.ok(pb.some(([b, v]) => b === 0.5 && v === 0), 'and is back in tune half a beat in');
  assert.deepEqual(pb.at(-1), [4, -3], 'the fall bottoms out at the note end (its reset lies past the part and is dropped)');
});

test('vibrato on CC1 only covers held notes; clear removes a lane', () => {
  const { buffer, parts } = controllerEdit(probe(), { track: 'ccprobe', shapes: [{ shape: 'vibrato', min_length: 2, delay: 1, rate: 1, depth: 30 }], clear: [11] });
  assert.deepEqual(parts[0].lanes.find((l) => l.lane === 'cc11'), { lane: 'cc11', cleared: 3 });
  const r = readControllers(buffer, { track: 'ccprobe' });
  assert.equal(lane(r, 'cc11'), undefined);
  const cc1 = lane(r, 'cc1').points;
  assert.ok(cc1.filter((p) => p.beats > 1).every((p) => p.value <= 30), 'the vibrato replaced the old steps after the delay');
  assert.ok(Math.max(...cc1.filter((p) => p.beats > 1).map((p) => p.value)) > 25);
  assert.throws(() => controllerEdit(probe(), { track: 'ccprobe', shapes: [{ shape: 'vibrato', min_length: 8 }] }), /nothing to write/);
});

test('a part with an offset, and a musicx with no envelopes yet', () => {
  // Keys shows clip beats 4..12 at song beat 4, so song beat 6 is clip beat 6.
  const path = fixture({ extras: true });
  const buf = readFileSync(path);
  const { buffer } = controllerEdit(buf, { track: 'Keys', shapes: [{ shape: 'points', controller: 11, points: [{ at: '2.3', value: 100 }] }] });
  const m = decodeUbjson(musicx(buffer, 'Performances/Keys/Keys(0).musicx'));
  assert.deepEqual(m.envelopes[0].events, [{ start: 6, value: Math.fround(100 / 127) }]);
  assert.deepEqual(lane(readControllers(buffer, { track: 'Keys' }), 'cc11').points[0].beats, 6);
  assert.throws(() => controllerEdit(buf, { track: 'Keys', shapes: [{ shape: 'points', controller: 11, points: [{ at: '9', value: 1 }] }] }), /nothing to write/, 'bar 9 is past the part');

  // no envelopes key at all: one is added at the end
  const bare = Buffer.from(fixtureEncode({ timeFormat: 2, events: [{ pitch: 60, noteId: 1, length: 1, velocity: 0.5 }] }));
  const { buffer: b2 } = controllerEdit(replaceEntry(buf, 'Performances/Keys/Keys(0).musicx', bare), { track: 'Keys', shapes: [{ shape: 'points', controller: 64, points: [{ at: '2', value: 127 }] }] });
  const m2 = decodeUbjson(musicx(b2, 'Performances/Keys/Keys(0).musicx'));
  assert.deepEqual(Object.keys(m2), ['timeFormat', 'events', 'envelopes']);
  assert.equal(m2.envelopes[0].identity, 'Control/64');
  assert.equal(m2.envelopes[0].stepcount, 128);
  assert.deepEqual(m2.envelopes[0].events, [{ start: -0.0005, value: 0 }, { start: 4, value: 1 }]);
});

test('requests that make no sense are refused before anything is written', () => {
  assert.throws(() => controllerEdit(probe(), { track: 'ccprobe' }), /give shapes/);
  assert.throws(() => controllerEdit(probe(), { track: 'Nope', shapes: [{ shape: 'ramp', controller: 1, from: 0, to: 1, start: '1', end: '2' }] }), /no instrument track named Nope/);
  assert.throws(() => controllerEdit(probe(), { track: 'ccprobe', part: 2, shapes: [{ shape: 'scoop' }] }), /part must be 1 to 1/);
  assert.throws(() => controllerEdit(probe(), { track: 'ccprobe', shapes: [{ shape: 'ramp', controller: 300, from: 0, to: 1, start: '1', end: '2' }] }), /CC number/);
  assert.throws(() => controllerEdit(probe(), { track: 'ccprobe', shapes: [{ shape: 'ramp', controller: 1, from: 0, to: 1 }] }), /ramp needs start and end/);
  assert.throws(() => controllerEdit(probe(), { track: 'ccprobe', bend_range: 0, shapes: [{ shape: 'scoop' }] }), /bend_range/);
});

test('fileControllerEdit writes the song and keeps a backup; songControllers reads it', () => {
  const dir = mkdtempSync(join(tmpdir(), 's1mcp-cc-'));
  const path = join(dir, 'ccprobe.song');
  copyFileSync(PROBE, path);
  const r = fileControllerEdit(path, { track: 'ccprobe', shapes: [{ shape: 'ramp', controller: 11, from: 0, to: 127, start: '1.1', end: '1.2' }] });
  assert.equal(r.backup, join(dir, 'ccprobe before-controllers.song.bak'));
  assert.ok(existsSync(r.backup));
  assert.ok(readFileSync(r.backup).equals(readFileSync(PROBE)));
  const read = songControllers(path, { track: 'ccprobe' });
  assert.equal(lane(read, 'cc11').points[0].value, 0);
  // the rest of the song still reads
  assert.equal(readSong(path).tracks[0].events[0].notes.length, 1);
});

function replaceEntry(buf, entry, bytes) {
  const files = unzipSync(new Uint8Array(buf));
  files[entry] = new Uint8Array(bytes);
  return Buffer.from(zipSync(files));
}
