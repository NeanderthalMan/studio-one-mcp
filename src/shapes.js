// Controller and pitch-bend shapes for an instrument part, as point lists.
//
// Everything here is pure: beats in and points out. A point is { beat, value },
// with beats in the same frame as the notes given (part beats for song_ tools).
// CC values are MIDI 0..127. Pitch bend values are in semitones (-range..+range);
// the writer turns them into Studio One's own scale with the part's bend range.
//
// Shapes:
//   ramp    { controller, from, to, start, end, curve? }    a swell or fade
//   vibrato { controller?, minLength, delay, rate, depth }  on every note at least minLength long
//   scoop   { semitones, beats }                            bend up into each note from -semitones
//   fall    { semitones, beats }                            bend down off each note's end
// Each note-based shape takes an optional filter { pitch, from, to } and, for
// scoop/fall, `notes` picks which: "all" (default), "phrase-start" / "phrase-end"
// (a note that follows / precedes a gap of at least `gap` beats, default 0.5).

const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Points every `step` beats from a to b, inclusive of both ends.
function stepsBetween(a, b, step) {
  const out = [];
  const n = Math.max(1, Math.round((b - a) / step));
  for (let i = 0; i <= n; i++) out.push(a + ((b - a) * i) / n);
  return out;
}

function curveAt(x, curve) {
  if (curve === 'exp') return x * x;
  if (curve === 'log') return Math.sqrt(x);
  if (curve === 'scurve') return x * x * (3 - 2 * x);
  return x;
}

export function ramp({ from, to, start, end, curve = 'linear', step = 0.125 }) {
  if (![from, to, start, end].every(Number.isFinite)) throw new Error('ramp needs from, to, start and end');
  if (end <= start) throw new Error('ramp: end must be after start');
  return stepsBetween(start, end, step).map((beat) => ({ beat: round(beat), value: round(from + (to - from) * curveAt((beat - start) / (end - start), curve)) }));
}

function noteMatch(n, filter) {
  if (!filter) return true;
  if (Number.isFinite(filter.pitch) && n.pitch !== filter.pitch) return false;
  if (Number.isFinite(filter.from) && n.beat < filter.from - 1e-6) return false;
  if (Number.isFinite(filter.to) && n.beat >= filter.to - 1e-6) return false;
  return true;
}

// Notes ({ pitch, beat, length }) sorted, with each one's gap before and after.
function withGaps(notes) {
  const s = [...notes].sort((a, b) => a.beat - b.beat || a.pitch - b.pitch);
  return s.map((n, i) => {
    const prevEnd = Math.max(-Infinity, ...s.slice(0, i).map((p) => p.beat + p.length));
    const nextStart = s.slice(i + 1).find((p) => p.beat >= n.beat + n.length - 1e-6)?.beat ?? Infinity;
    const overlapsNext = s.slice(i + 1).some((p) => p.beat < n.beat + n.length - 1e-6);
    return { ...n, gapBefore: n.beat - prevEnd, gapAfter: overlapsNext ? 0 : nextStart - (n.beat + n.length) };
  });
}

function pick(notes, { notes: which = 'all', gap = 0.5, filter } = {}, side) {
  return withGaps(notes).filter((n) => {
    if (!noteMatch(n, filter)) return false;
    if (which === 'all') return true;
    if (which === 'phrase-start' && side === 'start') return n.gapBefore >= gap - 1e-6;
    if (which === 'phrase-end' && side === 'end') return n.gapAfter >= gap - 1e-6;
    throw new Error(`notes must be all, ${side === 'start' ? 'phrase-start' : 'phrase-end'}`);
  });
}

// Delayed vibrato: from note start + delay to note end, a sine `depth` deep at
// `rate` cycles per beat, fading in over `fadeIn` beats, then back to rest.
// For CC1 (mod wheel) the sine is the wheel itself: rest 0, peak `depth` (0..127),
// so it rises from 0 and returns to 0. For pitch bend (controller "pitchbend")
// depth is semitones either side of 0.
export function vibrato(notes, { controller = 1, minLength = 1, delay = 0.5, rate = 1.5, depth, fadeIn = 0.5, filter } = {}) {
  const bend = controller === 'pitchbend';
  const d = Number.isFinite(depth) ? depth : bend ? 0.25 : 64;
  const pts = [];
  const resolution = 1 / (rate * 8); // 8 points a cycle
  for (const n of [...notes].sort((a, b) => a.beat - b.beat)) {
    if (!noteMatch(n, filter) || n.length < minLength - 1e-6) continue;
    const a = n.beat + delay;
    const b = n.beat + n.length;
    if (b - a < resolution * 2) continue;
    pts.push({ beat: round(a), value: 0 });
    for (const beat of stepsBetween(a, b, resolution).slice(1, -1)) {
      const t = beat - a;
      const fade = fadeIn > 0 ? Math.min(1, t / fadeIn) : 1;
      const s = Math.sin(2 * Math.PI * rate * t);
      pts.push({ beat: round(beat), value: round(bend ? d * fade * s : (d * fade * (1 - Math.cos(2 * Math.PI * rate * t))) / 2) });
    }
    pts.push({ beat: round(b), value: 0 });
  }
  return pts;
}

// Scoop: start `semitones` below and bend up to 0 over `beats` from the note start.
// Studio One draws a straight line between points, so the drop to -semitones is
// a step at the note start (a 0 point, then the low one at the same beat), not a
// slide down through the end of the note before.
export function scoop(notes, { semitones = 1, beats = 0.25, curve = 'log', ...sel } = {}) {
  const pts = [];
  for (const n of pick(notes, sel, 'start')) {
    const len = Math.min(beats, n.length);
    pts.push({ beat: round(n.beat), value: 0 });
    pts.push(...ramp({ from: -Math.abs(semitones), to: 0, start: n.beat, end: n.beat + len, curve, step: len / 6 }));
  }
  return pts;
}

// Fall: hold 0 until `beats` before the note's end, then bend down `semitones`,
// and reset to 0 just after the end so the next note is in tune.
export function fall(notes, { semitones = 2, beats = 0.5, curve = 'exp', ...sel } = {}) {
  const pts = [];
  for (const n of pick(notes, sel, 'end')) {
    const end = n.beat + n.length;
    const len = Math.min(beats, n.length);
    pts.push(...ramp({ from: 0, to: -Math.abs(semitones), start: end - len, end, curve, step: len / 6 }));
    pts.push({ beat: round(end + Math.min(0.0625, n.gapAfter / 2 || 0.0625)), value: 0 });
  }
  return pts;
}

// Merge new points into existing ones: points of the new set replace old ones
// within the span they cover, so re-running a shape does not stack.
export function mergePoints(existing, added) {
  if (!added.length) return [...existing].sort((a, b) => a.beat - b.beat);
  const spans = [];
  let cur = null;
  for (const p of [...added].sort((a, b) => a.beat - b.beat)) {
    if (cur && p.beat - cur[1] <= 1) cur[1] = p.beat; // points a beat or less apart are one stretch
    else spans.push((cur = [p.beat, p.beat]));
  }
  const inSpan = (b) => spans.some(([s, e]) => b >= s - 1e-6 && b <= e + 1e-6);
  // Two points at one beat are a step (Studio One writes every MIDI controller
  // change that way), so only an old point inside a new span goes; the sort is
  // stable, so the new points keep their own order.
  const kept = existing.filter((p) => !inSpan(p.beat));
  return [...kept, ...added].sort((a, b) => a.beat - b.beat);
}

// Build one shape's points from a spec and the part's notes.
export function shapePoints(spec, notes) {
  switch (spec.shape) {
    case 'ramp': return ramp(spec);
    case 'vibrato': return vibrato(notes, spec);
    case 'scoop': return scoop(notes, spec);
    case 'fall': return fall(notes, spec);
    case 'points': return [...(spec.points || [])].sort((a, b) => a.beat - b.beat).map((p) => ({ beat: round(p.beat), value: p.value }));
    default: throw new Error(`unknown shape ${spec.shape}: use ramp, vibrato, scoop, fall or points`);
  }
}

// Which lane a spec writes: a CC number, or "pitchbend".
export function laneOf(spec) {
  if (spec.shape === 'scoop' || spec.shape === 'fall') return 'pitchbend';
  const c = spec.controller ?? (spec.shape === 'vibrato' ? 1 : undefined);
  if (c === 'pitchbend' || c === 'pb') return 'pitchbend';
  if (!Number.isInteger(c) || c < 0 || c > 127) throw new Error(`${spec.shape}: controller must be a CC number 0-127 or "pitchbend"`);
  return c;
}

export function clampLane(lane, value, bendRange = 2) {
  return lane === 'pitchbend' ? clamp(value, -bendRange, bendRange) : Math.round(clamp(value, 0, 127));
}
