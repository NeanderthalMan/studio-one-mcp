// so-qh6.6 / .10 / .11 on the Node side: live_fades, live_time_edit, ripple on
// live_edit_events, and the shared-copy actions of live_events, as bridge calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editEvents, liveEvents, liveFades } from '../src/events.js';
import { timeEdit } from '../src/timeedit.js';

// A fake bridge that logs every call and answers task ops from `task`.
function bridge({ task = {}, executed = true, timeEdit: te } = {}) {
  const log = [];
  const call = async (op, args = {}) => {
    switch (op) {
      case 'song': log.push(['song']); return { transport: { playing: false, position: { seconds: 7 } }, selectedTracks: ['Vox'] };
      case 'trackTask': {
        const o = args.ops[0];
        log.push(['task', o]);
        if (o.op === 'events') return { results: [{ events: [{ number: 1 }, { number: 2 }] }] };
        if (o.op === 'selectEvent') return { results: [{ selected: { number: o.event } }] };
        const r = task[o.op];
        return { results: [r ? r(o) : { error: `unknown op ${o.op}` }] };
      }
      case 'timeEdit':
        log.push(['timeEdit', args]);
        if (!te) throw new Error('unknown op: timeEdit');
        return te(args);
      default:
        log.push([op, args.category ? `${args.category}/${args.name}` : args.action ?? null, args.args ?? null]);
        return { executed };
    }
  };
  return { call, log };
}

const names = (log) => log.map(([op, x]) => (op === 'task' ? `task:${x.op}` : x ? `${op}:${x}` : op));

test('ripple: true turns ripple on for the edit and off afterwards, even when the edit fails', async () => {
  const b = bridge();
  const r = await editEvents(b.call, { track: 'Horns', action: 'delete', ripple: true });
  assert.equal(r.ripple, 'on for this edit, then off');
  assert.deepEqual(b.log.map(([op, x, a]) => [op, x, a]), [
    ['command', 'Edit/Toggle Ripple Edit', ['State', 1]],
    ['editEvents', 'delete', null],
    ['command', 'Edit/Toggle Ripple Edit', ['State', 0]],
  ]);
  const off = bridge();
  await assert.rejects(editEvents(off.call, { track: 'Horns', action: 'fly', ripple: true }), /action must be one of/);
  assert.deepEqual(off.log.at(-1).slice(1), ['Edit/Toggle Ripple Edit', ['State', 0]]);
  const plain = bridge();
  await editEvents(plain.call, { track: 'Horns', action: 'delete' });
  assert.deepEqual(names(plain.log), ['editEvents:delete'], 'no ripple command without ripple');
});

test('live_time_edit: deleteTime and insertSilence go to the bridge; ripple sets the mode', async () => {
  const b = bridge({ timeEdit: (a) => ({ action: a.action, start: 2, end: 4, length: 2 }) });
  const del = await timeEdit(b.call, { action: 'deleteTime', start: 2, end: '3.1.1.0' });
  assert.deepEqual(b.log[0], ['timeEdit', { action: 'deleteTime', start: 2, end: '3.1.1.0' }]);
  assert.match(del.note, /removed 2 s .* One live_undo/);
  assert.match((await timeEdit(b.call, { action: 'insertSilence', start: 2, end: 4 })).note, /inserted 2 s of silence/);
  const on = await timeEdit(b.call, { action: 'ripple', on: false });
  assert.equal(on.ripple, false);
  assert.deepEqual(b.log.at(-1).slice(1), ['Edit/Toggle Ripple Edit', ['State', 0]]);
});

test('live_time_edit refuses bad requests, and an older bridge gets a reinstall hint', async () => {
  const b = bridge();
  await assert.rejects(timeEdit(b.call, { action: 'shuffle' }), /deleteTime, insertSilence or ripple/);
  await assert.rejects(timeEdit(b.call, { action: 'deleteTime', start: 1 }), /needs start and end/);
  await assert.rejects(timeEdit(b.call, { action: 'ripple' }), /on: true or false/);
  assert.deepEqual(b.log, []);
  await assert.rejects(timeEdit(b.call, { action: 'insertSilence', start: 1, end: 2 }), /npm run install-device/);
  await assert.rejects(timeEdit(bridge({ executed: false }).call, { action: 'ripple', on: true }), /did not run/);
});

test('live_fades maps each action to its task op with the filter', async () => {
  const seen = [];
  const answer = (o) => (seen.push(o), { track: o.track, pairs: [], changed: [] });
  const b = bridge({ task: { fades: answer, crossfade: answer, fadeEvents: answer } });
  await liveFades(b.call, { track: 'Gtr' });
  await liveFades(b.call, { track: 'Gtr', action: 'crossfade', events: 2, length: 0.05, type: 1, bend: 0.5 });
  await liveFades(b.call, { track: 'Gtr', action: 'removeCrossfades', from: 4, to: 8 });
  const r = await liveFades(b.call, { track: 'Gtr', action: 'fade', fade_in: 0.1, fade_out: 0 });
  assert.deepEqual(seen, [
    { op: 'fades', track: 'Gtr' },
    { op: 'crossfade', track: 'Gtr', events: [2], type: 1, bend: 0.5, length: 0.05 },
    { op: 'crossfade', track: 'Gtr', from: 4, to: 8, remove: true },
    { op: 'fadeEvents', track: 'Gtr', fadeIn: 0.1, fadeOut: 0 },
  ]);
  assert.match(r.note, /One live_undo/);
  await assert.rejects(liveFades(b.call, { track: 'Gtr', action: 'blend' }), /action must be/);
});

test('live_fades on an older edit task gets a reinstall hint', async () => {
  await assert.rejects(liveFades(bridge().call, { track: 'Gtr', action: 'crossfade' }), /predates crossfade: run npm run install-device/);
});

test('duplicateShared runs Edit/Duplicate Shared on the selected event, times times, and restores the playhead', async () => {
  const b = bridge();
  const r = await liveEvents(b.call, { track: 'Keys', action: 'duplicateShared', event: 1, times: 2 });
  const o = names(b.log);
  assert.deepEqual(o.filter((x) => x.startsWith('editorCommand')), ['editorCommand:Edit/Duplicate Shared', 'editorCommand:Edit/Duplicate Shared']);
  assert.ok(o.indexOf('task:selectEvent') < o.indexOf('editorCommand:Edit/Duplicate Shared'));
  assert.ok(o.includes('command:Edit/Deselect All'));
  assert.match(r.note, /share the original's content/);
  await assert.rejects(liveEvents(b.call, { track: 'Keys', action: 'duplicateShared', event: 1, times: 0 }), /times must be 1 to 64/);
});

test('shared lists the groups; separate runs Event/Separate Shared Copies on the event', async () => {
  const groups = [{ kind: 'instrument', events: [{ track: 'Keys', number: 1 }, { track: 'Keys', number: 2 }] }];
  const b = bridge({ task: { sharedCopies: (o) => ({ groups: o.track === 'Keys' ? groups : [] }) } });
  const list = await liveEvents(b.call, { track: 'Keys', action: 'shared' });
  assert.deepEqual(list.groups, groups);
  assert.match(list.note, /cut from one recording/);
  const sep = await liveEvents(b.call, { track: 'Keys', action: 'separate', event: 2 });
  const o = names(b.log);
  assert.ok(o.indexOf('task:selectEvent') < o.indexOf('editorCommand:Event/Separate Shared Copies'));
  assert.ok(o.lastIndexOf('command:Edit/Deselect All') > o.indexOf('editorCommand:Event/Separate Shared Copies'));
  assert.deepEqual(sep.separated, { number: 2 });
  const refused = bridge({ executed: false });
  await assert.rejects(liveEvents(refused.call, { track: 'Keys', action: 'separate', event: 1 }), /not available for event 1 .*shared copy/);
  assert.ok(names(refused.log).includes('command:Edit/Deselect All'));
  await assert.rejects(liveEvents(b.call, { track: 'Keys', action: 'separate' }), /separate needs event/);
});
