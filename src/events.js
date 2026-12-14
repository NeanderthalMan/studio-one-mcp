// One event (clip or part) on a track: list, edit (move, to another track, gain,
// fades), duplicate, copy. Events are numbered in time order, as `list` shows.
//
// Seen on Studio One 5.5.2:
//  - edit runs as one MCP Track Edit task, so everything one call changes is one
//    undo step. Gain is AudioFunctions.modifyVolume, which adds dB.
//  - duplicate is Edit/Duplicate on the selected event: the copy goes right
//    after it (on the next bar line when snapping is on).
//  - copy is Edit/Copy, then Edit/Paste at the playhead. Paste goes to the focus
//    track (with only another track selected it made a new track), so the target
//    is focused first through the editor. One undo step; it uses the clipboard.
//    (Duplicating into occupied space did nothing visible, so copy does not.)
//  - duplicateShared is Edit/Duplicate Shared: the copy shares the original's
//    clip (so-qh6.1, on an instrument part), so editing one edits both. shared
//    lists events that share a clip (ev.clip is the same object), across tracks;
//    separate is Event/Separate Shared Copies on the selected event, Studio One's
//    own task that runs the audio and instrument part variants.
import { trackTask } from './tracks.js';
import { toSeconds } from './time.js';
import { setRipple } from './timeedit.js';

// Edit commands go to the arrangement editor, not to whatever view has focus.
// An older bridge without editorCommand gets the plain command.
export async function edit(call, name) {
  try {
    return await call('editorCommand', { category: 'Edit', name });
  } catch (e) {
    if (!/unknown op/.test(String(e.message))) throw e;
    return call('command', { category: 'Edit', name });
  }
}

async function restoreSelection(call, names) {
  for (const [i, name] of names.entries()) await call('selectTrack', { name, exclusive: i === 0 }).catch(() => {});
}

// A task op new in so-qh6: an older installed task says "unknown op".
async function newOpTask(call, op) {
  try {
    return await trackTask(call, op);
  } catch (e) {
    if (new RegExp(`unknown op ${op.op}\\b`).test(String(e.message))) throw new Error(`the installed MCP Track Edit task predates ${op.op}: run npm run install-device and restart Studio One`);
    throw e;
  }
}

const SHARED_NOTE = 'Events in one group share their content. For instrument parts that means shared copies; audio events also share a clip when they were cut from one recording.';

const list = async (call, track) => (await trackTask(call, { op: 'events', track })).events;

export async function liveEvents(call, a) {
  const { track, action = 'list', event } = a;
  if (action === 'list') return { track, events: await list(call, track) };
  if (action === 'shared') return { track, ...(await newOpTask(call, { op: 'sharedCopies', track })), note: SHARED_NOTE };
  if (event === undefined) throw new Error(`${action} needs event (number from list, or name)`);
  switch (action) {
    case 'edit': {
      const op = { op: 'editEvent', track, event };
      if (a.to !== undefined) op.to = await toSeconds(call, a.to);
      for (const [from, key] of [['to_track', 'toTrack'], ['gain_db', 'gainDb'], ['add_gain_db', 'addGainDb'], ['fade_in', 'fadeIn'], ['fade_out', 'fadeOut']]) if (a[from] !== undefined) op[key] = a[from];
      if (Object.keys(op).length === 3) throw new Error('edit needs one or more of to, to_track, gain_db, add_gain_db, fade_in, fade_out');
      const r = await trackTask(call, op);
      return { track, before: r.before, after: r.after, done: r.done, note: 'One live_undo reverts the whole edit.' };
    }
    case 'separate': {
      const song = await call('song');
      let picked;
      try {
        picked = (await trackTask(call, { op: 'selectEvent', track, event })).selected;
        const r = await call('editorCommand', { category: 'Event', name: 'Separate Shared Copies' });
        if (!r.executed) throw new Error(`Event/Separate Shared Copies is not available for event ${event} (is it a shared copy? see action shared)`);
      } finally {
        await call('command', { category: 'Edit', name: 'Deselect All' }).catch(() => {});
        await restoreSelection(call, song.selectedTracks);
      }
      return { track, separated: picked, ...(await newOpTask(call, { op: 'sharedCopies', track })), note: 'One live_undo should put the sharing back.' };
    }
    case 'duplicate':
    case 'duplicateShared':
    case 'copy': {
      const times = a.times ?? 1;
      if (action !== 'copy' && (!Number.isInteger(times) || times < 1 || times > 64)) throw new Error('times must be 1 to 64');
      const song = await call('song');
      const at = action === 'copy' ? await toSeconds(call, a.to) : null;
      if (action === 'copy' && at === undefined) throw new Error('copy needs to (seconds or bars)');
      const target = a.to_track ?? track;
      const before = (await list(call, target)).length;
      try {
        await trackTask(call, { op: 'selectEvent', track, event });
        if (action !== 'copy') {
          const name = action === 'duplicate' ? 'Duplicate' : 'Duplicate Shared';
          for (let i = 0; i < times; i++) {
            const r = await edit(call, name);
            if (!r.executed) throw new Error(`Edit/${name} did not run`);
          }
        } else {
          if (!(await edit(call, 'Copy')).executed) throw new Error('Edit/Copy did not run');
          await call('command', { category: 'Edit', name: 'Deselect All' });
          await trackTask(call, { op: 'focusTrack', track: target });
          await call('setTransport', { positionSeconds: at });
          if (!(await edit(call, 'Paste')).executed) throw new Error('Edit/Paste did not run');
        }
      } finally {
        await call('command', { category: 'Edit', name: 'Deselect All' }).catch(() => {});
        await call('setTransport', { positionSeconds: song.transport.position.seconds }).catch(() => {});
        await restoreSelection(call, song.selectedTracks);
      }
      const after = await list(call, target);
      return {
        track: target,
        added: after.length - before,
        events: after,
        note: action === 'copy' ? 'Uses the clipboard. One live_undo reverts the paste.' : `${times} live_undo steps revert it. The copies go right after the event; into occupied space they may not show.${action === 'duplicateShared' ? ' They share the original\'s content: editing one edits all (action shared lists them, separate unlinks one).' : ''}`,
      };
    }
    default:
      throw new Error(`unknown action ${action}`);
  }
}

// ---- live_edit_events ------------------------------------------------------------
//
// Without a filter, the bridge's editEvents selects every event on the track and
// runs the command. With one (events: numbers or names from live_events, and/or
// from/to: events that START in [from, to)), the MCP Track Edit task selects just
// those events and the command runs on that selection through the editor. The
// playhead and the track selection are put back either way.
const COMMANDS = {
  mute: ['Event', 'Mute Events'], unmute: ['Event', 'Unmute Events'], toggleMute: ['Event', 'Toggle Mute'],
  quantize: ['Event', 'Quantize'], transposeUp: ['Event', 'Transpose Events Up'], transposeDown: ['Event', 'Transpose Events Down'],
  split: ['Edit', 'Split at Cursor'], trimStart: ['Event', 'Trim Start to Cursor'], trimEnd: ['Event', 'Trim End to Cursor'],
  merge: ['Event', 'Merge Events'], delete: ['Edit', 'Delete'],
};
const AT_CURSOR = new Set(['split', 'trimStart', 'trimEnd']);

// gain: event gain through the MCP Track Edit task's gainEvents, on the filtered
// events or all of them. No selection or playhead is touched. db sets each event's
// gain; add_db adds to it. One undo step.
async function gainEvents(call, a) {
  const { track } = a;
  if ((a.db === undefined) === (a.add_db === undefined)) throw new Error('gain needs one of db (set each event to it) or add_db (add to each)');
  const op = { op: 'gainEvents', track };
  if (a.db !== undefined) op.gainDb = a.db;
  else op.addGainDb = a.add_db;
  if (a.events !== undefined) op.events = Array.isArray(a.events) ? a.events : [a.events];
  const from = await toSeconds(call, a.from);
  const to = await toSeconds(call, a.to);
  if (from !== undefined) op.from = from;
  if (to !== undefined) op.to = to;
  let r;
  try {
    r = await trackTask(call, op);
  } catch (e) {
    if (/unknown op gainEvents/.test(String(e.message))) throw new Error('the installed MCP Track Edit task predates gain on many events: run npm run install-device and restart Studio One');
    throw e;
  }
  const out = { track, action: 'gain', changed: r.changed, events: await list(call, track), note: 'One live_undo reverts the gain on all of them.' };
  if (r.skipped?.length) out.skipped = { events: r.skipped, why: 'not audio events (no event gain)' };
  return out;
}

// ripple: true turns Studio One's ripple edit mode on for this edit (a delete or
// trim then pulls the later events on the track along) and off afterwards.
export async function editEvents(call, a) {
  if (!a.ripple) return editEventsOnce(call, a);
  await setRipple(call, true);
  try {
    return { ...(await editEventsOnce(call, a)), ripple: 'on for this edit, then off' };
  } finally {
    await setRipple(call, false).catch(() => {});
  }
}

async function editEventsOnce(call, a) {
  const { track, action } = a;
  if (action === 'gain') return gainEvents(call, a);
  const filtered = a.events !== undefined || a.from !== undefined || a.to !== undefined;
  if (action !== 'move' && !COMMANDS[action]) throw new Error(`action must be one of move, gain, ${Object.keys(COMMANDS).join(', ')}`);
  if ((AT_CURSOR.has(action) || action === 'move') && a.at === undefined) throw new Error(`${action} needs at (seconds or bars)`);
  if (!filtered) {
    if (action === 'move') throw new Error('move needs events (or from/to) naming the one event to move');
    return call('editEvents', { track, action, at: a.at });
  }
  const filter = { op: 'selectEvents', track };
  if (a.events !== undefined) filter.events = Array.isArray(a.events) ? a.events : [a.events];
  const from = await toSeconds(call, a.from);
  const to = await toSeconds(call, a.to);
  const at = await toSeconds(call, a.at);
  if (from !== undefined) filter.from = from;
  if (to !== undefined) filter.to = to;

  const song = await call('song');
  const before = await list(call, track);
  let picked;
  try {
    try {
      picked = (await trackTask(call, filter)).selected;
    } catch (e) {
      if (/unknown op selectEvents/.test(String(e.message))) throw new Error('the installed MCP Track Edit task predates event filters: run npm run install-device and restart Studio One');
      throw e;
    }
    if (action === 'move') {
      if (picked.length !== 1) throw new Error(`move takes one event; the filter matched ${picked.length} (${picked.map((e) => e.number).join(', ')})`);
      await call('command', { category: 'Edit', name: 'Deselect All' });
      const r = await trackTask(call, { op: 'editEvent', track, event: picked[0].number, to: at });
      return { track, action, before: r.before, after: r.after, events: await list(call, track), note: 'One live_undo reverts the move.' };
    }
    if (AT_CURSOR.has(action)) await call('setTransport', { positionSeconds: at });
    const [category, name] = COMMANDS[action];
    const r = await call('editorCommand', { category, name });
    if (!r.executed) throw new Error(`${category}/${name} is not available right now for those events`);
  } finally {
    await call('command', { category: 'Edit', name: 'Deselect All' }).catch(() => {});
    await call('setTransport', { positionSeconds: song.transport.position.seconds }).catch(() => {});
    await restoreSelection(call, song.selectedTracks);
  }
  const after = await list(call, track);
  const out = { track, action, selected: picked, events: after };
  const warning = checkEdit(action, picked, before, after);
  if (warning) out.warning = warning;
  return out;
}

// What the edit should have done to the picked events, and to no others. Only
// the edits whose effect is visible in the event list are checked.
export function checkEdit(action, picked, before, after) {
  const nums = new Set(picked.map((e) => e.number));
  if (action === 'delete') {
    const gone = before.length - after.length;
    return gone === picked.length ? null : `expected ${picked.length} event(s) deleted, but the track went from ${before.length} to ${after.length}`;
  }
  const want = { mute: () => true, unmute: () => false, toggleMute: (e) => !e.muted }[action];
  if (!want || after.length !== before.length) return null;
  const wrong = before.filter((e, i) => after[i].muted !== (nums.has(e.number) ? want(e) : e.muted)).map((e) => e.number);
  return wrong.length ? `mute state is not as expected on event(s) ${wrong.join(', ')}; check live_events and live_undo if needed` : null;
}

// ---- live_fades (so-qh6.6) ---------------------------------------------------------
//
// Fades and crossfades on a track's audio events, through the MCP Track Edit task's
// fades / crossfade / fadeEvents ops (AudioFunctions, as Studio One's own Create
// Crossfades task uses it). Each change is one task, so one undo step. A filter
// (events, from/to) picks events as live_edit_events does; without one, all.
export async function liveFades(call, a) {
  const { track, action = 'list' } = a;
  const op = { track };
  if (a.events !== undefined) op.events = Array.isArray(a.events) ? a.events : [a.events];
  const from = await toSeconds(call, a.from);
  const to = await toSeconds(call, a.to);
  if (from !== undefined) op.from = from;
  if (to !== undefined) op.to = to;
  if (a.type !== undefined) op.type = a.type;
  if (a.bend !== undefined) op.bend = a.bend;
  const undo = 'One live_undo reverts it.';
  switch (action) {
    case 'list':
      return newOpTask(call, { ...op, op: 'fades' });
    case 'crossfade':
      if (a.length !== undefined) op.length = a.length;
      return { ...(await newOpTask(call, { ...op, op: 'crossfade' })), note: `${undo} Without length, each crossfade fits the overlap.` };
    case 'removeCrossfades':
      return { ...(await newOpTask(call, { ...op, op: 'crossfade', remove: true })), note: undo };
    case 'fade':
      if (a.fade_in !== undefined) op.fadeIn = a.fade_in;
      if (a.fade_out !== undefined) op.fadeOut = a.fade_out;
      return { ...(await newOpTask(call, { ...op, op: 'fadeEvents' })), note: undo };
    default:
      throw new Error('action must be list, crossfade, removeCrossfades or fade');
  }
}
