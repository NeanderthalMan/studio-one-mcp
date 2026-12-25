// Notes and controllers written into a part's musicx in a saved song (so-5nm.3,
// ported from studio-one-file's editing.py; their test_editing.py cases are the
// model for the add/delete/update ones). The fixture's Keys part shows clip
// beats 4..12 at song beat 4 (bar 2), at 120 bpm: song beat b is clip beat b.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync } from 'fflate';
import { decodeUbjson, spansAt } from '../src/ubjson.js';
import { readPartNotes, noteEdit, fileNoteEdit, encodeNote, velocityToRaw, velocityFromRaw } from '../src/notefile.js';
import { controllerEdit, readControllers } from '../src/controllers.js';
import { fixture } from './helpers/fixtures.js';

const KEYS = 'Performances/Keys/Keys(0).musicx';
const PROBE = new URL('./fixtures/ccprobe.song', import.meta.url).pathname;
const PROBE_PART = 'Performances/ccprobe CH1/ccprobe CH1(0).musicx';
const keys = () => readFileSync(fixture({ extras: true }));
const musicx = (buf, entry = KEYS) => Buffer.from(unzipSync(new Uint8Array(buf))[entry]);
const events = (buf, entry) => decodeUbjson(musicx(buf, entry)).events;

test('encodeNote writes the probe note byte for byte (start left out at 0, Studio One key order)', () => {
  const b = musicx(readFileSync(PROBE), PROBE_PART);
  const top = spansAt(b, 0);
  const item = spansAt(b, top.entries.find((e) => e.key === 'events').start).items[0];
  const raw = b.subarray(item.start, item.end);
  assert.ok(encodeNote(decodeUbjson(raw)).equals(raw));
  assert.equal(velocityToRaw(100), decodeUbjson(raw).velocity, '100 is stored as the float32 of 100/127');
  assert.equal(velocityFromRaw(decodeUbjson(raw).velocity), 100);
});

test('readPartNotes lists the notes inside the part with ids and song positions', () => {
  const r = readPartNotes(keys(), { track: 'Keys' });
  assert.equal(r.track, 'Keys');
  const [p] = r.parts;
  assert.deepEqual(p.notes.map((n) => [n.id, n.pitch, n.velocity, n.start.beats, n.lengthBeats]), [[1, 60, 102, 4.5, 0.5], [2, 64, 127, 6, 1]]);
  assert.equal(p.outsidePart, 1, 'the note after the part end is counted, not listed');
});

test('noteEdit adds a note with the next id, sorted by start, the others kept byte for byte', () => {
  const before = keys();
  const { buffer, parts, readBack } = noteEdit(before, { track: 'Keys', add: [{ at: '2.2', pitch: 62, length: 0.25, velocity: 90 }] });
  assert.deepEqual(parts[0].added, [4]);
  const ev = events(buffer, KEYS);
  assert.deepEqual(ev.map((e) => e.noteId), [1, 4, 2, 3], 'beat 5 lands between 4.5 and 6');
  assert.deepEqual(ev[1], { start: 5, pitch: 62, noteId: 4, length: 0.25, velocity: Math.fround(90 / 127) });
  // the untouched notes are the very bytes they were
  const oldB = musicx(before);
  const newB = musicx(buffer);
  const span = (b, i) => { const s = spansAt(b, spansAt(b, 0).entries.find((e) => e.key === 'events').start).items[i]; return b.subarray(s.start, s.end); };
  assert.ok(span(newB, 0).equals(span(oldB, 0)));
  assert.ok(span(newB, 2).equals(span(oldB, 1)));
  assert.ok(span(newB, 3).equals(span(oldB, 2)));
  assert.equal(readBack[0].notes.find((n) => n.id === 4).velocity, 90);
});

test('noteEdit deletes by id and updates fields, re-sorting on a move', () => {
  const { buffer, parts } = noteEdit(keys(), { track: 'Keys', delete: [1], update: [{ id: 2, at: '2.1', velocity: 64, pitch: 65 }] });
  assert.deepEqual(parts[0].deleted, [1]);
  assert.deepEqual(parts[0].updated, [2]);
  const ev = events(buffer, KEYS);
  assert.deepEqual(ev.map((e) => [e.noteId, e.pitch, e.start, e.length]), [[2, 65, 4, 1], [3, 67, 12.5, 0.5]]);
  assert.equal(velocityFromRaw(ev[0].velocity), 64);
  // the envelopes key is still there, unchanged
  assert.deepEqual(decodeUbjson(musicx(buffer)).envelopes, []);
});

test('noteEdit refuses bad requests before writing anything', () => {
  const buf = keys();
  assert.throws(() => noteEdit(buf, { track: 'Keys' }), /give notes to add/);
  assert.throws(() => noteEdit(buf, { track: 'Keys', delete: [9] }), /no note with id 9/);
  assert.throws(() => noteEdit(buf, { track: 'Keys', add: [{ at: '9', pitch: 60, length: 1 }] }), /no part of this track covers|outside part/);
  assert.throws(() => noteEdit(buf, { track: 'Keys', add: [{ at: '2', pitch: 200, length: 1 }] }), /pitch/);
  assert.throws(() => noteEdit(buf, { track: 'Keys', add: [{ at: '2', pitch: 60, length: 0 }] }), /length/);
  assert.throws(() => noteEdit(buf, { track: 'Keys', update: [{ id: 1 }] }), /give at, pitch/);
  assert.throws(() => noteEdit(buf, { track: 'Keys', delete: [1], update: [{ id: 1, pitch: 61 }] }), /both deleted and updated/);
  assert.throws(() => noteEdit(buf, { track: 'Nope', delete: [1] }), /no instrument track named Nope/);
});

test('fileNoteEdit writes the song and keeps a before-notes backup', () => {
  const path = fixture({ extras: true });
  const r = fileNoteEdit(path, { track: 'Keys', add: [{ at: 3, pitch: 72, length: 2 }] });
  assert.match(r.backup, /before-notes\.song\.bak$/);
  assert.ok(existsSync(r.backup));
  assert.equal(events(readFileSync(r.backup), KEYS).length, 3);
  const after = readPartNotes(readFileSync(path), { track: 'Keys' }).parts[0].notes;
  assert.deepEqual(after.map((n) => [n.id, n.pitch, n.start.beats, n.velocity]), [[1, 60, 4.5, 102], [2, 64, 6, 127], [4, 72, 6, 100]]);
});

test('noteEdit numbers notes without noteId (Studio One 4 songs) in file order and keeps them id-less', async () => {
  const { writeSong, encodeUbjson } = await import('./helpers/fixtures.js');
  const { zipSync } = await import('fflate');
  const files = unzipSync(new Uint8Array(keys()));
  files[KEYS] = encodeUbjson({ timeFormat: 2, events: [{ start: 4.5, pitch: 60, length: 0.5, velocity: 0.8 }, { start: 6, pitch: 64, length: 1, velocity: 1 }], envelopes: [] });
  const buf = Buffer.from(zipSync(files));
  assert.deepEqual(readPartNotes(buf, { track: 'Keys' }).parts[0].notes.map((n) => n.id), [1, 2]);
  const { buffer } = noteEdit(buf, { track: 'Keys', delete: [1], add: [{ at: '2.4', pitch: 70, length: 1 }] });
  const ev = events(buffer, KEYS);
  assert.deepEqual(ev.map((e) => [e.pitch, e.noteId]), [[64, undefined], [70, 3]]);
  void writeSong;
});

test('controllerEdit remove deletes the points of a stretch and leaves the rest', () => {
  const buf = readFileSync(PROBE);
  // cc1 steps 0, 40, 80, 127 at beats 0..3: points at 0, 1, 1, 2, 2, 3, 3
  const { buffer, parts } = controllerEdit(buf, { track: 'ccprobe', remove: [{ controller: 1, from: '1.2', to: '1.3' }] });
  assert.equal(parts[0].lanes[0].removed, 4);
  const cc1 = readControllers(buffer, { track: 'ccprobe' }).parts[0].lanes.find((l) => l.lane === 'cc1');
  assert.deepEqual(cc1.points.map((p) => [p.beats, p.value]), [[0, 0], [3, 80], [3, 127]]);
  // other lanes untouched
  const before = decodeUbjson(musicx(buf, PROBE_PART));
  const after = decodeUbjson(musicx(buffer, PROBE_PART));
  assert.deepEqual(after.envelopes.slice(1), before.envelopes.slice(1));
  assert.deepEqual(after.events, before.events);
});

test('controllerEdit remove then points updates a stretch; remove with no ends empties the lane', () => {
  const buf = readFileSync(PROBE);
  const upd = controllerEdit(buf, { track: 'ccprobe', remove: [{ controller: 11 }], shapes: [{ shape: 'points', controller: 11, points: [{ at: '1.1', value: 5 }, { at: '1.4', value: 99 }] }] });
  const cc11 = readControllers(upd.buffer, { track: 'ccprobe' }).parts[0].lanes.find((l) => l.lane === 'cc11');
  assert.deepEqual(cc11.points.map((p) => [p.beats, p.value]), [[0, 5], [3, 99]]);
  const empty = controllerEdit(buf, { track: 'ccprobe', remove: [{ controller: 64 }] });
  const cc64 = readControllers(empty.buffer, { track: 'ccprobe' }).parts[0].lanes.find((l) => l.lane === 'cc64');
  assert.deepEqual(cc64.points, []);
  assert.throws(() => controllerEdit(buf, { track: 'ccprobe', remove: [{ controller: 1, from: '1.3', to: '1.2' }] }), /to is before from/);
});

test('a copy of the fixture is used, never the checked-in probe', () => {
  const dir = mkdtempSync(join(tmpdir(), 's1notes-'));
  const path = join(dir, 'p.song');
  copyFileSync(PROBE, path);
  const r = fileNoteEdit(path, { track: 'ccprobe', update: [{ id: 1, velocity: 50 }] });
  assert.equal(r.parts[0].updated[0], 1);
  assert.equal(readPartNotes(readFileSync(path), { track: 'ccprobe' }).parts[0].notes[0].velocity, 50);
});

test('live_reload_song notes and controllers: the open song is saved, closed, edited and reopened', async () => {
  const { partEdits } = await import('../src/notefile.js');
  const { liveEditSong } = await import('../src/reload.js');
  const { fakeStudioOne } = await import('./helpers/studioone.js');
  const path = join(mkdtempSync(join(tmpdir(), 's1notes-')), 'p.song');
  copyFileSync(PROBE, path);
  const s1 = fakeStudioOne(path);
  const edits = {
    notes: [{ track: 'ccprobe', add: [{ at: '1.3', pitch: 64, length: 1, velocity: 70 }], update: [{ id: 1, length: 2 }] }],
    controllers: [{ track: 'ccprobe', remove: [{ controller: 11 }] }],
  };
  const r = await liveEditSong(s1.call, (buf) => partEdits(buf, edits, { path }), s1.opts);
  assert.equal(r.reopened, true);
  assert.match(r.backup, /before-edit\.song\.bak$/);
  assert.deepEqual(r.notes[0].parts[0].added, [2]);
  assert.equal(r.controllers[0].parts[0].lanes[0].lane, 'cc11');
  const notes = readPartNotes(readFileSync(path), { track: 'ccprobe' }).parts[0].notes;
  assert.deepEqual(notes.map((n) => [n.id, n.pitch, n.start.beats, n.lengthBeats, n.velocity]), [[1, 60, 0, 2, 100], [2, 64, 2, 1, 70]]);
  assert.deepEqual(readControllers(readFileSync(path), { track: 'ccprobe' }).parts[0].lanes.find((l) => l.lane === 'cc11').points, []);
  assert.ok(s1.log.includes('reopen true'));
});
