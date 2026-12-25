// MIDI controllers (CC) and pitch bend in an instrument part, read from and
// written to the saved song (so-23qmu). Studio One's scripts have no call that
// creates controller events, so this edits the part's own file in the .song:
// Performances/<track>/<part>(n).musicx.
//
// Format (from ccprobe.song, saved by Studio One 5.5.2 from a .mid with known
// CC1, CC11, CC64 and pitch bend; test/fixtures/ccprobe.song): the musicx is
// UBJSON { timeFormat, events: [notes], envelopes: [lane...] }, one lane per
// controller:
//   { identity: "Control/<n>", title, [stepcount], [bipolar], [autoreset], events: [{ start?, value }] }
// - n is the CC number; pitch bend is Control/128 (bipolar, autoreset).
// - start is in clip beats (as the notes are), float64, left out when 0.
// - value is 0..1 float64 holding a float32: CC v is v/127; pitch bend is the
//   14-bit bend b as b/16383, so centre (8192) is 0.50003.
// - Studio One draws a straight line between points; a MIDI step is written as
//   two points at one beat (old value, new value).
// - Sustain and pitch bend start with a reset point a hair before the clip
//   (start -0.0005: value 0, resp. 0.5).
// Every byte the edit does not change is kept as Studio One wrote it: only the
// `events` of a lane that changes, a new lane, or a cleared one are written.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { Archive } from './instruments.js';
import { backupPath } from './reload.js';
import { readSong } from './song.js';
import { decodeUbjson, spansAt, encodeUbjson } from './ubjson.js';
import { shapePoints, laneOf, mergePoints } from './shapes.js';

const PITCH_BEND = 128;
const EPS = 1e-6;
const RESET_AT = -0.0005;
const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Lane titles: 1, 11, 64 and 128 are what Studio One wrote in ccprobe.song; the
// rest are the MIDI names, written only when a lane is new.
const TITLES = {
  1: 'Modulation', 2: 'Breath Controller', 4: 'Foot Controller', 5: 'Portamento Time', 7: 'Volume', 8: 'Balance', 10: 'Pan',
  11: 'Expression', 64: 'Sustain Pedal OnOff', 65: 'Portamento OnOff', 66: 'Sostenuto OnOff', 67: 'Soft Pedal OnOff',
  [PITCH_BEND]: 'Pitch Bend',
};
// Flags Studio One gave these lanes in ccprobe.song.
const FLAGS = { 64: { stepcount: 128, autoreset: 1 }, [PITCH_BEND]: { bipolar: 1, autoreset: 1 } };

const laneNumber = (lane) => (lane === 'pitchbend' ? PITCH_BEND : lane);
const laneName = (n) => (n === PITCH_BEND ? 'pitchbend' : `cc${n}`);
const identityOf = (n) => `Control/${n}`;
const numberOf = (identity) => {
  const m = /^Control\/(\d+)$/.exec(identity || '');
  return m ? Number(m[1]) : null;
};

// MIDI value <-> the stored 0..1. Pitch bend in semitones over +-bendRange.
export function toRaw(n, value, bendRange = 2) {
  if (n === PITCH_BEND) return Math.fround(clamp(Math.round(8192 + (value / bendRange) * 8192), 0, 16383) / 16383);
  return Math.fround(clamp(Math.round(value), 0, 127) / 127);
}
export function fromRaw(n, raw, bendRange = 2) {
  // Snapped to the 14-bit grid first, so the reset point (0.5, half a step under centre) reads as 0.
  if (n === PITCH_BEND) return round(((Math.round(raw * 16383) - 8192) / 8192) * bendRange, 3) + 0; // + 0: no -0
  return round(raw * 127, 2);
}

// ---- finding the parts --------------------------------------------------------

export function trackOf(song, name) {
  const music = song.tracks.filter((t) => t.mediaType === 'Music');
  if (!name) throw new Error(`give a track: ${music.map((t) => t.name).join(', ') || 'this song has no instrument tracks'}`);
  const exact = music.filter((t) => t.name === name);
  const loose = exact.length ? exact : music.filter((t) => t.name.toLowerCase().includes(name.toLowerCase()));
  if (!loose.length) throw new Error(`no instrument track named ${name}; there are: ${music.map((t) => t.name).join(', ') || 'none'}`);
  if (loose.length > 1) throw new Error(`${name} matches several instrument tracks (${loose.map((t) => t.name).join(', ')}); give the whole name`);
  return loose[0];
}

// The track's parts, each with its window in clip beats and the musicx it uses.
export function partsOf(song, trackName, part) {
  const track = trackOf(song, trackName);
  const media = new Map(song.media.map((m) => [m.id, m]));
  const all = track.events
    .filter((e) => e.type === 'MusicPart' && e.clipId)
    .map((e, i) => {
      const clip = media.get(e.clipId);
      const data = clip?.data?.startsWith('media:///') ? decodeURI(clip.data.slice('media:///'.length)) : null;
      return { index: i + 1, name: e.name, start: e.start, startBeats: e.start.beats, lengthBeats: e.lengthBeats, offset: e.clipOffsetBeats || 0, clipId: e.clipId, entry: data, useCount: clip?.useCount ?? 1 };
    });
  if (!all.length) throw new Error(`track ${track.name} has no instrument parts`);
  if (part === undefined) return { track, parts: all };
  const chosen = all.filter((p) => p.index === part);
  if (!chosen.length) throw new Error(`part must be 1 to ${all.length} on ${track.name}`);
  return { track, parts: chosen };
}

// The bytes and decoded contents of a part's musicx.
export function performanceOf(zip, p) {
  const bytes = p.entry ? zip.raw(p.entry) : null;
  if (!bytes) throw new Error(`part ${p.index} (${p.name}): its notes file ${p.entry || '(none)'} is not in the song`);
  return { bytes: Buffer.from(bytes), perf: decodeUbjson(bytes) };
}

const notesOf = (perf) =>
  (perf.events || []).filter((n) => typeof n.pitch === 'number').map((n) => ({ pitch: n.pitch, beat: n.start ?? 0, length: n.length ?? 0 }));

// ---- reading ------------------------------------------------------------------

function laneView(env, p, t, bendRange) {
  const n = numberOf(env.identity);
  const lo = p.offset - 0.001;
  const hi = p.offset + p.lengthBeats + EPS;
  const events = env.events || [];
  const inPart = events.filter((e) => (e.start ?? 0) >= lo && (e.start ?? 0) <= hi);
  return {
    lane: n === null ? env.identity : laneName(n),
    title: env.title,
    ...(n === PITCH_BEND ? { unit: `semitones (bend range ${bendRange})` } : n !== null ? { unit: 'MIDI 0-127' } : {}),
    points: inPart.map((e) => ({ ...t.at(p.startBeats + (e.start ?? 0) - p.offset), value: n === null ? round(e.value, 4) : fromRaw(n, e.value, bendRange) })),
    ...(events.length > inPart.length ? { outsidePart: events.length - inPart.length } : {}),
  };
}

// Every controller lane of a track's parts (or one part), points at song positions.
export function readControllers(buf, { track, part, bend_range = 2 } = {}, { path = 'song.song' } = {}) {
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  const { track: tr, parts } = partsOf(song, track, part);
  return {
    song: song.title,
    track: tr.name,
    parts: parts.map((p) => {
      const { perf } = performanceOf(zip, p);
      const lanes = (perf.envelopes || []).map((env) => laneView(env, p, t, bend_range));
      return {
        part: p.index,
        name: p.name,
        start: p.start,
        lengthBeats: p.lengthBeats,
        notes: notesOf(perf).length,
        ...(p.useCount > 1 ? { shared: `this part's notes are shared with ${p.useCount - 1} other part(s): an edit changes them all` } : {}),
        lanes,
      };
    }),
  };
}

export function songControllers(path, opts) {
  return { file: path, ...readControllers(readFileSync(path), opts, { path }) };
}

// ---- writing ------------------------------------------------------------------

// A shape spec as the tool takes it (positions as seconds or "bar.beat") turned
// into the clip-beat spec shapes.js takes.
function clipSpec(spec, p, t) {
  const clip = (pos, what) => {
    let beats;
    try {
      beats = t.toBeats(pos);
    } catch (e) {
      throw new Error(`${spec.shape} ${what}: ${e.message}`);
    }
    return beats - p.startBeats + p.offset;
  };
  const out = { ...spec };
  if (spec.shape === 'ramp') {
    if (spec.start === undefined || spec.end === undefined) throw new Error('ramp needs start and end (seconds or "bar.beat")');
    out.start = clip(spec.start, 'start');
    out.end = clip(spec.end, 'end');
  }
  if (spec.shape === 'points') {
    if (!spec.points?.length) throw new Error('points needs points: [{ at, value }]');
    out.points = spec.points.map((q, i) => ({ beat: clip(q.at, `point ${i + 1}`), value: q.value }));
  }
  if (['vibrato', 'scoop', 'fall'].includes(spec.shape)) {
    const filter = {};
    if (spec.pitch !== undefined) filter.pitch = spec.pitch;
    if (spec.from !== undefined) filter.from = clip(spec.from, 'from');
    if (spec.to !== undefined) filter.to = clip(spec.to, 'to');
    out.filter = Object.keys(filter).length ? filter : undefined;
  }
  // snake_case from the tool, camelCase in shapes.js
  if (spec.min_length !== undefined) out.minLength = spec.min_length;
  if (spec.fade_in !== undefined) out.fadeIn = spec.fade_in;
  return out;
}

const EVENT_KEYS = new Set(['start', 'value']);
const encodeEvents = (points) => encodeUbjson(points.map((q) => (Math.abs(q.beat) < EPS ? { value: q.value } : { start: q.beat, value: q.value })), { floatKeys: EVENT_KEYS });

// A lane's bytes with its events replaced, keeping every other byte of it.
function withEvents(rawLane, points) {
  const s = spansAt(rawLane, 0);
  const ev = s.entries.find((e) => e.key === 'events');
  const events = encodeEvents(points);
  if (ev) return Buffer.concat([rawLane.subarray(0, ev.start), events, rawLane.subarray(ev.end)]);
  return Buffer.concat([rawLane.subarray(0, s.close), keyBytes('events'), events, rawLane.subarray(s.close)]);
}
// An object key as Studio One writes it ('i' <len> <utf8>): {k: 0} less '{' and 'i' 0x00 '}'.
const keyBytes = (k) => encodeUbjson({ [k]: 0 }).subarray(1, -3);

function newLane(n, points) {
  const head = encodeUbjson({ identity: identityOf(n), title: TITLES[n] || `Control ${n}`, ...(FLAGS[n] || {}) });
  return Buffer.concat([head.subarray(0, -1), keyBytes('events'), encodeEvents(points), Buffer.from('}')]);
}

// Change one part's musicx. plan: Map lane number -> added points (raw values),
// clear: lane numbers to remove. Returns the new bytes and per-lane counts.
function rewriteMusicx(bytes, plan, clear, removals = new Map()) {
  const top = spansAt(bytes, 0);
  const envEntry = top.entries.find((e) => e.key === 'envelopes');
  const lanes = [];
  if (envEntry) {
    for (const it of spansAt(bytes, envEntry.start).items) {
      const raw = bytes.subarray(it.start, it.end);
      const env = decodeUbjson(raw);
      lanes.push({ n: numberOf(env.identity), raw, env });
    }
  }
  const report = [];
  const out = [];
  for (const n of clear) {
    const had = lanes.filter((l) => l.n === n);
    report.push({ n, lane: laneName(n), cleared: had.reduce((c, l) => c + (l.env.events?.length || 0), 0) });
  }
  const kept = lanes.filter((l) => !clear.includes(l.n));
  // Points removed from a stretch of a lane (removals: lane number -> [[lo, hi]] in clip beats).
  for (const [n, spans] of removals) {
    const lane = kept.find((l) => l.n === n);
    if (!lane) {
      report.push({ n, lane: laneName(n), removed: 0, note: 'the part has no such lane' });
      continue;
    }
    const existing = (lane.env.events || []).map((e) => ({ beat: e.start ?? 0, value: e.value }));
    const left = existing.filter((q) => !spans.some(([lo, hi]) => q.beat >= lo - EPS && q.beat <= hi + EPS));
    if (left.length === existing.length) {
      report.push({ n, lane: laneName(n), removed: 0, after: existing.length });
      continue;
    }
    lane.raw = withEvents(lane.raw, left);
    lane.env = { ...lane.env, events: left.map((q) => ({ start: q.beat, value: q.value })) };
    report.push({ n, lane: laneName(n), title: lane.env.title, removed: existing.length - left.length, before: existing.length, after: left.length });
  }
  for (const [n, added] of plan) {
    const lane = kept.find((l) => l.n === n);
    if (lane) {
      const existing = (lane.env.events || []).map((e) => ({ beat: e.start ?? 0, value: e.value }));
      const points = mergePoints(existing, added);
      lane.raw = withEvents(lane.raw, points);
      report.push({ n, lane: laneName(n), title: lane.env.title, written: added.length, before: existing.length, after: points.length });
    } else {
      const base = n === PITCH_BEND ? [{ beat: RESET_AT, value: 0.5 }] : n === 64 ? [{ beat: RESET_AT, value: 0 }] : [];
      const points = mergePoints(base, added);
      kept.push({ n, raw: newLane(n, points), env: null });
      report.push({ n, lane: laneName(n), title: TITLES[n] || `Control ${n}`, written: added.length, before: 0, after: points.length, newLane: true });
    }
  }
  // Studio One's own order: by controller number, pitch bend (128) last.
  kept.sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
  for (const l of kept) out.push(l.raw);
  const envBytes = Buffer.concat([Buffer.from('['), ...out, Buffer.from(']')]);
  const next = envEntry
    ? Buffer.concat([bytes.subarray(0, envEntry.start), envBytes, bytes.subarray(envEntry.end)])
    : Buffer.concat([bytes.subarray(0, top.close), keyBytes('envelopes'), envBytes, bytes.subarray(top.close)]);
  return { bytes: next, report };
}

// Write controller shapes into a track's parts in a song buffer.
// edits: { track, part?, bend_range?, shapes?: [spec], clear?: [lane],
// remove?: [{ controller, from?, to? }] }, a lane being a CC number or
// "pitchbend"; remove drops a lane's points between two song positions (open
// ends reach the start or end of the part), and runs before the shapes. Returns the new buffer and what each part's
// lanes hold afterwards (read back from the written bytes).
export function controllerEdit(buf, { track, part, bend_range = 2, shapes = [], clear = [], remove = [] } = {}, { path = 'song.song' } = {}) {
  if (!shapes.length && !clear.length && !remove.length) throw new Error('give shapes to write, points to remove, or lanes to clear');
  if (!(bend_range > 0 && bend_range <= 48)) throw new Error('bend_range is the instrument\'s pitch bend range in semitones, 1-48');
  const clearN = clear.map((c) => {
    const lane = laneOf({ shape: 'points', controller: c });
    return laneNumber(lane);
  });
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  const { track: tr, parts } = partsOf(song, track, part);
  const removeSpecs = remove.map((r, i) => {
    const n = laneNumber(laneOf({ shape: 'points', controller: r.controller }));
    const pos = (v, what) => {
      try {
        return t.toBeats(v);
      } catch (e) {
        throw new Error(`remove ${i + 1} ${what}: ${e.message}`);
      }
    };
    const lo = r.from === undefined ? -Infinity : pos(r.from, 'from');
    const hi = r.to === undefined ? Infinity : pos(r.to, 'to');
    if (hi < lo) throw new Error(`remove ${i + 1}: to is before from`);
    return { n, lo, hi };
  });
  const done = new Set();
  const warnings = [];
  const results = [];
  for (const p of parts) {
    if (done.has(p.entry)) {
      warnings.push(`part ${p.index} shares its notes with an earlier part; it was changed with that one`);
      continue;
    }
    done.add(p.entry);
    const { bytes, perf } = performanceOf(zip, p);
    const notes = notesOf(perf).filter((n) => n.beat >= p.offset - EPS && n.beat < p.offset + p.lengthBeats - EPS);
    const plan = new Map();
    let dropped = 0;
    for (const spec of shapes) {
      const lane = laneOf(spec);
      const n = laneNumber(lane);
      const pts = shapePoints(clipSpec(spec, p, t), notes);
      const inside = pts.filter((q) => q.beat >= p.offset - EPS && q.beat <= p.offset + p.lengthBeats + EPS);
      dropped += pts.length - inside.length;
      if (!inside.length) continue;
      const raw = inside.map((q) => ({ beat: q.beat, value: toRaw(n, q.value, bend_range) }));
      plan.set(n, plan.has(n) ? mergePoints(plan.get(n), raw) : raw);
    }
    // Removal stretches in this part's clip beats; open ends reach the reset points before the clip too.
    const removals = new Map();
    for (const r of removeSpecs) {
      const lo = r.lo === -Infinity ? -Infinity : r.lo - p.startBeats + p.offset;
      const hi = r.hi === Infinity ? Infinity : r.hi - p.startBeats + p.offset;
      removals.set(r.n, [...(removals.get(r.n) || []), [lo, hi]]);
    }
    if (!plan.size && !clearN.length && !removals.size) {
      results.push({ part: p.index, name: p.name, unchanged: 'no shape lands in this part' });
      continue;
    }
    const { bytes: next, report } = rewriteMusicx(bytes, plan, clearN, removals);
    // Read it back before keeping it: the notes must be untouched and every lane decodable.
    const back = decodeUbjson(next);
    if (JSON.stringify(back.events) !== JSON.stringify(perf.events)) throw new Error(`part ${p.index}: the notes did not read back unchanged; nothing was saved`);
    for (const [j, r] of report.entries()) {
      if (report.some((q, k) => k > j && q.n === r.n)) continue; // a later step on the same lane says what it holds
      const env = (back.envelopes || []).find((e) => numberOf(e.identity) === r.n);
      if (r.after === undefined ? env && !plan.has(r.n) && !removals.has(r.n) : !env || (env.events || []).length !== r.after) throw new Error(`part ${p.index}: lane ${r.lane} did not read back as written; nothing was saved`);
    }
    zip.set(p.entry, new Uint8Array(next));
    results.push({ part: p.index, name: p.name, ...(p.useCount > 1 ? { shared: `notes shared with ${p.useCount - 1} other part(s), which change too` } : {}), lanes: report.map(({ n, ...r }) => r), ...(dropped ? { droppedOutsidePart: dropped } : {}) });
  }
  if (!results.some((r) => r.lanes?.some((l) => l.cleared !== undefined || l.written || l.removed))) throw new Error(`nothing to write: no shape lands in ${part ? `part ${part}` : 'any part'} of ${tr.name} (positions are song positions; vibrato, scoop and fall need notes)`);
  const buffer = zip.toBuffer();
  const after = readControllers(buffer, { track: tr.name, part, bend_range }, { path });
  return { buffer, track: tr.name, bendRange: bend_range, parts: results, ...(warnings.length ? { warnings } : {}), readBack: after.parts.map((q) => ({ part: q.part, lanes: q.lanes.map((l) => ({ lane: l.lane, points: l.points.length })) })) };
}

// A closed song on disk, keeping the old file as "<song> before-controllers.song.bak".
export function fileControllerEdit(path, edits) {
  const { buffer, ...report } = controllerEdit(readFileSync(path), edits, { path });
  const backup = backupPath(path, 'controllers');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}
