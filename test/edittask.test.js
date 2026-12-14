// The MCP Edit task (device/EditTasks/package/McpEdit.js) under node:vm, with a
// fake host: mailbox files, and an edit context shaped like the one Studio One
// 5.5.2 handed the probe (iterator over the selected notes; functions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = readFileSync(fileURLToPath(new URL('../device/EditTasks/package/McpEdit.js', import.meta.url)), 'utf8');
const MAILBOX = 'file:///mb/';

function load() {
  const files = new Map();
  const Host = {
    Url: (u) => ({ url: u }),
    IO: {
      File: (u) => ({ exists: () => files.has(u.url) }),
      openTextFile: (u) => { const lines = files.get(u.url).split('\n'); let i = 0; return { readLine: () => lines[i++], close() {} }; },
      createTextFile: (u) => { let buf = ''; return { writeString: (s) => (buf += s), close: () => files.set(u.url, '﻿' + buf) }; },
    },
    Results: { kResultOk: 0, kResultFailed: 1 },
    Interfaces: { IEditTask: 'IEditTask' },
  };
  const ctx = vm.createContext({ Host, include_file: () => {}, McpEditConfig: { mailbox: MAILBOX } });
  vm.runInContext(source, ctx);
  const task = vm.runInContext('createMcpEdit()', ctx);
  return {
    task,
    request: (ops, id = 'r1') => files.set(MAILBOX + 'edit-request.json', JSON.stringify({ id, ops }) + '\n'),
    result: () => JSON.parse(files.get(MAILBOX + 'edit-result.json').replace(/^﻿/, '')),
  };
}

// Notes as the probe saw them: pitch, velocity 0..1, startTime/endTime.time in beats.
function editContext(specs, { activeRegion = { id: 'region' } } = {}) {
  const region = { id: 'region' };
  const notes = specs.map(([pitch, start, length, velocity = 0.8, r = region]) => ({ pitch, velocity, startTime: { time: start }, endTime: { time: start + length }, region: r }));
  const calls = [];
  const functions = {
    modifyPitch: (n, p) => { calls.push('pitch'); n.pitch = p; },
    modifyVelocity: (n, v) => { calls.push('velocity'); n.velocity = v; },
    moveEvent: (n, t) => { const len = n.endTime.time - n.startTime.time; n.startTime.time = t; n.endTime.time = t + len; },
    resizeEvent: (n, len) => { n.endTime.time = n.startTime.time + len; },
    deleteEvent: (n) => { n.deleted = true; },
    createEvent: () => ({ pitch: 60, velocity: 0.8, startTime: { time: 0 }, endTime: { time: 1 } }),
    insertEvent: (r, n) => { n.region = r; notes.push(n); },
    freezeVelocity: () => {},
  };
  let k = 0;
  const snapshot = [...notes];
  const iterator = { done: () => k >= snapshot.length, next: () => snapshot[k++] || null };
  return { context: { iterator, functions, activeRegion }, notes, calls };
}

test('transpose, velocity (set and add), move and length, in order, with filters', () => {
  const { task, request, result } = load();
  const { context, notes } = editContext([[64, 4.5, 0.25], [53, 5.5, 0.1], [53, 6, 0.5]]);
  request([
    { op: 'transpose', semitones: 12, filter: { pitch: 53 } },
    { op: 'velocity', set: 127, filter: { from: 5, to: 6 } },
    { op: 'velocity', add: -200, filter: { pitch: 64 } },
    { op: 'move', beats: -0.5, filter: { pitches: [65] } },
    { op: 'length', scale: 2, filter: { from: 5.5 } }, // the note moved from 6 to 5.5 just before
  ]);
  assert.equal(task.performEdit(context), 0);
  const r = result();
  assert.deepEqual(r.applied, [{ op: 'transpose', notes: 2 }, { op: 'velocity', notes: 1 }, { op: 'velocity', notes: 1 }, { op: 'move', notes: 2 }, { op: 'length', notes: 1 }]);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(notes.map((n) => n.pitch), [64, 65, 65]);
  assert.deepEqual(notes.map((n) => Math.round(n.velocity * 127)), [1, 127, 102], 'velocity clamps to 1..127');
  assert.deepEqual(notes.map((n) => n.startTime.time), [4.5, 5, 5.5], 'the transposed notes moved');
  assert.equal(notes[2].endTime.time - notes[2].startTime.time, 1, 'length doubled');
  assert.equal(r.id, 'r1');
});

test('quantize: starts snap to the grid, with strength; on-grid notes are left alone', () => {
  const { task, request, result } = load();
  const { context, notes } = editContext([[60, 4.1, 0.2], [62, 4.5, 0.2], [64, 4.9, 0.2]]);
  request([{ op: 'quantize', grid: 0.5, filter: { pitches: [60, 62] } }, { op: 'quantize', grid: 0.5, strength: 0.5, filter: { pitch: 64 } }]);
  task.performEdit(context);
  const r = result();
  assert.deepEqual(r.applied, [{ op: 'quantize', notes: 1 }, { op: 'quantize', notes: 1 }], 'the note already on 4.5 is not touched');
  assert.deepEqual(notes.map((n) => Math.round(n.startTime.time * 1000) / 1000), [4, 4.5, 4.95]);
  bad: {
    const b = load();
    b.request([{ op: 'quantize' }]);
    b.task.performEdit(editContext([[60, 1, 1]]).context);
    assert.match(b.result().errors[0], /quantize needs grid/);
  }
});

test('delete needs a filter; add inserts into the part of the existing notes', () => {
  const { task, request, result } = load();
  const { context, notes } = editContext([[60, 4, 1], [62, 5, 1]]);
  request([
    { op: 'delete' },
    { op: 'delete', filter: { pitch: 62 } },
    { op: 'add', notes: [{ pitch: 67, beat: 6, length: 0.5, velocity: 90 }, { pitch: 69, beat: 7 }] },
  ]);
  task.performEdit(context);
  const r = result();
  assert.deepEqual(r.applied.map((a) => a.notes), [0, 1, 1]);
  assert.match(r.errors.join('; '), /delete needs a filter/);
  assert.match(r.errors.join('; '), /each note needs pitch, beat, length/);
  assert.equal(notes.find((n) => n.pitch === 62).deleted, true);
  const added = notes.find((n) => n.pitch === 67);
  assert.deepEqual([added.startTime.time, added.endTime.time, Math.round(added.velocity * 127), added.region.id], [6, 6.5, 90, 'region']);
});

test('an empty part adds into the active region; no request is reported, not thrown', () => {
  const { task, request, result } = load();
  const empty = editContext([], { activeRegion: { id: 'active' } });
  request([{ op: 'add', notes: [{ pitch: 60, beat: 4, length: 1 }] }]);
  task.performEdit(empty.context);
  assert.equal(empty.notes[0].region.id, 'active');
  const none = load();
  assert.equal(none.task.performEdit(editContext([]).context), 0);
  assert.equal(none.result().error, 'no edit request');
  const bad = load();
  bad.request([{ op: 'explode' }]);
  bad.task.performEdit(editContext([[60, 0, 1]]).context);
  assert.match(bad.result().errors[0], /unknown op explode/);
});

const lengths = (notes) => notes.map((n) => Math.round((n.endTime.time - n.startTime.time) * 1000) / 1000);
const run = (specs, ops, extra = {}) => {
  const { task, request, result } = load();
  const { context, notes } = editContext(specs);
  Object.assign(context, extra);
  request(ops);
  task.performEdit(context);
  return { r: result(), notes };
};

test('fixedLength sets every targeted note; length add lengthens', () => {
  const { r, notes } = run([[60, 0, 0.5], [62, 1, 0.25], [64, 2, 2]], [
    { op: 'fixedLength', length: 0.25, filter: { to: 2 } },
    { op: 'length', add: 0.5, filter: { pitch: 64 } },
    { op: 'fixedLength' },
  ]);
  assert.deepEqual(r.applied, [{ op: 'fixedLength', notes: 1 }, { op: 'length', notes: 1 }, { op: 'fixedLength', notes: 0 }], 'a note already that long is left alone');
  assert.deepEqual(lengths(notes), [0.25, 0.25, 2.5]);
  assert.match(r.errors[0], /fixedLength needs length/);
});

test('legato: lengthen to the next note, correct overlaps, or both', () => {
  const specs = () => [[60, 0, 0.5], [62, 1, 0.25], [64, 2, 1.5], [65, 3, 0.5]];
  const legato = run(specs(), [{ op: 'legato' }]);
  assert.deepEqual(lengths(legato.notes), [1, 1, 1.5, 0.5], 'legato only lengthens; the last note keeps its length');
  assert.deepEqual(legato.r.applied, [{ op: 'legato', notes: 2 }]);
  assert.deepEqual(lengths(run(specs(), [{ op: 'legato', mode: 'overlapCorrection' }]).notes), [0.5, 0.25, 1, 0.5], 'only the overlapping note shortens');
  assert.deepEqual(lengths(run(specs(), [{ op: 'legato', mode: 'both' }]).notes), [1, 1, 1, 0.5]);
  assert.deepEqual(lengths(run(specs(), [{ op: 'legato', overlap: 0.125 }]).notes), [1.125, 1.125, 1.5, 0.625], 'overlap runs past the next start');
  assert.deepEqual(lengths(run(specs(), [{ op: 'legato', mode: 'both', overlap: -0.125 }]).notes), [0.875, 0.875, 0.875, 0.375], 'a negative overlap leaves a gap (the last note too, as Studio One)');
  assert.match(run(specs(), [{ op: 'legato', mode: 'sideways' }]).r.errors[0], /legato mode must be/);
});

test('legato: a chord ends together; a repeated pitch ends where it starts again; parts are separate', () => {
  const chord = run([[60, 0, 0.5], [64, 0.02, 0.5], [67, 1, 0.5]], [{ op: 'legato' }]);
  assert.deepEqual(lengths(chord.notes), [1, 0.98, 0.5], 'notes starting together all reach the next chord');
  const repeat = run([[60, 0, 1], [60, 0.1, 1]], [{ op: 'legato', mode: 'both' }]);
  assert.deepEqual(lengths(repeat.notes), [0.1, 1]);
  const other = { id: 'other' };
  const parts = run([[60, 0, 0.5], [62, 1, 0.5, 0.8, other]], [{ op: 'legato' }]);
  assert.deepEqual(lengths(parts.notes), [0.5, 0.5], 'the last note of a part is not stretched to a note in another part');
});

test('humanize: repeatable with a seed, within the ranges, seed reported', () => {
  const specs = () => Array.from({ length: 16 }, (_, i) => [60 + (i % 5), i * 0.5, 0.5]);
  const op = { op: 'humanize', timing: 0.1, velocity: 10, length: 0.05, seed: 42 };
  const a = run(specs(), [op]);
  const b = run(specs(), [op]);
  const c = run(specs(), [{ ...op, seed: 43 }]);
  const view = (ns) => ns.map((n) => [n.startTime.time, n.endTime.time, n.velocity]);
  assert.deepEqual(view(a.notes), view(b.notes));
  assert.notDeepEqual(view(a.notes), view(c.notes));
  assert.equal(a.r.applied[0].seed, 42);
  a.notes.forEach((n, i) => {
    assert.ok(Math.abs(n.startTime.time - i * 0.5) <= 0.1 + 1e-9, `start ${i}`);
    assert.ok(Math.abs(n.endTime.time - n.startTime.time - 0.5) <= 0.05 + 1e-9, `length ${i}`);
    assert.ok(Math.abs(Math.round(n.velocity * 127) - 102) <= 10, `velocity ${i}`);
  });
  assert.ok(a.notes.every((n) => n.startTime.time >= 0), 'never before the song start');
});

test("humanize: only what is given; nothing given is Studio One's defaults with a fresh seed", () => {
  const velOnly = run([[60, 1, 0.5], [62, 2.25, 0.5]], [{ op: 'humanize', velocity: 20, seed: 7 }]);
  assert.deepEqual(velOnly.notes.map((n) => n.startTime.time), [1, 2.25]);
  assert.deepEqual(lengths(velOnly.notes), [0.5, 0.5]);
  const defaults = run(Array.from({ length: 20 }, (_, i) => [60, 4 + i, 1]), [{ op: 'humanize' }]);
  assert.equal(typeof defaults.r.applied[0].seed, 'number');
  assert.ok(defaults.notes.some((n, i) => n.startTime.time !== 4 + i), 'timing moved');
  assert.ok(defaults.notes.every((n, i) => Math.abs(n.startTime.time - (4 + i)) <= 0.0625 + 1e-9));
  assert.ok(defaults.notes.every((n) => Math.abs(Math.round(n.velocity * 127) - 102) <= 19));
});

test('humanize leans early on the quarter and late on the eighth, as Studio One does', () => {
  const onQuarter = run(Array.from({ length: 300 }, (_, i) => [60, 8 + i, 0.25]), [{ op: 'humanize', timing: 0.1, seed: 5 }]);
  const onEighth = run(Array.from({ length: 300 }, (_, i) => [60, 8.5 + i, 0.25]), [{ op: 'humanize', timing: 0.1, seed: 5 }]);
  const mean = (ns, at) => ns.reduce((sum, n, i) => sum + n.startTime.time - at(i), 0) / ns.length;
  assert.ok(mean(onQuarter.notes, (i) => 8 + i) < -0.01);
  assert.ok(mean(onEighth.notes, (i) => 8.5 + i) > 0.01);
});

const C_MAJOR = [0, 2, 4, 5, 7, 9, 11];

test('scale: nearest (ties go down), up and down; in-scale notes stay', () => {
  const near = run([[61, 0, 1], [66, 1, 1], [70, 2, 1], [64, 3, 1]], [{ op: 'scale', pitchClasses: C_MAJOR }]);
  assert.deepEqual(near.notes.map((n) => n.pitch), [60, 65, 69, 64]);
  assert.deepEqual(near.r.applied, [{ op: 'scale', notes: 3, scale: 'pitchClasses' }]);
  assert.deepEqual(run([[61, 0, 1], [70, 1, 1]], [{ op: 'scale', pitchClasses: C_MAJOR, direction: 'up' }]).notes.map((n) => n.pitch), [62, 71]);
  assert.deepEqual(run([[61, 0, 1], [70, 1, 1]], [{ op: 'scale', pitchClasses: C_MAJOR, direction: 'down' }]).notes.map((n) => n.pitch), [60, 69]);
  assert.deepEqual(run([[127, 0, 1]], [{ op: 'scale', pitchClasses: [0] }]).notes.map((n) => n.pitch), [120], 'the top note snaps down, staying in range');
  assert.match(run([[61, 0, 1]], [{ op: 'scale', direction: 'sideways', pitchClasses: C_MAJOR }]).r.errors[0], /direction must be/);
});

test('scale smart: neighbouring notes of different pitch do not collapse onto one tone', () => {
  // C then C#: nearest makes both C; smart sends the C# up to D.
  assert.deepEqual(run([[60, 0, 1], [61, 1, 1]], [{ op: 'scale', pitchClasses: C_MAJOR }]).notes.map((n) => n.pitch), [60, 60]);
  assert.deepEqual(run([[60, 0, 1], [61, 1, 1]], [{ op: 'scale', pitchClasses: C_MAJOR, smart: true }]).notes.map((n) => n.pitch), [60, 62]);
  // a repeated C# snaps the same way both times
  assert.deepEqual(run([[61, 0, 1], [61, 1, 1], [65, 2, 1]], [{ op: 'scale', pitchClasses: C_MAJOR, smart: true }]).notes.map((n) => n.pitch), [60, 60, 65]);
  // time order, not iterator order
  assert.deepEqual(run([[61, 1, 1], [60, 0, 1]], [{ op: 'scale', pitchClasses: C_MAJOR, smart: true }]).notes.map((n) => n.pitch), [62, 60]);
});

test("scale without pitch classes uses the editor's scale, as Apply Scale does; none is an error", () => {
  const scale = { contains: (pc) => [0, 3, 5, 7, 10].includes(pc) }; // C minor pentatonic
  const viaContext = run([[61, 0, 1], [64, 1, 1]], [{ op: 'scale' }], { musicalScale: scale });
  assert.deepEqual(viaContext.notes.map((n) => n.pitch), [60, 63]);
  assert.deepEqual(viaContext.r.applied, [{ op: 'scale', notes: 2, scale: 'editor' }]);
  const viaEditor = run([[61, 0, 1]], [{ op: 'scale' }], { editor: { model: { musicalScale: scale } } });
  assert.deepEqual(viaEditor.notes.map((n) => n.pitch), [60]);
  const none = run([[61, 0, 1]], [{ op: 'scale' }]);
  assert.match(none.r.errors[0], /no scale to snap to/);
  assert.equal(none.notes[0].pitch, 61);
  const empty = run([[61, 0, 1]], [{ op: 'scale' }], { musicalScale: { contains: () => false } });
  assert.match(empty.r.errors[0], /no scale to snap to/, 'an empty scale is refused, not looped on');
});
