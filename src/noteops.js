// live_edit_notes operations, prepared for the MCP Edit task: grid names to
// beats, and a scale op's key to the pitch classes the task snaps to.
import { gridBeats } from './grid.js';

// Semitones above the root, by scale type.
export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
  melodicMinor: [0, 2, 3, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10],
  majorPentatonic: [0, 2, 4, 7, 9],
  minorPentatonic: [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
};

const LETTERS = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

// "C", "F#", "Bb", "A♭", "c♯" or 0..11 -> pitch class 0..11; null if it is not one.
export function pitchClass(root) {
  if (typeof root === 'number') return Number.isInteger(root) && root >= 0 && root <= 11 ? root : null;
  const m = /^\s*([A-Ga-g])\s*([#♯b♭]*)/.exec(String(root ?? ''));
  if (!m) return null;
  let pc = LETTERS[m[1].toUpperCase()];
  for (const ch of m[2]) pc += ch === '#' || ch === '♯' ? 1 : -1;
  return ((pc % 12) + 12) % 12;
}

export function scalePitchClasses(root, scaleType = 'major') {
  const pc = pitchClass(root);
  if (pc === null) throw new Error(`scale root must be a note name like "C", "F#" or "Bb", or 0..11 (got ${JSON.stringify(root)})`);
  const steps = SCALES[scaleType];
  if (!steps) throw new Error(`scaleType must be one of ${Object.keys(SCALES).join(', ')}`);
  return steps.map((s) => (pc + s) % 12).sort((a, b) => a - b);
}

// The song's key from the bridge's songKey answer (the transport's KeySignature
// parameters: name like "A♭", scale "Major"/"Minor", list 26 = "-" no key).
// Returns { root, scaleType } or null when the song has no key.
export function keyFromTransport(k) {
  if (!k || !k.name) return null;
  const scaleText = String(k.scale?.text ?? '').toLowerCase();
  const scaleType = scaleText.startsWith('maj') ? 'major' : scaleText.startsWith('min') ? 'minor'
    : k.scale?.value === 1 ? 'major' : k.scale?.value === 2 ? 'minor' : null;
  const name = String(k.name.text ?? '');
  if (!scaleType || name.trim() === '-' || k.list?.value === 26) return null;
  const root = pitchClass(name) ?? pitchClass(k.root?.text);
  return root === null ? null : { root, scaleType };
}

const keyName = (root, scaleType) => `${NAMES[root]} ${scaleType}`;

// ops as the tool takes them -> { ops for the task, keys: what each scale op used }.
// readSongKey: async () => the bridge's songKey answer (may throw).
export async function prepareNoteOps(ops, readSongKey) {
  let songKey;
  const keys = [];
  const out = [];
  for (const o of ops) {
    const op = { ...o };
    if (op.op === 'quantize' && op.grid !== undefined) op.grid = gridBeats(op.grid);
    if (op.op === 'fixedLength') {
      if (op.length === undefined) throw new Error('fixedLength needs length: beats or a grid like "1/16"');
      op.length = gridBeats(op.length);
    }
    if (op.op === 'humanize') {
      for (const k of ['timing', 'length']) if (typeof op[k] === 'string') op[k] = gridBeats(op[k]);
    }
    if (op.op === 'legato' && typeof op.overlap === 'string') {
      const neg = op.overlap.trim().startsWith('-');
      op.overlap = (neg ? -1 : 1) * gridBeats(op.overlap.trim().replace(/^[-+]/, ''));
    }
    if (op.op === 'scale' && !op.pitchClasses) {
      if (op.root !== undefined) {
        const scaleType = op.scaleType || 'major';
        op.pitchClasses = scalePitchClasses(op.root, scaleType);
        keys.push({ source: 'given', key: keyName(pitchClass(op.root), scaleType), pitchClasses: op.pitchClasses });
      } else if (op.scaleType) {
        throw new Error('scale: give root with scaleType (or neither, to use the song key)');
      } else {
        if (songKey === undefined) {
          try { songKey = keyFromTransport(await readSongKey()); } catch { songKey = null; }
        }
        if (songKey) {
          op.pitchClasses = scalePitchClasses(songKey.root, songKey.scaleType);
          keys.push({ source: 'song', key: keyName(songKey.root, songKey.scaleType), pitchClasses: op.pitchClasses });
        } else {
          keys.push({ source: 'editor', key: null, note: "the song has no key signature (or this bridge cannot read it); using the editor's scale" });
        }
      }
      delete op.root;
      delete op.scaleType;
    }
    out.push(op);
  }
  return { ops: out, keys };
}
