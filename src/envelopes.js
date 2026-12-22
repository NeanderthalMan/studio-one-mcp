// Automation envelope points in a saved song: read them, and move, delete or
// thin points of an existing envelope in place (so-hhn.3).
//
// Studio One 5.5.2's scripts cannot reach a live envelope's points (so-hhn.1:
// track.envelopes exposes only isEmpty(), and the editor's envelope calls need a
// mouse hit), so this edits the song file: Envelopes/<channel>/<parameter>.envelopex.
//
// Format, from a song Studio One 5.5.2 saved with volume automation written in
// Write mode (test/envelopes.test.js holds its bytes): UBJSON
//   { [bipolar: 1], events: [{ [start], value }] }
// - start is a song position in quarter-note beats (assumed: it is how the
//   .musicx controller lanes store time, and the song's event positions; the
//   sample song was at 120 bpm, which cannot tell beats from seconds). It is
//   left out when 0, and written as a full float64.
// - value is 0..1, float64 holding a float32. Pan is bipolar: 0.5 is centre.
// - Studio One draws straight lines between points; a step is two points at
//   one position.
// Every byte the edit does not change is kept as Studio One wrote it: events
// that are not moved stay byte for byte, a moved one has only its start or
// value bytes replaced, and the envelope's other keys are untouched.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { Archive } from './instruments.js';
import { backupPath } from './reload.js';
import { readSong } from './song.js';
import { decodeUbjson, spansAt, encodeUbjson } from './ubjson.js';

const EPS = 1e-9;
const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const ENTRY = /^Envelopes\/(.+)\/([^/]+)\.envelopex$/;

// ---- reading --------------------------------------------------------------------

function envelopeEntries(zip) {
  return zip.entries
    .map((e) => e.name)
    .filter((n) => ENTRY.test(n))
    .map((name) => {
      const [, channel, parameter] = ENTRY.exec(name);
      return { name, channel, parameter };
    });
}

// The events of one envelope's bytes, each with its raw bytes and position.
function parseEnvelope(bytes) {
  const b = Buffer.from(bytes);
  const env = decodeUbjson(b);
  const top = spansAt(b, 0);
  const evEntry = top.entries.find((e) => e.key === 'events');
  const raws = evEntry ? spansAt(b, evEntry.start).items.map((it) => b.subarray(it.start, it.end)) : [];
  const events = (env.events || []).map((e, i) => ({ raw: raws[i], beat: typeof e.start === 'number' ? e.start : 0, value: e.value, event: e }));
  return { bytes: b, env, top, evEntry, events };
}

const view = (t) => (p, i) => {
  const at = t.at(p.beat);
  return { index: i + 1, beat: round(p.beat), bar: `${at.bar}.${at.beat}`, seconds: at.seconds, value: round(p.value, 6) };
};

function pickEnvelope(entries, channel, parameter) {
  const names = [...new Set(entries.map((e) => e.channel))];
  if (!channel) throw new Error(`give a channel: ${names.join(', ') || 'this song has no automation envelopes'}`);
  let mine = entries.filter((e) => e.channel === channel);
  if (!mine.length) mine = entries.filter((e) => e.channel.toLowerCase() === channel.toLowerCase());
  if (!mine.length) throw new Error(`no envelopes for a channel named ${channel}; channels with envelopes: ${names.join(', ') || 'none'}`);
  if (!parameter) {
    if (mine.length === 1) return mine[0];
    throw new Error(`give a parameter: ${mine.map((e) => e.parameter).join(', ')}`);
  }
  const hit = mine.find((e) => e.parameter === parameter) || mine.find((e) => e.parameter.toLowerCase() === parameter.toLowerCase());
  if (!hit) throw new Error(`${mine[0].channel} has no ${parameter} envelope; it has ${mine.map((e) => e.parameter).join(', ')}`);
  return hit;
}

// Envelopes and their points. Without a channel: every envelope that has points.
// With one: that channel's envelopes (or the one parameter), empty ones too.
export function readEnvelopePoints(buf, { channel, parameter } = {}, { path = 'song.song' } = {}) {
  const t = readSong(path, { buffer: buf })._t;
  const zip = new Archive(buf);
  const entries = envelopeEntries(zip);
  let chosen = entries;
  if (channel && parameter) chosen = [pickEnvelope(entries, channel, parameter)];
  else if (channel) {
    const exact = entries.filter((e) => e.channel === channel);
    chosen = exact.length ? exact : entries.filter((e) => e.channel.toLowerCase() === channel.toLowerCase());
    if (!chosen.length) pickEnvelope(entries, channel); // throws, naming the channels there are
  } else if (parameter) chosen = entries.filter((e) => e.parameter.toLowerCase() === parameter.toLowerCase());
  const out = [];
  for (const e of chosen) {
    let parsed;
    try {
      parsed = parseEnvelope(zip.raw(e.name));
    } catch {
      continue;
    }
    if (!channel && !parsed.events.length) continue;
    out.push({ channel: e.channel, parameter: e.parameter, bipolar: !!parsed.env.bipolar, points: parsed.events.map(view(t)) });
  }
  return { envelopes: out };
}

export function songEnvelopes(path, opts) {
  return readEnvelopePoints(readFileSync(path), opts, { path });
}

// ---- editing --------------------------------------------------------------------

// An object key as Studio One writes it ('i' <len> <utf8>).
const keyBytes = (k) => encodeUbjson({ [k]: 0 }).subarray(1, -3);
const double = (x) => {
  const d = Buffer.alloc(9);
  d[0] = 0x44;
  d.writeDoubleBE(x, 1);
  return d;
};

// One event's bytes with start and/or value replaced; every other key kept.
function rewriteEvent(raw, { beat, value }) {
  let b = Buffer.from(raw);
  const replace = (key, bytes) => {
    const s = spansAt(b, 0);
    const e = s.entries.find((x) => x.key === key);
    if (bytes === null) {
      if (e) b = Buffer.concat([b.subarray(0, e.keyStart), b.subarray(e.end)]);
      return;
    }
    if (e) b = Buffer.concat([b.subarray(0, e.start), bytes, b.subarray(e.end)]);
    else b = Buffer.concat([b.subarray(0, 1), keyBytes(key), bytes, b.subarray(1)]); // start goes first, as Studio One writes it
  };
  if (value !== undefined) replace('value', double(Math.fround(value)));
  if (beat !== undefined) replace('start', Math.abs(beat) < EPS ? null : double(beat));
  return b;
}

// Which points (0-based) a request picks: `points` (1-based indices as the read
// lists them) or `from`/`to` song positions (inclusive). Neither: all of them.
function selection(events, { points, from, to }, t) {
  if (points && (from !== undefined || to !== undefined)) throw new Error('pick points by index (points) or by position (from/to), not both');
  if (points) {
    const bad = points.filter((n) => !Number.isInteger(n) || n < 1 || n > events.length);
    if (bad.length) throw new Error(`no point ${bad.join(', ')}: the envelope has ${events.length} point(s), numbered from 1`);
    return [...new Set(points.map((n) => n - 1))].sort((a, b) => a - b);
  }
  const lo = from === undefined ? -Infinity : t.toBeats(from);
  const hi = to === undefined ? Infinity : t.toBeats(to);
  if (lo > hi) throw new Error('from is after to');
  return events.map((e, i) => (e.beat >= lo - EPS && e.beat <= hi + EPS ? i : -1)).filter((i) => i >= 0);
}

// Vertical distance of p from the straight line a-b (as Studio One draws it).
function offLine(a, p, b) {
  if (b.beat - a.beat < EPS) {
    const [lo, hi] = a.value < b.value ? [a.value, b.value] : [b.value, a.value];
    return p.value < lo ? lo - p.value : p.value > hi ? p.value - hi : 0;
  }
  const v = a.value + ((p.beat - a.beat) / (b.beat - a.beat)) * (b.value - a.value);
  return Math.abs(p.value - v);
}

// Ramer-Douglas-Peucker on [i..j] by vertical distance: the indices to keep.
function thinRun(pts, i, j, tol, keep) {
  if (j - i < 2) return;
  let worst = -1;
  let at = -1;
  for (let k = i + 1; k < j; k++) {
    const d = offLine(pts[i], pts[k], pts[j]);
    if (d > worst) [worst, at] = [d, k];
  }
  if (worst > tol) {
    keep.add(at);
    thinRun(pts, i, at, tol, keep);
    thinRun(pts, at, j, tol, keep);
  }
}

// The thinned run of selected indices (contiguous), keeping both ends.
export function thinIndices(pts, tol) {
  if (pts.length < 3) return pts.map((_, i) => i);
  const keep = new Set([0, pts.length - 1]);
  thinRun(pts, 0, pts.length - 1, tol, keep);
  return [...keep].sort((a, b) => a - b);
}

// Contiguous runs of a sorted index list.
const runsOf = (idx) => idx.reduce((runs, i) => {
  const last = runs[runs.length - 1];
  if (last && i === last[last.length - 1] + 1) last.push(i);
  else runs.push([i]);
  return runs;
}, []);

// Edit one envelope of a song buffer.
// edit: { channel, parameter, action: 'move' | 'delete' | 'thin', points?, from?, to?,
//         shift? (beats, for move), value? (0..1, for move), value_by? (for move),
//         tolerance? (0..1, for thin; default 0.005) }
// Returns the new buffer, before/after counts and the points as read back.
export function envelopeEdit(buf, edit = {}, { path = 'song.song' } = {}) {
  const { channel, parameter, action } = edit;
  if (!['move', 'delete', 'thin'].includes(action)) throw new Error('action must be move, delete or thin');
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  const entry = pickEnvelope(envelopeEntries(zip), channel, parameter);
  const parsed = parseEnvelope(zip.raw(entry.name));
  const { events } = parsed;
  if (!events.length) throw new Error(`${entry.channel}/${entry.parameter} has no points to ${action}`);
  const picked = selection(events, edit, t);
  if (!picked.length) throw new Error(`no point of ${entry.channel}/${entry.parameter} is in that range`);
  const pickedSet = new Set(picked);

  let next = events.map((e) => ({ ...e }));
  const report = { action, picked: picked.length };
  if (action === 'delete') {
    if (edit.shift !== undefined || edit.value !== undefined || edit.value_by !== undefined || edit.tolerance !== undefined) throw new Error('delete takes only points or from/to');
    next = next.filter((_, i) => !pickedSet.has(i));
    report.deleted = picked.length;
  } else if (action === 'move') {
    const { shift = 0, value, value_by } = edit;
    if (!shift && value === undefined && value_by === undefined) throw new Error('move needs shift (beats), value (0..1) or value_by');
    if (value !== undefined && value_by !== undefined) throw new Error('give value or value_by, not both');
    if (value !== undefined && !(value >= 0 && value <= 1)) throw new Error('value is 0..1, as the envelope stores it');
    if (!Number.isFinite(shift) || (value_by !== undefined && !Number.isFinite(value_by))) throw new Error('shift and value_by are numbers');
    let clamped = 0;
    for (const i of picked) {
      const p = next[i];
      const beat = p.beat + shift;
      if (beat < -EPS) throw new Error(`point ${i + 1} would move before the start of the song (beat ${round(beat)})`);
      let v = value !== undefined ? value : value_by !== undefined ? p.value + value_by : undefined;
      if (v !== undefined && (v < 0 || v > 1)) {
        clamped++;
        v = Math.max(0, Math.min(1, v));
      }
      next[i] = { ...p, beat: Math.max(0, beat), ...(v !== undefined ? { value: Math.fround(v) } : {}), moved: { beat: shift ? Math.max(0, beat) : undefined, value: v } };
    }
    // A moved point may not pass a point that stays put: Studio One keeps
    // points in time order, and dragging one never jumps it over another.
    for (let i = 1; i < next.length; i++) {
      if (next[i].beat < next[i - 1].beat - EPS) throw new Error(`the move would put point ${i + 1} before point ${i}, and Studio One keeps points in time order; pick both, or move less. Nothing was changed`);
    }
    report.moved = picked.length;
    if (shift) report.shiftBeats = shift;
    if (clamped) report.clamped = `${clamped} value(s) held to 0..1`;
  } else {
    const tol = edit.tolerance ?? 0.005;
    if (!(tol >= 0 && tol <= 1)) throw new Error('tolerance is 0..1, in envelope value units');
    if (edit.shift !== undefined || edit.value !== undefined || edit.value_by !== undefined) throw new Error('thin takes points or from/to, and tolerance');
    const drop = new Set();
    for (const run of runsOf(picked)) {
      const kept = new Set(thinIndices(run.map((i) => next[i]), tol).map((k) => run[k]));
      for (const i of run) if (!kept.has(i)) drop.add(i);
    }
    next = next.filter((_, i) => !drop.has(i));
    report.tolerance = tol;
    report.removed = drop.size;
  }

  const eventBytes = next.map((e) => (e.moved ? rewriteEvent(e.raw, e.moved) : e.raw));
  const arr = Buffer.concat([Buffer.from('['), ...eventBytes, Buffer.from(']')]);
  const { bytes, evEntry } = parsed;
  const out = Buffer.concat([bytes.subarray(0, evEntry.start), arr, bytes.subarray(evEntry.end)]);

  // Read it back before keeping it.
  const back = parseEnvelope(out);
  if (back.events.length !== next.length) throw new Error(`${entry.name} did not read back as written; nothing was saved`);
  for (const [i, e] of back.events.entries()) {
    if (Math.abs(e.beat - next[i].beat) > 1e-9 || Math.abs(e.value - next[i].value) > 1e-6) throw new Error(`${entry.name} point ${i + 1} did not read back as written; nothing was saved`);
  }
  for (const [k, v] of Object.entries(parsed.env)) {
    if (k !== 'events' && JSON.stringify(back.env[k]) !== JSON.stringify(v)) throw new Error(`${entry.name}: ${k} changed; nothing was saved`);
  }
  zip.set(entry.name, new Uint8Array(out));
  const buffer = zip.toBuffer();
  return {
    buffer,
    channel: entry.channel,
    parameter: entry.parameter,
    ...report,
    before: events.length,
    after: back.events.length,
    points: back.events.map(view(t)),
  };
}

// A closed song on disk, keeping the old file as "<song> before-envelope.song.bak".
export function fileEnvelopeEdit(path, edit) {
  const { buffer, ...report } = envelopeEdit(readFileSync(path), edit, { path });
  const backup = backupPath(path, 'envelope');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}
