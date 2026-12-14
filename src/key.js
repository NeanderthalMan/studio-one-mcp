// live_key: read and set the key of the song open in Studio One (so-97c.3).
//
// Seen on Studio One 5.5.2 (so-97c.1 survey):
//  - The transport's KeySignature has parameters root, scale (0 none, 1 Major,
//    2 Minor), list (0..26) and name. Setting list to 2 set A-flat major (root 4
//    "A♭", name "A♭") as one undo step; list 26 is "-", no key.
//  - The chord track is not reachable from scripts at all, so chords stay on the
//    saved-file route: song_chords, song_chord_edit, live_reload_song chords.
//
// Which list entry is which key was not readable from Studio One. The order used
// here comes from that one point and the shape of the parameters:
//  - 26 keys = 13 major + 13 minor, the usual 13 per mode (Gb/F# both listed).
//  - root 0..15 is a circle-of-fifths index from F-flat, the order of Studio One's
//    own note-name table (ChordFormatter: F♭ C♭ G♭ D♭ A♭ … B♯, in the app binary):
//    A♭ = 4. A♭ at list 2 then puts the majors at Gb (0) .. F# (12) by fifths,
//    and the minors after them, Eb minor (13) .. D# minor (25).
// That is a hypothesis until checked live, so set verifies what Studio One shows
// afterwards and puts the old key back if it is not what was asked for; `index`
// sets a list entry directly, to map the list by hand.
import { keyName } from './chords.js';
import { keyFromTransport, pitchClass } from './noteops.js';

export const NO_KEY = 26;
const MINOR_START = 13;
const LETTER_FIFTHS = { F: -1, C: 0, G: 1, D: 2, A: 3, E: 4, B: 5 };

const OLD_BRIDGE_KEY = 'the Studio One MCP device running in Studio One predates setting the key: run npm run install-device, then restart Studio One';

// "A minor", "F#", "Bb major", "C#m", "e♭ min", "none" -> { fifths, mode, index }
// (fifths: the key signature, 1 = one sharp), or { none: true, index: 26 }.
export function parseKey(text) {
  const s = String(text ?? '').trim();
  if (/^(none|no key|-|–|—)$/i.test(s)) return { none: true, index: NO_KEY, key: null };
  const m = /^([A-Ga-g])\s*([#♯b♭]*)\s*(major|maj|minor|min|m|M)?$/i.exec(s);
  if (!m) throw new Error(`key must be a key like "A minor", "F#", "Bb major", "C#m" or "none" (got ${JSON.stringify(text)})`);
  const q = m[3];
  const mode = q !== undefined && q !== 'M' && /^m(in(or)?)?$/i.test(q) ? 'minor' : 'major';
  let tonic = LETTER_FIFTHS[m[1].toUpperCase()];
  for (const ch of m[2]) tonic += ch === '#' || ch === '♯' ? 7 : -7;
  let fifths = mode === 'minor' ? tonic - 3 : tonic;
  while (fifths > 6) fifths -= 12;
  while (fifths < -6) fifths += 12;
  const index = fifths + (mode === 'minor' ? MINOR_START + 6 : 6);
  const asked = `${m[1].toUpperCase()}${m[2].replace(/♯/g, '#').replace(/♭/g, 'b')} ${mode}`;
  const out = { fifths, mode, index, key: keyName(fifths, mode), pitchClass: pitchClass(m[1] + m[2]) };
  if (out.key !== asked) out.respelled = `${asked} is in the list as ${out.key}`;
  return out;
}

// The key a list entry is assumed to hold (see above), or null for 26.
export function keyAtIndex(index) {
  if (index === NO_KEY) return null;
  return index < MINOR_START ? keyName(index - 6, 'major') : keyName(index - MINOR_START - 6, 'minor');
}

// The bridge's songKey answer as the tool shows it: { key: "A♭ major" | null, ... }.
export function describeKey(k) {
  const t = keyFromTransport(k);
  const name = String(k?.name?.text ?? '');
  return {
    key: t ? `${name.replace(/m$/, '').trim()} ${t.scaleType}` : null,
    name,
    scale: k?.scale?.text ?? null,
    root: k?.root ?? null,
    index: k?.list?.value ?? null,
  };
}

// True when what Studio One shows is the key asked for (or no key, for none).
function matches(k, want) {
  const t = keyFromTransport(k);
  if (want.none) return t === null;
  return !!t && t.root === want.pitchClass && t.scaleType === want.mode;
}

async function setIndex(call, list) {
  try {
    return await call('setSongKey', { list });
  } catch (e) {
    if (/unknown op:? setSongKey\b/.test(String(e.message))) throw new Error(OLD_BRIDGE_KEY);
    throw e;
  }
}

export async function liveKey(call, { action = 'get', key, index } = {}) {
  const chords = 'The chord track cannot be reached live: read it with song_chords, write it with song_chord_edit, or live_reload_song chords for the open song.';
  if (action === 'get') return { ...describeKey(await call('songKey', {})), chords };
  if (action !== 'set') throw new Error(`unknown action ${action}`);
  if ((key === undefined) === (index === undefined)) throw new Error('set needs key (like "A minor", "F#", "none") or index (a key list entry 0..26), not both');
  const want = key !== undefined ? parseKey(key) : null;
  const target = want ? want.index : index;
  if (!Number.isInteger(target) || target < 0 || target > NO_KEY) throw new Error('index must be a whole number from 0 to 26');
  const current = await call('songKey', {});
  if (current?.list?.value === target && (!want || matches(current, want))) {
    return { unchanged: describeKey(current), note: 'That is already the key; nothing set.' };
  }
  const r = await setIndex(call, target);
  const before = describeKey(r.before);
  const after = describeKey(r.after);
  if (want && !matches(r.after, want)) {
    // The list is not in the assumed order: put the old key back (setting is
    // exact; an undo could land on a merged mixer change instead).
    const back = await setIndex(call, r.before.list.value);
    const now = describeKey(back.after);
    throw new Error(`Studio One's key list entry ${target} is ${after.key ?? 'no key'} ("${after.name}"), not ${want.key ?? 'no key'}: the list is not in the order this tool assumes. `
      + `The key was set back to ${now.key ?? 'no key'} (two undo steps are left). Use index to set a list entry directly, and please report this.`);
  }
  const out = { before, after, note: 'One live_undo puts the old key back. This is the key the transport shows; key changes later in the song are read with song_chords (saved file).' };
  if (want?.respelled) out.respelled = want.respelled;
  if (!want) out.assumedKey = keyAtIndex(target);
  return out;
}
