// Undo that says what it undid, and removing and reordering a channel's inserts
// (so-1dj7z). Seen on Studio One 5.5.2 (2026-12-29):
//
//  - Scripts cannot read the undo stack's own step titles. The History window's
//    ActionJournal object can be reached but exposes nothing, sends no signals,
//    and the Edit/Undo command's name is always "Undo". So a step is named by
//    comparing the song before and after it.
//  - Studio One records a mixer change late. A fader set just before a plug-in is
//    added can land on the undo stack after the add, so one undo puts the fader
//    back and leaves the plug-in.
//  - A slot's Device/Remove command is one undo step, and undoing it puts the
//    plug-in back in its place. It runs after the script returns, so the rack has
//    to be read again.
//  - Nothing a script can call moves an insert with its settings, but the song
//    file keeps a rack's inserts in rack order, so a move goes through the reload
//    pass (save, close, write, reopen).
import { snapshot, diffSnapshots } from './changes.js';
import { trackTask, addPlugin } from './tracks.js';
import { channelInserts } from './presets.js';
import { parseMixer, MIXER } from './mixfile.js';
import { Archive } from './instruments.js';
import { liveEditSong } from './reload.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isEmpty = (o) => Object.keys(o).length === 0;

async function rackOf(call, channel) {
  const [rack] = await call('inserts', { channel });
  return rack ? rack.inserts : [];
}

function insertAt(rack, channel, slot) {
  const hit = rack.find((i) => i.slot === slot);
  if (!hit) throw new Error(`no insert in slot ${slot} on ${channel}${rack.length ? ` (it has ${rack.map((i) => `${i.slot} ${i.name}`).join(', ')})` : ' (it has no inserts)'}`);
  return hit;
}

// ---- which edit was last ---------------------------------------------------

// Ops that leave the song as it is. Any other op, known or not, counts as an edit.
const READS = new Set(['ping', 'channels', 'listCommands', 'song', 'tracks', 'notes', 'songKey', 'plugins', 'transport', 'markers', 'takes', 'meters', 'inserts', 'sends', 'pluginParams', 'noteFx', 'noteFxParams', 'channelInput', 'sendSettings', 'inputMeters', 'instrumentParams']);
const READ_TASKS = new Set(['markers', 'sections']);

// The bridge's `call`, remembering the plug-in added last. Any other edit made
// through it forgets the plug-in, and undo is then a plain undo.
export function watchEdits(call) {
  const watched = (op, args, opts) => {
    const reads = READS.has(op)
      || (op === 'trackTask' && (args?.ops || []).every((o) => READ_TASKS.has(o.op)))
      || (op === 'command' && args?.checkOnly);
    if (!reads) watched.lastAdd = null;
    return call(op, args, opts);
  };
  watched.lastAdd = null;
  return watched;
}

export async function addInsert(call, { channel, plugin }) {
  const before = new Set((await rackOf(call, channel)).map((i) => i.name));
  const out = await addPlugin(call, { channel, plugin });
  // Names are unique in a rack: a second Compressor is "Compressor 2".
  const added = (out.inserts || []).filter((i) => !before.has(i.name));
  if (added.length === 1) {
    const look = await snapshot(call);
    call.lastAdd = { channel, name: added[0].name, look };
  }
  return out;
}

// ---- undo ------------------------------------------------------------------

const UNSEEN = 'a step that changes nothing these tools compare (e.g. a plug-in parameter, or a mixer change set back)';

const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

// diffSnapshots() output as short sentences.
export function describeChanges(d) {
  const out = [];
  if (d.tempo) out.push(`tempo ${d.tempo.from} -> ${d.tempo.to}`);
  if (d.loop) out.push('loop range or loop switch changed');
  for (const [key, what] of [['tracks', 'track'], ['channels', 'channel'], ['markers', 'marker'], ['sections', 'arranger section']]) {
    const c = d[key];
    if (!c) continue;
    for (const k of ['added', 'removed']) for (const x of c[k] || []) out.push(`${what} ${x.name ?? x} ${k}`);
    for (const x of c.renamed || []) out.push(`${what} ${x.from} renamed to ${x.to}`);
    for (const x of c.moved || []) out.push(`${what} ${x.name} moved`);
    if (c.order) out.push('track order changed');
  }
  for (const e of d.events || []) {
    const parts = [e.added.length && `${count(e.added.length, 'event')} added`, e.removed.length && `${count(e.removed.length, 'event')} removed`].filter(Boolean);
    out.push(`${e.track}: ${parts.join(', ')}`);
  }
  for (const { channel, inserts, ...fields } of d.mixer || []) {
    if (inserts) {
      const gone = inserts.from.filter((n) => !inserts.to.includes(n));
      const come = inserts.to.filter((n) => !inserts.from.includes(n));
      for (const n of gone) out.push(`${n} removed from ${channel}`);
      for (const n of come) out.push(`${n} added to ${channel}`);
      if (!gone.length && !come.length) out.push(`inserts reordered on ${channel}`);
    }
    for (const [k, v] of Object.entries(fields)) out.push(`${channel} ${k} ${v.from} -> ${v.to}`);
  }
  return out;
}

// A change can show a moment after the command returns, so a look that sees no
// difference is taken once more.
async function lookAfter(call, before, wait) {
  let after = await snapshot(call);
  let diff = diffSnapshots(before, after);
  if (isEmpty(diff)) {
    await wait(400);
    after = await snapshot(call);
    diff = diffSnapshots(before, after);
  }
  return { after, diff };
}

// One undo. Just after a mixer change Studio One can refuse it for a moment.
async function undoOnce(call, wait) {
  const r = await call('undo', { steps: 1 });
  if (r.done) return r.done;
  await wait(600);
  return (await call('undo', { steps: 1 })).done;
}

const EACH = 10; // up to this many steps are named one by one

export async function undo(call, { steps = 1 } = {}, { wait = sleep } = {}) {
  const add = steps === 1 ? call.lastAdd : null;
  let before = await snapshot(call);
  if (add && before.file === add.look.file && isEmpty(diffSnapshots(add.look, before))) return undoAdd(call, add, before, wait);

  if (steps > EACH) {
    const { done } = await call('undo', { steps });
    const { diff } = await lookAfter(call, before, wait);
    return { done, undid: done ? [describeChanges(diff).join('; ') || UNSEEN] : [], note: `The ${done} steps are described together.` };
  }
  const undid = [];
  let done = 0;
  // Validates steps < 1 in the bridge, as before.
  if (steps < 1) return call('undo', { steps });
  for (; done < steps; done++) {
    if (!(await (done ? call('undo', { steps: 1 }).then((r) => r.done) : undoOnce(call, wait)))) break;
    const { after, diff } = await lookAfter(call, before, wait);
    undid.push(describeChanges(diff).join('; ') || UNSEEN);
    before = after;
  }
  return { done, undid };
}

// The last edit was live_add_plugin and nothing has changed since: whatever else
// is on top of the undo stack is a mixer change recorded late.
async function undoAdd(call, { channel, name }, before, wait) {
  const done = await undoOnce(call, wait);
  if (!done) return { done, undid: [], note: `Studio One refused the undo; live_remove_plugin takes ${name} off.` };
  const { diff } = await lookAfter(call, before, wait);
  if (!(await rackOf(call, channel)).some((i) => i.name === name)) return { done, undid: [describeChanges(diff).join('; ')] };

  // Another step was on top. Put it back, then take off just the plug-in.
  const other = describeChanges(diff).join('; ') || UNSEEN;
  await call('redo', { steps: 1 });
  await takeOff(call, channel, name, wait);
  const left = describeChanges(diffSnapshots(before, await snapshot(call))).filter((l) => l !== `${name} removed from ${channel}`);
  return {
    done,
    undid: [`${name} removed from ${channel}`],
    note: `Another step was on top of the undo stack (undoing it: ${other}), so it was redone and ${name} was removed directly. That removal is itself an undo step: another live_undo brings ${name} back.`,
    ...(left.length ? { alsoChanged: left } : {}),
  };
}

// ---- remove ----------------------------------------------------------------

async function takeOff(call, channel, name, wait) {
  await trackTask(call, { op: 'removePlugin', channel, name });
  for (let i = 0; i < 15; i++) {
    const rack = await rackOf(call, channel);
    if (!rack.some((x) => x.name === name)) return rack;
    await wait(200);
  }
  throw new Error(`Studio One did not remove ${name} from ${channel} (a dialog may be open)`);
}

export async function removePlugin(call, { channel, slot }, { wait = sleep } = {}) {
  const { name } = insertAt(await rackOf(call, channel), channel, slot);
  const inserts = await takeOff(call, channel, name, wait);
  return { channel, slot, removed: name, inserts, note: 'One live_undo puts it back in its slot.' };
}

// ---- move ------------------------------------------------------------------

// audiomixer.xml with the insert in slot `from` moved to slot `to`. `expect`:
// the names the running rack shows, which the file has to match.
export function moveInsertXml(xml, { channel, from, to, expect }) {
  const { label, blocks } = channelInserts(xml, channel);
  for (const [k, v] of Object.entries({ from, to })) {
    if (!Number.isInteger(v) || !blocks[v]) throw new Error(`${k}: no insert in slot ${v} on "${label}"${blocks.length ? ` (slots 0..${blocks.length - 1})` : ' (it has no inserts)'}`);
  }
  if (from === to) throw new Error('from and to are the same slot');
  const names = blocks.map((b) => b.deviceName);
  if (expect && JSON.stringify(expect) !== JSON.stringify(names)) throw new Error(`the saved song has other inserts on "${label}" (${names.join(', ')}) than Studio One shows (${expect.join(', ')})`);
  const order = blocks.map((b) => b.block);
  order.splice(to, 0, ...order.splice(from, 1));
  let out = '';
  blocks.forEach((b, i) => { out += order[i] + (blocks[i + 1] ? xml.slice(b.close, blocks[i + 1].start) : ''); });
  return { xml: xml.slice(0, blocks[0].start) + out + xml.slice(blocks[blocks.length - 1].close), moved: names[from] };
}

export async function moveInsert(call, { channel, from, to }, opts = {}) {
  const rack = await rackOf(call, channel);
  const { name } = insertAt(rack, channel, from);
  insertAt(rack, channel, to);
  if (from === to) throw new Error('from and to are the same slot');
  const r = await liveEditSong(call, (buf) => {
    const zip = new Archive(buf);
    const xml = zip.text(MIXER);
    if (xml === null) throw new Error(`no ${MIXER} in the song`);
    const out = moveInsertXml(xml, { channel, from, to, expect: rack.map((i) => i.name) });
    parseMixer(out.xml); // still well formed
    zip.set(MIXER, out.xml);
    return { buffer: zip.toBuffer(), channel, moved: out.moved, from, to };
  }, { backupAs: 'move-insert', ...opts });
  if (!r.reopened) return r;
  const inserts = await rackOf(call, channel);
  if (inserts[to]?.name !== name) throw new Error(`${name} is not in slot ${to} on ${channel} after reopening (${inserts.map((i) => i.name).join(', ')}); the song before the move is at ${r.backup}`);
  return { ...r, inserts, note: 'The song was saved and reopened, which empties the undo history. To put it back, move it again the other way.' };
}
