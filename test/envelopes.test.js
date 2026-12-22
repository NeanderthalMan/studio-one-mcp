// Envelope points in a saved song: read, move, delete and thin (so-hhn.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { unzipSync, zipSync } from 'fflate';
import { readEnvelopePoints, envelopeEdit, fileEnvelopeEdit, thinIndices } from '../src/envelopes.js';
import { decodeUbjson, spansAt } from '../src/ubjson.js';
import { readSong } from '../src/song.js';
import { fixture, encodeUbjson } from './helpers/fixtures.js';

// A volume envelope exactly as Studio One 5.5.2 saved it after a Write-mode pass
// (five points: the first at 0 with no start, value float32 in a float64).
const REAL = Buffer.from(
  '7b69066576656e74735b7b690576616c7565443fd43d34000000007d7b6905737461727444401273b517e20000690576616c7565443fcd7a6c200000007d7b6905737461727444401feb1e64f10000690576616c7565443fc47632400000007d7b69057374617274444020495809150000690576616c7565443fc47632400000007d7b69057374617274444020afbe6f7b6666690576616c7565443fd43d34000000007d5d7d',
  'hex',
);
const RAMP = encodeUbjson({ bipolar: 1, events: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((b) => (b ? { start: b + 0.5, value: 0.5 + b * 0.05 } : { value: 0.5 })) });

// The fixture song (120 bpm for 8 bars, then 60 bpm) with Vox/Volume as REAL and
// Vox/Pan as a straight ramp, bipolar.
function songWith(files = { 'Envelopes/Vox/Volume.envelopex': REAL, 'Envelopes/Vox/Pan.envelopex': RAMP }) {
  const path = fixture();
  const entries = unzipSync(readFileSync(path));
  for (const [k, v] of Object.entries(files)) entries[k] = new Uint8Array(v);
  writeFileSync(path, zipSync(entries));
  return path;
}
const envOf = (buf, name) => Buffer.from(unzipSync(new Uint8Array(buf))[name]);

test('read: every point with its beat, bar, seconds and value, as stored', () => {
  const path = songWith();
  const { envelopes } = readEnvelopePoints(readFileSync(path), {}, { path });
  assert.deepEqual(envelopes.map((e) => [e.channel, e.parameter, e.bipolar, e.points.length]).sort(), [['Vox', 'Pan', true, 9], ['Vox', 'Volume', false, 5]]);
  const vol = envelopes.find((e) => e.parameter === 'Volume');
  assert.deepEqual(vol.points[0], { index: 1, beat: 0, bar: '1.1', seconds: 0, value: 0.316236 });
  assert.equal(vol.points[1].beat, 4.613);
  assert.equal(vol.points[1].bar, '2.1.613');
  const one = readEnvelopePoints(readFileSync(path), { channel: 'vox', parameter: 'volume' }, { path });
  assert.equal(one.envelopes.length, 1);
  assert.throws(() => readEnvelopePoints(readFileSync(path), { channel: 'Gtr' }, { path }), /no envelopes for a channel named Gtr; channels with envelopes: Vox/);
});

test('move: shift points in time, only the start bytes of a moved point change', () => {
  const path = songWith();
  const before = readFileSync(path);
  const r = envelopeEdit(before, { channel: 'Vox', parameter: 'Volume', action: 'move', points: [4, 5], shift: 1 }, { path });
  assert.equal(r.moved, 2);
  assert.deepEqual(r.points.map((p) => p.beat), [0, 4.613, 7.9796, 9.1432, 9.3432]);
  const out = envOf(r.buffer, 'Envelopes/Vox/Volume.envelopex');
  // Points 1-3 and the envelope around them are Studio One's bytes, unchanged.
  const items = (b) => spansAt(b, spansAt(b, 0).entries.find((e) => e.key === 'events').start).items;
  const fourth = items(REAL)[3].start;
  assert.equal(items(out)[3].start, fourth);
  assert.ok(out.subarray(0, fourth).equals(REAL.subarray(0, fourth)));
  // Point 4's value bytes are its own; only its start double changed.
  const [a, b] = [items(REAL)[3], items(out)[3]];
  assert.ok(out.subarray(b.end - 11, b.end).equals(REAL.subarray(a.end - 11, a.end)));
  assert.equal(out.length, REAL.length, 'a moved point keeps its byte layout');
  const back = decodeUbjson(out).events;
  assert.equal(back[3].value, decodeUbjson(REAL).events[3].value, 'value untouched');
  // The other envelope is byte for byte what it was.
  assert.ok(envOf(r.buffer, 'Envelopes/Vox/Pan.envelopex').equals(RAMP));
});

test('move: values, a point moved to 0 loses its start, positions by range', () => {
  const path = songWith();
  const buf = readFileSync(path);
  const v = envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'move', from: '2', to: 4, value: 0.25 }, { path });
  // from bar 2 (beat 4) to 4 seconds (beat 8, at 120 bpm): points 2 and 3.
  assert.deepEqual(v.points.map((p) => p.value), [0.316236, 0.25, 0.25, 0.159857, 0.316236]);
  const by = envelopeEdit(buf, { channel: 'Vox', parameter: 'Pan', action: 'move', points: [9], value_by: 0.5 }, { path });
  assert.equal(by.points[8].value, 1);
  assert.match(by.clamped, /1 value/);
  // A first point that sits at 0 and is moved later gains a start key; moved
  // back to 0 it loses it, as Studio One writes it.
  const later = envelopeEdit(buf, { channel: 'Vox', parameter: 'Pan', action: 'move', points: [1], shift: 1 }, { path });
  assert.equal(decodeUbjson(envOf(later.buffer, 'Envelopes/Vox/Pan.envelopex')).events[0].start, 1);
  const back = envelopeEdit(later.buffer, { channel: 'Vox', parameter: 'Pan', action: 'move', points: [1], shift: -1 }, { path });
  assert.ok(envOf(back.buffer, 'Envelopes/Vox/Pan.envelopex').equals(RAMP), 'round trip to the original bytes');
});

test('move: refuses to cross a neighbour or go before the song start', () => {
  const path = songWith();
  const buf = readFileSync(path);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'move', points: [2], shift: 4 }, { path }), /point 3 before point 2|point 2 .*point 3|keeps points in time order/);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'move', points: [1, 2, 3, 4, 5], shift: -1 }, { path }), /before the start of the song/);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'move', points: [2] }, { path }), /move needs shift/);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'move', points: [7], shift: 1 }, { path }), /no point 7: the envelope has 5/);
});

test('delete: by index and by range; the rest stays byte for byte', () => {
  const path = songWith();
  const buf = readFileSync(path);
  const r = envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'delete', points: [4, 5] }, { path });
  assert.deepEqual([r.before, r.after, r.deleted], [5, 3, 2]);
  const out = envOf(r.buffer, 'Envelopes/Vox/Volume.envelopex');
  const orig = decodeUbjson(REAL).events;
  assert.deepEqual(decodeUbjson(out).events, orig.slice(0, 3));
  // Deleting the last two points removes exactly their bytes.
  const tail = REAL.length - out.length;
  assert.ok(out.subarray(0, out.length - 2).equals(REAL.subarray(0, REAL.length - tail - 2)));
  const range = envelopeEdit(buf, { channel: 'Vox', parameter: 'Pan', action: 'delete', from: '2', to: '3' }, { path });
  assert.deepEqual(range.points.map((p) => p.beat), [0, 1.5, 2.5, 3.5, 8.5]);
  assert.equal(decodeUbjson(envOf(range.buffer, 'Envelopes/Vox/Pan.envelopex')).bipolar, 1, 'bipolar kept');
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Pan', action: 'delete', from: 100 }, { path }), /no point of Vox\/Pan is in that range/);
});

test('thin: points on a straight line go, corners stay', () => {
  const path = songWith();
  const buf = readFileSync(path);
  // Pan from point 2 on is one straight line: only its ends survive.
  const r = envelopeEdit(buf, { channel: 'Vox', parameter: 'Pan', action: 'thin', points: [2, 3, 4, 5, 6, 7, 8, 9] }, { path });
  assert.deepEqual([r.before, r.after, r.removed], [9, 3, 6]);
  assert.deepEqual(r.points.map((p) => p.beat), [0, 1.5, 8.5]);
  // Studio One's own pass: point 2 sits 0.0044 off the line from point 1 to 3,
  // so the default tolerance (0.005) drops it and keeps the corners.
  const v = envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'thin' }, { path });
  assert.deepEqual([v.removed, v.points.map((p) => p.beat)], [1, [0, 7.9796, 8.1432, 8.3432]]);
  // A tighter tolerance keeps everything, and the file is Studio One's bytes still.
  const tight = envelopeEdit(buf, { channel: 'Vox', parameter: 'Volume', action: 'thin', tolerance: 0.001 }, { path });
  assert.equal(tight.removed, 0);
  assert.ok(envOf(tight.buffer, 'Envelopes/Vox/Volume.envelopex').equals(REAL));
});

test('thinIndices: Ramer-Douglas-Peucker by vertical distance, steps kept', () => {
  const pts = [[0, 0], [1, 0.1], [2, 0.2], [3, 0.2], [3, 0.8], [4, 0.8]].map(([beat, value]) => ({ beat, value }));
  assert.deepEqual(thinIndices(pts, 0.001), [0, 2, 3, 4, 5]);
  assert.deepEqual(thinIndices(pts.slice(0, 2), 1), [0, 1]);
  // A noisy line within tolerance collapses to its ends.
  const noisy = Array.from({ length: 20 }, (_, i) => ({ beat: i, value: i / 20 + (i % 2 ? 0.002 : -0.002) }));
  assert.deepEqual(thinIndices(noisy, 0.01), [0, 19]);
});

test('file edit: writes the song, keeps a backup, song_read sees it', () => {
  const path = songWith();
  const r = fileEnvelopeEdit(path, { channel: 'Vox', parameter: 'Volume', action: 'delete', points: [2] });
  assert.ok(existsSync(r.backup));
  assert.match(r.backup, /before-envelope\.song\.bak$/);
  assert.equal(readSong(path).automation.find((a) => a.parameter === 'Volume').points.length, 4);
  assert.equal(readSong(r.backup).automation.find((a) => a.parameter === 'Volume').points.length, 5);
});

test('bad requests name what there is', () => {
  const path = songWith();
  const buf = readFileSync(path);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', action: 'thin' }, { path }), /give a parameter: (Pan, Volume|Volume, Pan)/);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Mute', action: 'thin' }, { path }), /Vox has no Mute envelope/);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Pan', action: 'stretch' }, { path }), /action must be move, delete or thin/);
  assert.throws(() => envelopeEdit(buf, { channel: 'Vox', parameter: 'Pan', action: 'delete', points: [1], from: 0 }, { path }), /not both/);
  const empty = songWith({ 'Envelopes/Vox/Volume.envelopex': Buffer.from('7b690762697 06f6c617269016906657665 6e74735b5d7d'.replace(/ /g, ''), 'hex') });
  assert.throws(() => envelopeEdit(readFileSync(empty), { channel: 'Vox', parameter: 'Volume', action: 'thin' }, { path: empty }), /has no points to thin/);
});
