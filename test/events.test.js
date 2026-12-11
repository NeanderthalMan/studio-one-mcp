// live_edit_events with a filter: the sequence of bridge calls, and the check of the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editEvents, checkEdit } from '../src/events.js';

const ev = (number, start, muted = false) => ({ number, name: `E${number}`, start, end: start + 4, muted });

// A fake bridge: two overlapping takes and a later clip; Mute Events mutes whatever selectEvents picked.
function bridge({ events = [ev(1, 0), ev(2, 1), ev(3, 20)], executed = true } = {}) {
  const log = [];
  let selected = [];
  const call = async (op, args = {}) => {
    log.push([op, args.op ?? args.name ?? args.positionSeconds ?? args.action ?? null]);
    switch (op) {
      case 'song': return { transport: { playing: false, position: { seconds: 7 } }, selectedTracks: ['Vox'] };
      case 'trackTask': {
        const o = args.ops[0];
        if (o.op === 'events') return { results: [{ events: events.map((e) => ({ ...e })) }] };
        if (o.op === 'selectEvents') {
          selected = events.filter((e) => (!o.events || o.events.includes(e.number)) && (o.from === undefined || e.start >= o.from));
          return { results: [selected.length ? { selected: selected.map((e) => ({ ...e })) } : { error: 'no event on the track matches the filter' }] };
        }
        if (o.op === 'editEvent') { const e = events[o.event - 1]; const before = { ...e }; e.start = o.to; return { results: [{ before, after: { ...e } }] }; }
        if (o.op === 'gainEvents') return { results: [{ changed: [{ number: 1, beforeDb: 0, afterDb: o.gainDb ?? o.addGainDb }], skipped: [3] }] };
        throw new Error(`unexpected task op ${o.op}`);
      }
      case 'editorCommand':
        if (executed && args.name === 'Mute Events') for (const e of selected) e.muted = true;
        return { executed };
      case 'editEvents': return { track: args.track, action: args.action, all: true };
      default: return {};
    }
  };
  return { call, log, events };
}

const ops = (log) => log.map(([op, x]) => `${op}:${x}`);

test('without a filter it is the old whole-track edit', async () => {
  const b = bridge();
  const r = await editEvents(b.call, { track: 'Horns', action: 'mute' });
  assert.equal(r.all, true);
  assert.deepEqual(b.log, [['editEvents', 'mute']]);
});

test('a filter mutes only the picked take and restores the playhead and track selection', async () => {
  const b = bridge();
  const r = await editEvents(b.call, { track: 'Horns', action: 'mute', events: 1 });
  assert.deepEqual(r.events.map((e) => e.muted), [true, false, false]);
  assert.deepEqual(r.selected.map((e) => e.number), [1]);
  assert.equal(r.warning, undefined);
  const o = ops(b.log);
  assert.ok(o.indexOf('trackTask:selectEvents') < o.indexOf('editorCommand:Mute Events'));
  assert.ok(o.indexOf('command:Deselect All') > o.indexOf('editorCommand:Mute Events'));
  assert.ok(o.includes('setTransport:7'));
  assert.ok(o.includes('selectTrack:Vox'));
});

test('split at a time moves the playhead there, then back', async () => {
  const b = bridge();
  await editEvents(b.call, { track: 'Horns', action: 'split', from: 1, at: 2 });
  const o = ops(b.log);
  assert.ok(o.indexOf('setTransport:2') < o.indexOf('editorCommand:Split at Cursor'));
  assert.ok(o.lastIndexOf('setTransport:7') > o.indexOf('editorCommand:Split at Cursor'));
});

test('move takes exactly one event and goes through editEvent', async () => {
  const b = bridge();
  const r = await editEvents(b.call, { track: 'Horns', action: 'move', events: [3], at: 30 });
  assert.equal(r.after.start, 30);
  await assert.rejects(editEvents(b.call, { track: 'Horns', action: 'move', from: 0, at: 30 }), /move takes one event; the filter matched 3/);
  await assert.rejects(editEvents(b.call, { track: 'Horns', action: 'move', at: 30 }), /move needs events/);
});

test('bad requests are refused before anything is selected', async () => {
  const b = bridge();
  await assert.rejects(editEvents(b.call, { track: 'Horns', action: 'trimEnd', events: 1 }), /trimEnd needs at/);
  await assert.rejects(editEvents(b.call, { track: 'Horns', action: 'fly', events: 1 }), /action must be one of/);
  assert.deepEqual(b.log, []);
});

test('a command that did not run is an error, and the selection is still cleared', async () => {
  const b = bridge({ executed: false });
  await assert.rejects(editEvents(b.call, { track: 'Horns', action: 'mute', events: 2 }), /Mute Events is not available/);
  assert.ok(ops(b.log).includes('command:Deselect All'));
});

test('an older edit task gets a reinstall hint', async () => {
  const b = bridge();
  const call = async (op, args) => (op === 'trackTask' && args.ops[0].op === 'selectEvents' ? { results: [{ error: 'unknown op selectEvents' }] } : b.call(op, args));
  await assert.rejects(editEvents(call, { track: 'Horns', action: 'mute', events: 1 }), /npm run install-device/);
});

test('checkEdit notices an edit that hit the wrong events', () => {
  const before = [ev(1, 0), ev(2, 1)];
  assert.equal(checkEdit('mute', [before[0]], before, [ev(1, 0, true), ev(2, 1)]), null);
  assert.match(checkEdit('mute', [before[0]], before, [ev(1, 0, true), ev(2, 1, true)]), /event\(s\) 2/);
  assert.match(checkEdit('delete', [before[0]], before, []), /expected 1 event\(s\) deleted/);
  assert.equal(checkEdit('delete', [before[0]], before, [ev(1, 1)]), null);
  assert.equal(checkEdit('quantize', [before[0]], before, before), null);
});

test('gain goes to the task in one call, with the filter, and touches no selection or playhead', async () => {
  const b = bridge();
  const sent = [];
  const call = (op, args) => { if (op === 'trackTask') sent.push(args.ops[0]); return b.call(op, args); };
  const r = await editEvents(call, { track: 'Horns', action: 'gain', db: 12, events: 'E1', from: 0 });
  assert.deepEqual(b.log.map(([op]) => op), ['trackTask', 'trackTask']);
  assert.deepEqual(sent, [{ op: 'gainEvents', track: 'Horns', gainDb: 12, events: ['E1'], from: 0 }, { op: 'events', track: 'Horns' }]);
  assert.deepEqual(r.changed, [{ number: 1, beforeDb: 0, afterDb: 12 }]);
  assert.deepEqual(r.skipped.events, [3]);
  assert.equal(r.events.length, 3);
  const all = bridge();
  const allSent = [];
  await editEvents((op, args) => { if (op === 'trackTask') allSent.push(args.ops[0]); return all.call(op, args); }, { track: 'Horns', action: 'gain', add_db: 3 });
  assert.deepEqual(allSent[0], { op: 'gainEvents', track: 'Horns', addGainDb: 3 });
});

test('gain needs exactly one of db and add_db, and an older task gets a reinstall hint', async () => {
  const b = bridge();
  await assert.rejects(editEvents(b.call, { track: 'Horns', action: 'gain' }), /one of db .* or add_db/);
  await assert.rejects(editEvents(b.call, { track: 'Horns', action: 'gain', db: 1, add_db: 1 }), /one of db .* or add_db/);
  assert.deepEqual(b.log, []);
  const call = async () => ({ results: [{ error: 'unknown op gainEvents' }] });
  await assert.rejects(editEvents(call, { track: 'Horns', action: 'gain', db: 0 }), /npm run install-device/);
});
