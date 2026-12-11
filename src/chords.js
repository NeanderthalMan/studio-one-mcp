// The chord track and key signatures of a saved .song, and chords estimated
// from the notes (GH #3, so-5nm.1).
//
// Ported from studio-one-file (https://github.com/halkawasemi/studio-one-file),
// songfile/chords.py and songfile/song.py: the ChordTrack format, chord
// spelling, the chord templates and the key/chord estimation.
// Copyright (c) 2026 halkawasemi. MIT License; used with the author's blessing
// (GH #5). Adapted here to beats and bars rather than seconds, so songs with
// tempo or meter changes are segmented by real bars.
//
// Format (Song/song.xml, as studio-one-file documents it):
//
//   <ChordTrack version="1" timeFormat="2" followEnabled="1">
//     <Attributes x:id="attributes" .../>
//     <ChordEvent start="0" timeFormat="2" length="4">
//       <Attributes x:id="chord" root="-3" intervals="FF 0 0 FF 0 0 0 FF 0 0 FF 0" type="1"/>
//     </ChordEvent>
//     <UID x:id="channelID" uid="{…}"/>
//   </ChordTrack>
//
// - start / length are quarter-note beats.
// - root is a circle-of-fifths index: pitch class = 7 * root mod 12, spelled by
//   its place on the circle (-2 = Bb, 0 = C, 6 = F#). The KeySignatureMap root
//   uses the same index (1 = one sharp: G major / E minor).
// - intervals: 12 slots from the root, "FF" a chord tone and "0" not. A sixth
//   chord is a major triad plus "6" in slot 9. Newer versions also write a
//   degree form ("1 0 0 3 0 0 0 5 ..."), where any non-zero slot is a tone.
// - type: 0 major family, 1 minor family, 4 sus2, 5 sus4.
// - Studio One writes the events in descending start order.
import { kids, walk, num } from './xml.js';

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

// quality -> [intervals from the root, suffix as Studio One displays it]
export const CHORD_TEMPLATES = {
  maj: [[0, 4, 7], ''],
  min: [[0, 3, 7], 'm'],
  5: [[0, 7], '5'],
  dim: [[0, 3, 6], 'dim'],
  aug: [[0, 4, 8], 'aug'],
  sus4: [[0, 5, 7], 'sus4'],
  sus2: [[0, 2, 7], 'sus2'],
  7: [[0, 4, 7, 10], '7'],
  maj7: [[0, 4, 7, 11], 'maj7'],
  m7: [[0, 3, 7, 10], 'm7'],
  mMaj7: [[0, 3, 7, 11], 'mMaj7'],
  dim7: [[0, 3, 6, 9], 'dim7'],
  m7b5: [[0, 3, 6, 10], 'm7b5'],
  6: [[0, 4, 7, 9], '6'],
  m6: [[0, 3, 7, 9], 'm6'],
  add9: [[0, 2, 4, 7], 'add9'],
  9: [[0, 2, 4, 7, 10], '9'],
  m9: [[0, 2, 3, 7, 10], 'm9'],
};

// Estimation only looks at the common ones; the rest can still be written by name.
const ESTIMATED = ['maj', 'min', '5', 'dim', 'aug', 'sus4', 'sus2', '7', 'maj7', 'm7', 'dim7', 'm7b5', '6', 'm6', 'add9', '9', 'm9'];

const ALIASES = { '': 'maj', M: 'maj', maj: 'maj', major: 'maj', m: 'min', min: 'min', minor: 'min', '-': 'min', M7: 'maj7', Maj7: 'maj7', '-7': 'm7', min7: 'm7', mM7: 'mMaj7', o: 'dim', '°': 'dim', o7: 'dim7', '°7': 'dim7', ø: 'm7b5', '+': 'aug', dom7: '7', sus: 'sus4' };
const SUFFIX_TO_QUALITY = Object.fromEntries(Object.entries(CHORD_TEMPLATES).map(([q, [, s]]) => [s, q]));
const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const FIFTHS_NAMES = { '-7': 'Cb', '-6': 'Gb', '-5': 'Db', '-4': 'Ab', '-3': 'Eb', '-2': 'Bb', '-1': 'F', 0: 'C', 1: 'G', 2: 'D', 3: 'A', 4: 'E', 5: 'B', 6: 'F#', 7: 'C#', 8: 'G#', 9: 'D#', 10: 'A#', 11: 'E#', 12: 'B#' };

const mod12 = (n) => ((n % 12) + 12) % 12;
export const pcOfFifths = (fifths) => mod12(7 * fifths);
export const fifthsName = (fifths) => FIFTHS_NAMES[fifths] ?? NOTE_NAMES[pcOfFifths(fifths)];

// The circle-of-fifths index for a pitch class, spelled nearest the song's key.
export function fifthsOfPc(pc, keyFifths = 0) {
  const base = mod12(7 * pc);
  const options = [base, base - 12];
  options.sort((a, b) => Math.abs(a - keyFifths) - Math.abs(b - keyFifths) || (a < 0) - (b < 0));
  return options[0];
}

// "Dm7", "Bbmaj7", "F#dim", "C/E" -> { root, quality, bass }. Throws on anything else.
export function parseChordName(name) {
  const text = String(name || '').trim();
  const [head, bassText] = text.split('/');
  const m = /^([A-Ga-g])([#b♯♭]?)(.*)$/.exec(head || '');
  if (!m) throw new Error(`not a chord name: ${JSON.stringify(name)}`);
  const pc = (letter, acc) => mod12(LETTER_PC[letter.toUpperCase()] + (acc === '#' || acc === '♯' ? 1 : acc === 'b' || acc === '♭' ? -1 : 0));
  const root = pc(m[1], m[2]);
  const rest = m[3].trim();
  const quality = ALIASES[rest] ?? SUFFIX_TO_QUALITY[rest] ?? (CHORD_TEMPLATES[rest] ? rest : null);
  if (!quality) throw new Error(`unknown chord quality "${rest}" in ${JSON.stringify(name)} (known: ${Object.values(CHORD_TEMPLATES).map(([, s]) => s || 'major').join(', ')})`);
  let bass = null;
  if (bassText !== undefined) {
    const b = /^([A-Ga-g])([#b♯♭]?)$/.exec(bassText.trim());
    if (!b) throw new Error(`not a bass note: ${JSON.stringify(bassText)} in ${JSON.stringify(name)}`);
    bass = pc(b[1], b[2]);
  }
  return { root, quality, bass };
}

// One ChordEvent's chord: its display name and the pitch classes it holds.
export function decodeChord(rootFifths, intervals) {
  const slots = String(intervals || '').trim().split(/\s+/);
  const degreeForm = !slots.includes('FF');
  const tones = [];
  const extra = {};
  slots.forEach((v, i) => {
    if (v === 'FF' || (degreeForm && v !== '0' && v !== '')) tones.push(i);
    else if (v !== '0' && v !== '') extra[i] = v;
  });
  const key = tones.join(',');
  let suffix;
  if (key === '0,4,7' && extra[9] === '6') suffix = '6';
  else suffix = Object.values(CHORD_TEMPLATES).find(([iv]) => iv.join(',') === key)?.[1];
  if (suffix === undefined) suffix = `(${key})`;
  const root = fifthsName(rootFifths);
  return { name: root + suffix, root, tones, ...(Object.keys(extra).length ? { extra } : {}) };
}

// { root (fifths), intervals, type } for one chord, the way Studio One stores it.
export function encodeChord(rootPc, quality, keyFifths = 0) {
  const tpl = CHORD_TEMPLATES[quality];
  if (!tpl) throw new Error(`unknown chord quality ${quality}`);
  const slots = Array(12).fill('0');
  if (quality === '6') {
    for (const t of [0, 4, 7]) slots[t] = 'FF';
    slots[9] = '6';
  } else for (const t of tpl[0]) slots[t] = 'FF';
  const tones = new Set(tpl[0]);
  const type = quality === 'sus2' ? 4 : quality === 'sus4' ? 5 : tones.has(3) && !tones.has(4) ? 1 : 0;
  return { root: fifthsOfPc(rootPc, keyFifths), intervals: slots.join(' '), type };
}

// The key a KeySignatureMap entry names: root is the signature (fifths), so a
// minor key sits three fifths above its relative major (1 = E minor).
export function keyName(fifths, scale = '') {
  if (/minor/i.test(scale)) return `${fifthsName(fifths + 3)} minor`;
  return `${fifthsName(fifths)}${/major/i.test(scale) || !scale ? ' major' : ` ${scale}`}`;
}

// ---- reading -------------------------------------------------------------------

const findTag = (root, tag) => {
  for (const n of walk(root)) if (n.tag === tag) return n;
  return null;
};

// [{ atBeat, fifths, scale, key }] from the song's KeySignatureMap, if it has one.
export function readKeySignatures(songRoot) {
  let map = null;
  for (const n of walk(songRoot)) {
    if (n.tag === 'KeySignatureMap' || n.attrs['x:id'] === 'keySignatureMap') {
      map = n;
      break;
    }
  }
  return kids(map)
    .filter((k) => k.attrs.root !== undefined)
    .map((k) => ({ atBeat: num(k.attrs.start), fifths: num(k.attrs.root), scale: k.attrs.scale || '', key: k.attrs.scale ? keyName(num(k.attrs.root), k.attrs.scale) : null }))
    .sort((a, b) => a.atBeat - b.atBeat);
}

// The chord track, or null when the song has none. `t` is song.js's timeline.
export function readChordTrack(songRoot, t) {
  const track = findTag(songRoot, 'ChordTrack');
  if (!track) return null;
  const events = [];
  for (const ev of walk(track)) {
    if (ev.tag !== 'ChordEvent') continue;
    const attrs = ev.children.find((c) => c.attrs.root !== undefined);
    if (!attrs) continue;
    const start = num(ev.attrs.start);
    const length = num(ev.attrs.length);
    const chord = decodeChord(num(attrs.attrs.root), attrs.attrs.intervals);
    events.push({ chord: chord.name, root: chord.root, tones: chord.tones, ...(chord.extra ? { extra: chord.extra } : {}), ...t.span(start, length) });
  }
  events.sort((a, b) => a.start.beats - b.start.beats);
  return { events };
}

// ---- writing -------------------------------------------------------------------

const numText = (n) => String(Math.round(n * 1e6) / 1e6);

// Replace the chord track's events in song.xml text with `chords`:
// [{ startBeats, lengthBeats, root (pc), quality }]. Everything else in the file
// stays as Studio One wrote it.
export function writeChordEvents(xml, chords, keyFifths = 0) {
  const open = /<ChordTrack\b(?:[^>"]|"[^"]*")*>/.exec(xml);
  if (!open) throw new Error('the song has no chord track: in Studio One, open it (View > Open Chord Track), add any chord, save, and try again');
  if (open[0].endsWith('/>')) throw new Error('the chord track in this song is empty in a form beadcause cannot add to: add one chord in Studio One, save, and try again');
  const closeAt = xml.indexOf('</ChordTrack>', open.index);
  if (closeAt < 0) throw new Error('the chord track in song.xml is not closed');
  const innerStart = open.index + open[0].length;
  const inner = xml.slice(innerStart, closeAt);
  const kept = inner.replace(/\s*<ChordEvent\b[\s\S]*?<\/ChordEvent>/g, '');
  // Indent like the track's first child line, or one tab deeper than the track.
  const lineStart = xml.lastIndexOf('\n', open.index) + 1;
  const trackIndent = xml.slice(lineStart, open.index).match(/^[\t ]*/)[0];
  const firstChild = /\n([\t ]*)</.exec(inner);
  const indent = firstChild ? firstChild[1] : `${trackIndent}\t`;
  const sorted = [...chords].sort((a, b) => b.startBeats - a.startBeats);
  const block = sorted
    .map((c) => {
      const e = encodeChord(c.root, c.quality, keyFifths);
      return `\n${indent}<ChordEvent start="${numText(c.startBeats)}" timeFormat="2" length="${numText(c.lengthBeats)}">\n${indent}\t<Attributes x:id="chord" root="${e.root}" intervals="${e.intervals}" type="${e.type}"/>\n${indent}</ChordEvent>`;
    })
    .join('');
  // After the track's own <Attributes .../> when it has one, as Studio One places them.
  const head = /^\s*<Attributes\b(?:[^>"]|"[^"]*")*\/>/.exec(kept);
  const cut = head ? head[0].length : 0;
  return xml.slice(0, innerStart) + kept.slice(0, cut) + block + kept.slice(cut) + xml.slice(closeAt);
}

// ---- estimating from notes -------------------------------------------------

// Krumhansl-Schmuckler key profiles.
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

// notes: [{ pitch, startBeats, lengthBeats }] — duration-weighted pitch-class histogram.
function histogram(notes) {
  const h = Array(12).fill(0);
  for (const n of notes) h[mod12(n.pitch)] += Math.max(n.lengthBeats, 0.1);
  return h;
}

function correlate(hist, profile, root) {
  const xs = hist.map((_, i) => hist[(root + i) % 12]);
  const mx = xs.reduce((a, b) => a + b, 0) / 12;
  const my = profile.reduce((a, b) => a + b, 0) / 12;
  let n = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < 12; i++) {
    n += (xs[i] - mx) * (profile[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (profile[i] - my) ** 2;
  }
  return dx && dy ? n / Math.sqrt(dx * dy) : 0;
}

export function estimateKey(notes) {
  const hist = histogram(notes);
  let best = null;
  for (let root = 0; root < 12; root++) {
    for (const [mode, profile] of [['major', KS_MAJOR], ['minor', KS_MINOR]]) {
      const c = correlate(hist, profile, root);
      if (!best || c > best.confidence) best = { root, mode, confidence: c };
    }
  }
  if (!best || !notes.length) return null;
  // Spell it on the circle: the signature of the major key, or of the relative major.
  const fifths = fifthsOfPc(best.mode === 'minor' ? best.root + 3 : best.root, 0);
  return { key: keyName(fifths, best.mode), fifths, mode: best.mode, confidence: Math.round(best.confidence * 1000) / 1000 };
}

function scoreSegment(hist, bassPc) {
  const total = hist.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  let best = null;
  for (let root = 0; root < 12; root++) {
    for (const q of ESTIMATED) {
      const iv = CHORD_TEMPLATES[q][0];
      const tones = new Set(iv.map((i) => (root + i) % 12));
      let matched = 0;
      for (const pc of tones) matched += hist[pc];
      let score = matched - 0.6 * (total - matched);
      if (bassPc === root) score += 0.3 * total;
      score -= (0.02 * iv.length * total) / 4;
      if (!best || score > best.score) best = { root, quality: q, score, ratio: matched / total };
    }
  }
  return best;
}

// One chord per segment (each bar, or each half bar with half: true) from bar 1
// to the last note. A silent segment carries the chord before it.
export function estimateChords(notes, t, { half = false } = {}) {
  if (!notes.length) return [];
  const end = Math.max(...notes.map((n) => n.startBeats + n.lengthBeats));
  const bars = t.barStarts(end);
  const bounds = [];
  for (let i = 0; i + 1 < bars.length; i++) {
    if (half) {
      const mid = (bars[i] + bars[i + 1]) / 2;
      bounds.push([bars[i], mid], [mid, bars[i + 1]]);
    } else bounds.push([bars[i], bars[i + 1]]);
  }
  const out = [];
  let previous = null;
  for (const [s, e] of bounds) {
    if (s >= end) break;
    const inside = [];
    for (const n of notes) {
      const overlap = Math.min(n.startBeats + n.lengthBeats, e) - Math.max(n.startBeats, s);
      if (overlap > 0) inside.push({ pitch: n.pitch, lengthBeats: overlap });
    }
    const seg = { startBeats: s, lengthBeats: e - s };
    if (inside.length) {
      const bass = mod12(Math.min(...inside.map((n) => n.pitch)));
      const best = scoreSegment(histogram(inside), bass);
      if (best) {
        Object.assign(seg, { root: best.root, quality: best.quality, ...(bass !== best.root ? { bass } : {}), confidence: Math.round(best.ratio * 1000) / 1000 });
        previous = seg;
      }
    } else if (previous) {
      Object.assign(seg, { root: previous.root, quality: previous.quality, ...(previous.bass !== undefined ? { bass: previous.bass } : {}), carried: true });
    }
    out.push(seg);
  }
  return out;
}

// Consecutive segments with the same chord become one chord event; N.C. is dropped.
export function mergeChords(segments) {
  const out = [];
  for (const s of segments) {
    if (s.root === undefined) continue;
    const last = out[out.length - 1];
    if (last && last.root === s.root && last.quality === s.quality && Math.abs(last.startBeats + last.lengthBeats - s.startBeats) < 1e-6) last.lengthBeats += s.lengthBeats;
    else out.push({ startBeats: s.startBeats, lengthBeats: s.lengthBeats, root: s.root, quality: s.quality });
  }
  return out;
}

export function chordName(root, quality, keyFifths = 0, bass = undefined) {
  const name = fifthsName(fifthsOfPc(root, keyFifths)) + CHORD_TEMPLATES[quality][1];
  return bass !== undefined && bass !== root ? `${name}/${fifthsName(fifthsOfPc(bass, keyFifths))}` : name;
}

// Drum tracks hold kit pieces, not harmony. By track name, as studio-one-file does
// (real songs split kits into "Kick", "5 Snare 1", "Hihat" tracks).
const DRUM_TOKENS = new Set(['drum', 'drums', 'kick', 'snare', 'hat', 'hihat', 'hh', 'tom', 'toms', 'cymbal', 'crash', 'ride', 'perc', 'percussion', 'clap', 'shaker', 'tambourine', 'impact', 'kit', 'cowbell', 'rim', 'bd', 'sd']);
const DRUM_SUBSTRINGS = ['drum', 'hihat', 'hi-hat', 'ドラム', '太鼓', 'ハット', 'スネア', 'キック', 'タム', 'シンバル', 'パーカッション'];
export function isDrumTrack(name) {
  const n = String(name || '').toLowerCase();
  if (DRUM_SUBSTRINGS.some((s) => n.includes(s))) return true;
  return n.split(/[^a-z]+/).some((tok) => DRUM_TOKENS.has(tok));
}

// Notes for estimation from song.js's readSong: every instrument track but drums
// (or only `tracks`, by name substring).
export function harmonicNotes(song, { tracks } = {}) {
  const pick = (tr) => (tracks?.length ? tracks.some((x) => tr.name.toLowerCase().includes(String(x).toLowerCase())) : !isDrumTrack(tr.name));
  const notes = [];
  const used = [];
  for (const tr of song.tracks) {
    const own = tr.events.flatMap((e) => e.notes || []);
    if (!own.length || !pick(tr)) continue;
    used.push(tr.name);
    for (const n of own) if (typeof n.pitch === 'number') notes.push({ pitch: n.pitch, startBeats: n.start.beats, lengthBeats: n.lengthBeats });
  }
  return { notes, tracks: used };
}

