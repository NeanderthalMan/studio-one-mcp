// Pitch names (Studio One's drum maps): read a track's names, apply a set of
// names to it, and turn a name such as "Kick" or "Snare" into a MIDI note
// number (so-97c.6).
//
// Why the saved song: Studio One 5.5.2 lets a script read a track's names
// (MusicPartFunctions.createPitchNameList(track), the bridge's pitchNames op)
// and fill a detached list from a .pitchlist file, but nothing a script can
// call puts names on a track (so-97c.1). Studio One 5 has no separate drum map:
// Drum View and the drum editor use these names.
//
// Format (from the factory "House Techno" templates that ship with Studio One
// 5.5.2): in Song/song.xml, each instrument track carries
//   <MediaTrack mediaType="Music" ...>
//     <UID x:id="channelID" .../>
//     <Attributes x:id="AutomationRegionList" .../>
//     <Attributes x:id="attributes" drumMode="1" pitchScaleCenter="60" ...>
//       <Music.PitchNameList x:id="pitchNameFallbacks" triggerMode="1">
//         <Music.PitchName pitch="60" name="Kicks 1" color="FF018CF4"/>
//       </Music.PitchNameList>
//     </Attributes>
//     <List x:id="Events">...
// A track without names has an empty <Music.PitchNameList x:id="pitchNameFallbacks"/>,
// or (songs saved before the track was ever opened in an editor) no
// x:id="attributes" element at all. drumMode="1" opens the editor in Drum View.
// NOT LOADED by Studio One 5.5.2 (so-97c.9): a song written this way opens in
// Drum View with unnamed rows, and the next save drops the list (drumMode
// stays). The template's Impact tracks get their names from Impact itself.
// so-97c.11 is finding where user-set names are kept.
//
// A .pitchlist file (Studio One's own Pitch Names presets) is the same list as
// a file: <Music.PitchNameList><Music.PitchName pitch="36" name="Bass Drum"/>...
//
// "Fallbacks": an instrument that publishes its own names (Impact XT does) may
// show those over these. These are what the track shows for any other
// instrument, and what Studio One saved for the factory templates' Impact
// tracks.
import { readFileSync, writeFileSync, copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { Archive } from './instruments.js';
import { backupPath } from './reload.js';
import { mediaTracks, pickTrack } from './audioimport.js';
import { presetRoots, envPaths } from './paths.js';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unesc(m[1]) : undefined;
};
function setAttr(tag, name, value) {
  const re = new RegExp(`\\s${name}="[^"]*"`);
  if (value === undefined) return tag.replace(re, '');
  if (re.test(tag)) return tag.replace(re, ` ${name}="${esc(value)}"`);
  return tag.replace(/\s*(\/?)>$/, (m, slash) => ` ${name}="${esc(value)}"${slash}>`);
}

// ---- note names ---------------------------------------------------------------------

// Studio One numbers octaves so that MIDI 60 is C3.
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (p) => `${NOTE_NAMES[p % 12]}${Math.floor(p / 12) - 2}`;

// "C3" -> 60, "F#1" -> 42, "Bb-1" -> 10; null when it is not a note name.
export function parseNoteName(s) {
  const m = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(String(s).trim());
  if (!m) return null;
  const base = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }[m[1].toLowerCase()];
  const p = base + (m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0) + (Number(m[3]) + 2) * 12;
  return p >= 0 && p <= 127 ? p : null;
}

// ---- pitch-name lists -------------------------------------------------------------

// [{ pitch, name, color? }] from the inside of a <Music.PitchNameList>, in pitch order.
function parseEntries(text) {
  const out = [];
  for (const m of String(text).matchAll(/<Music\.PitchName\b[^>]*>/g)) {
    const pitch = Number(attr(m[0], 'pitch'));
    if (!Number.isInteger(pitch) || pitch < 0 || pitch > 127) continue;
    const color = attr(m[0], 'color');
    out.push({ pitch, name: attr(m[0], 'name') ?? '', ...(color ? { color } : {}) });
  }
  return out.sort((a, b) => a.pitch - b.pitch);
}

// A .pitchlist file's text -> [{ pitch, name, color? }].
export function parsePitchList(text) {
  if (!/<Music\.PitchNameList\b/.test(String(text))) throw new Error('not a pitch-name list (no <Music.PitchNameList>)');
  return parseEntries(text);
}

// A .pitchlist file, as Studio One writes one.
export function writePitchList(names) {
  const lines = names.map((n) => `\t<Music.PitchName pitch="${n.pitch}" name="${esc(n.name)}"${n.color ? ` color="${esc(n.color)}"` : ''}/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Music.PitchNameList>\n${lines.join('\n')}\n</Music.PitchNameList>\n`;
}

// Studio One's factory "GM Drums" set (presets/User Presets/Pitch Names/GM
// Drums.pitchlist in 5.5.2), so a set is there without Studio One installed.
const GM = [
  'Acoustic Bass Drum', 'Bass Drum', 'Side Stick', 'Acoustic Snare', 'Hand Clap', 'Electric Snare', 'Low Floor Tom', 'Closed HiHat',
  'High Floor Tom', 'Pedal HiHat', 'Low Tom', 'Open HiHat', 'Low Middle Tom', 'High Middle Tom', 'Crash Cymbal 1', 'High Tom',
  'Ride Cymbal 1', 'Chinese Cymbal', 'Ride Bell', 'Tambourine', 'Splash Cymbal', 'Cowbell', 'Crash Cymbal 2', 'Vibraslap',
  'Ride Cymbal 2', 'High Bongo', 'Low Bongo', 'Mute High Conga', 'Open High Conga', 'Low Conga', 'High Timbale', 'Low Timbale',
  'High Agogo', 'Low Agogo', 'Cabasa', 'Maracas', 'Short Whistle', 'Long Whistle', 'Short Guiro', 'Long Guiro',
  'Claves', 'High Wood Block', 'Low Wood Block', 'Mute Cuica', 'Open Cuica', 'Mute Triangle', 'Open Triangle',
];
export const GM_DRUMS = GM.map((name, i) => ({ pitch: 35 + i, name }));

// Folders that hold .pitchlist files: STUDIO_ONE_PITCH_NAMES, else "Pitch
// Names" under each preset root (the user's, then the factory "User Presets").
export function pitchSetDirs() {
  if (process.env.STUDIO_ONE_PITCH_NAMES) return envPaths('STUDIO_ONE_PITCH_NAMES').filter(existsSync);
  const out = [];
  for (const r of presetRoots()) for (const sub of ['Pitch Names', 'User Presets/Pitch Names']) if (existsSync(join(r, sub))) out.push(join(r, sub));
  return out;
}

// Every pitch-name set: the .pitchlist files found, then the built-in GM Drums
// when no file of that name was found. [{ name, file|null, count }]
export function listPitchSets({ dirs = pitchSetDirs() } = {}) {
  const sets = [];
  for (const d of dirs) {
    let files = [];
    try {
      files = readdirSync(d).filter((f) => extname(f).toLowerCase() === '.pitchlist');
    } catch {
      continue;
    }
    for (const f of files.sort()) {
      const file = join(d, f);
      try {
        sets.push({ name: basename(f, extname(f)), file, names: parsePitchList(readFileSync(file, 'utf8')) });
      } catch {
        // not a pitch list after all: leave it out
      }
    }
  }
  if (!sets.some((s) => s.name.toLowerCase() === 'gm drums')) sets.push({ name: 'GM Drums', file: null, names: GM_DRUMS });
  return sets;
}

// A set by name (case-insensitive, then a unique part of a name) or a
// .pitchlist path. -> { name, file|null, names }
export function findPitchSet(set, { dirs } = {}) {
  const s = String(set).trim();
  if (/\.pitchlist$/i.test(s) || s.includes('/')) {
    if (!existsSync(s)) throw new Error(`no pitch-name file at ${s}`);
    return { name: basename(s, extname(s)), file: s, names: parsePitchList(readFileSync(s, 'utf8')) };
  }
  const sets = listPitchSets({ dirs });
  const lc = s.toLowerCase();
  let hits = sets.filter((x) => x.name.toLowerCase() === lc);
  if (!hits.length) hits = sets.filter((x) => x.name.toLowerCase().includes(lc));
  if (hits.length === 1 || (hits.length > 1 && hits[0].name.toLowerCase() === lc)) return hits[0];
  const all = sets.map((x) => JSON.stringify(x.name)).join(', ');
  throw new Error(hits.length ? `pitch-name set ${JSON.stringify(s)} is ambiguous: ${hits.map((x) => JSON.stringify(x.name)).join(', ')}` : `no pitch-name set ${JSON.stringify(s)}; there are ${all} (or give a .pitchlist path)`);
}

// ---- names to pitches -------------------------------------------------------------

// What a drummer calls a sound -> names a set may use for it, best first.
const ALIASES = {
  kick: ['kick', 'kick 1', 'kicks 1', 'bass drum', 'bass drum 1', 'acoustic bass drum'],
  bd: ['bass drum', 'kick'],
  snare: ['snare', 'snare 1', 'acoustic snare', 'electric snare'],
  sd: ['acoustic snare', 'snare'],
  clap: ['clap', 'hand clap', 'claps'],
  rim: ['side stick', 'rimshot', 'rim'],
  hat: ['closed hihat', 'closed hi-hat', 'closed hat', 'hihat', 'hi-hat'],
  hihat: ['closed hihat', 'closed hi-hat', 'hihat', 'hi-hat'],
  'closed hat': ['closed hihat', 'closed hi-hat'],
  ch: ['closed hihat', 'closed hi-hat'],
  'open hat': ['open hihat', 'open hi-hat'],
  oh: ['open hihat', 'open hi-hat'],
  'pedal hat': ['pedal hihat', 'pedal hi-hat'],
  crash: ['crash', 'crash cymbal 1', 'crash 1'],
  ride: ['ride', 'ride cymbal 1', 'ride 1'],
  tom: ['low tom', 'tom'],
};
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const squash = (s) => norm(s).replace(/ /g, '');

// A pitch from a MIDI number, a note name ("C1", "F#1") or a pitch name in
// `names` ("Kick", "Snare", "Closed HiHat"). `what` prefixes errors.
export function resolvePitch(value, names = [], what = 'pitch') {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 127) throw new Error(`${what}: a MIDI note number is 0-127, not ${value}`);
    return value;
  }
  const s = String(value ?? '').trim();
  if (!s) throw new Error(`${what}: give a MIDI note number, a note name like C1, or a pitch name`);
  if (/^\d+$/.test(s)) return resolvePitch(Number(s), names, what);
  const note = parseNoteName(s);
  if (note !== null) return note;
  const named = names.filter((n) => n.name);
  if (!named.length) throw new Error(`${what}: ${JSON.stringify(s)} is not a note name, and the track has no pitch names to look it up in (apply a set such as "GM Drums" with song_pitch_name_edit, or give a MIDI note number)`);
  const exact = (n) => named.filter((x) => norm(x.name) === n || squash(x.name) === n.replace(/ /g, ''));
  let hits = exact(norm(s));
  if (!hits.length) for (const a of ALIASES[norm(s)] || []) if ((hits = exact(a)).length) break;
  if (!hits.length) hits = named.filter((x) => squash(x.name).includes(squash(s)));
  const pitches = [...new Set(hits.map((x) => x.pitch))];
  if (pitches.length === 1) return pitches[0];
  if (pitches.length > 1) throw new Error(`${what}: ${JSON.stringify(s)} matches more than one pitch name: ${hits.map((x) => `${x.pitch} ${JSON.stringify(x.name)}`).join(', ')}`);
  throw new Error(`${what}: no pitch name matches ${JSON.stringify(s)}; the track's names are ${named.map((x) => `${x.pitch} ${JSON.stringify(x.name)}`).join(', ')}`);
}

// ---- in a song ----------------------------------------------------------------------

const asText = (zip, name) => {
  const t = zip.text(name);
  if (t === null) throw new Error(`no ${name} in the song`);
  return t;
};

function musicTrack(xml, name) {
  const tracks = mediaTracks(xml).filter((t) => t.mediaType === 'Music');
  const tr = pickTrack(tracks, name);
  if (!tr) throw new Error(`no instrument track named ${name}; there are ${tracks.map((t) => JSON.stringify(t.name)).join(', ') || 'none'}`);
  return tr;
}

// Where the track's own x:id="attributes" element and its pitch list sit.
// Only the track's head is searched: events inside it carry x:id="attributes"
// elements of their own.
function locate(xml, tr) {
  if (tr.selfClosing) return { headEnd: null };
  const close = tr.end - '</MediaTrack>'.length;
  const list = xml.indexOf('<List', tr.openEnd);
  const headEnd = list >= 0 && list < close ? list : close;
  const head = xml.slice(tr.openEnd, headEnd);
  const am = /<Attributes x:id="attributes"[^>]*?(\/?)>/.exec(head);
  if (!am) return { headEnd };
  const aStart = tr.openEnd + am.index;
  const aOpenEnd = aStart + am[0].length;
  const aEnd = am[1] ? aOpenEnd : xml.indexOf('</Attributes>', aOpenEnd) + '</Attributes>'.length;
  const loc = { headEnd, attrs: { start: aStart, openEnd: aOpenEnd, end: aEnd, tag: am[0], selfClosing: !!am[1] } };
  if (!am[1]) {
    const body = xml.slice(aOpenEnd, aEnd);
    const lm = /<Music\.PitchNameList x:id="pitchNameFallbacks"[^>]*?(\/?)>/.exec(body);
    if (lm) {
      const start = aOpenEnd + lm.index;
      const openEnd = start + lm[0].length;
      const end = lm[1] ? openEnd : xml.indexOf('</Music.PitchNameList>', openEnd) + '</Music.PitchNameList>'.length;
      loc.list = { start, openEnd, end, tag: lm[0] };
    }
  }
  return loc;
}

function readTrack(xml, tr) {
  const loc = locate(xml, tr);
  const names = loc.list ? parseEntries(xml.slice(loc.list.start, loc.list.end)) : [];
  const dm = loc.attrs ? attr(loc.attrs.tag, 'drumMode') : undefined;
  return { track: tr.name, drumMode: dm === '1', names: names.map((n) => ({ ...n, note: noteName(n.pitch) })) };
}

// Every instrument track's pitch names (or one track's) from a song buffer.
export function readPitchNames(buf, { track } = {}) {
  const xml = asText(new Archive(buf), 'Song/song.xml');
  const trs = track ? [musicTrack(xml, track)] : mediaTracks(xml).filter((t) => t.mediaType === 'Music');
  return trs.map((tr) => readTrack(xml, tr));
}

// The names one track has in a song buffer, for resolvePitch.
export function trackPitchNames(buf, track) {
  try {
    return readPitchNames(buf, { track })[0].names;
  } catch {
    return [];
  }
}

export function songPitchNames(path, { track } = {}) {
  const tracks = readPitchNames(readFileSync(path), { track });
  return { file: path, tracks: track ? tracks : tracks.map((t) => (t.names.length ? t : { track: t.track, drumMode: t.drumMode, names: [] })) };
}

function listXml(names, oldTag) {
  let open = oldTag ? oldTag.replace(/\s*\/>$/, '>') : '<Music.PitchNameList x:id="pitchNameFallbacks">';
  if (!names.length) return open.replace(/>$/, '/>');
  const body = names.map((n) => `<Music.PitchName pitch="${n.pitch}" name="${esc(n.name)}"${n.color ? ` color="${esc(n.color)}"` : ''}/>`).join('');
  return `${open}${body}</Music.PitchNameList>`;
}

// Write `names` (and drumMode) onto a track in song.xml.
function writeTrack(xml, tr, names, drumMode) {
  const loc = locate(xml, tr);
  const dm = drumMode === undefined ? undefined : drumMode ? '1' : '0';
  if (tr.selfClosing) {
    const open = tr.open.replace(/\s*\/>$/, '>');
    return xml.slice(0, tr.start) + `${open}<Attributes x:id="attributes"${dm ? ` drumMode="${dm}"` : ''}>${listXml(names)}</Attributes></MediaTrack>` + xml.slice(tr.end);
  }
  if (!loc.attrs) {
    const el = `<Attributes x:id="attributes"${dm ? ` drumMode="${dm}"` : ''}>${listXml(names)}</Attributes>`;
    return xml.slice(0, loc.headEnd) + el + xml.slice(loc.headEnd);
  }
  let tag = loc.attrs.tag;
  if (dm) tag = setAttr(tag, 'drumMode', dm);
  if (loc.attrs.selfClosing) {
    return xml.slice(0, loc.attrs.start) + tag.replace(/\s*\/>$/, '>') + listXml(names) + '</Attributes>' + xml.slice(loc.attrs.end);
  }
  if (loc.list) {
    return xml.slice(0, loc.attrs.start) + tag + xml.slice(loc.attrs.openEnd, loc.list.start) + listXml(names, loc.list.tag) + xml.slice(loc.list.end);
  }
  return xml.slice(0, loc.attrs.start) + tag + listXml(names) + xml.slice(loc.attrs.openEnd);
}

// A color as Studio One stores it (AARRGGBB hex) from "#RRGGBB", "RRGGBB" or "AARRGGBB".
function color(c, what) {
  if (c === undefined || c === null || c === '') return undefined;
  const s = String(c).replace(/^#/, '').toUpperCase();
  if (/^[0-9A-F]{6}$/.test(s)) return `FF${s}`;
  if (/^[0-9A-F]{8}$/.test(s)) return s;
  throw new Error(`${what}: color is hex like "#E04040" or "FFE04040", not ${JSON.stringify(c)}`);
}

// Apply pitch names to one instrument track in a song buffer.
// edit: { track, set?, names?: [{ pitch, name, color? }], clear?, drum_mode? }
//  - set: replace the track's names with a set's (a name from listPitchSets, or a .pitchlist path)
//  - clear: remove the track's names first
//  - names: on top of that (or of the names the track has): set these pitches;
//    name "" removes a pitch's name. pitch may be a note name ("C1").
//  - drum_mode: open the track's editor in Drum View (true) or the piano roll (false)
// Returns the new buffer and the track's names as read back from it.
export function pitchNameEdit(buf, edit = {}, { dirs } = {}) {
  const { track, set, names = [], clear = false, drum_mode } = edit;
  if (set === undefined && !clear && !names.length && drum_mode === undefined) throw new Error('give set, names, clear or drum_mode to change');
  if (set !== undefined && clear) throw new Error('set already replaces the names; give set or clear, not both');
  const zip = new Archive(buf);
  let xml = asText(zip, 'Song/song.xml');
  const tr = musicTrack(xml, track);
  const before = readTrack(xml, tr);
  const strip = ({ note, ...n }) => n;
  let base;
  let from = null;
  if (set !== undefined) {
    const s = findPitchSet(set, { dirs });
    base = s.names.map((n) => ({ ...n }));
    from = { set: s.name, file: s.file };
  } else base = clear ? [] : before.names.map(strip);
  const map = new Map(base.map((n) => [n.pitch, n]));
  names.forEach((n, i) => {
    const what = `names[${i}]`;
    const pitch = typeof n.pitch === 'number' ? resolvePitch(n.pitch, [], what) : parseNoteName(n.pitch) ?? resolvePitch(n.pitch, [...map.values()], what);
    if (typeof n.name !== 'string') throw new Error(`${what}: name is text ("" removes the pitch's name)`);
    const name = n.name.trim();
    if (!name) {
      map.delete(pitch);
      return;
    }
    const c = color(n.color, what) ?? map.get(pitch)?.color;
    map.set(pitch, { pitch, name, ...(c ? { color: c } : {}) });
  });
  const list = [...map.values()].sort((a, b) => a.pitch - b.pitch);
  xml = writeTrack(xml, tr, list, drum_mode);
  zip.set('Song/song.xml', xml);
  const buffer = zip.toBuffer();

  // Read it back before keeping it.
  const back = readPitchNames(buffer, { track: tr.name })[0];
  const same = back.names.length === list.length && back.names.every((n, i) => n.pitch === list[i].pitch && n.name === list[i].name);
  if (!same || (drum_mode !== undefined && back.drumMode !== !!drum_mode)) throw new Error(`the pitch names did not read back on ${tr.name}; nothing was written`);
  return { buffer, track: tr.name, ...(from ? { from } : {}), before: before.names.length, drumMode: back.drumMode, names: back.names };
}

// Several edits in order (song_pitch_name_edit, live_reload_song pitch_names).
export function pitchNameEdits(buf, edits = [], opts = {}) {
  if (!edits.length) throw new Error('give at least one pitch-name edit');
  const pitchNames = [];
  for (const e of edits) {
    const { buffer, ...report } = pitchNameEdit(buf, e, opts);
    buf = buffer;
    pitchNames.push(report);
  }
  return { buffer: buf, pitchNames };
}

// A closed song on disk, keeping the old file as "<song> before-pitchnames.song.bak".
export function filePitchNameEdit(path, edits, opts) {
  const { buffer, ...report } = pitchNameEdits(readFileSync(path), edits, opts);
  const backup = backupPath(path, 'pitchnames');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}

// Note and pattern edits with pitches given by name: each pitch that is not a
// number is looked up in that track's names in `buf`. Returns copies.
export function resolveNoteEdit(buf, e) {
  const has = (arr) => (arr || []).some((n) => n.pitch !== undefined && typeof n.pitch !== 'number');
  if (!has(e.add) && !has(e.update)) return e;
  const names = trackPitchNames(buf, e.track);
  const fix = (arr, key) => arr?.map((n, i) => (n.pitch === undefined || typeof n.pitch === 'number' ? n : { ...n, pitch: resolvePitch(n.pitch, names, `${e.track} ${key}[${i}]`) }));
  return { ...e, add: fix(e.add, 'add'), update: fix(e.update, 'update') };
}

export function resolvePatternEdit(buf, e) {
  if (!(e.variations || []).some((v) => (v.notes || []).some((n) => typeof n.pitch !== 'number'))) return e;
  const names = trackPitchNames(buf, e.track);
  return {
    ...e,
    variations: e.variations.map((v, vi) => (v.notes ? { ...v, notes: v.notes.map((n, i) => (typeof n.pitch === 'number' ? n : { ...n, pitch: resolvePitch(n.pitch, names, `${e.track} variation ${vi + 1} note ${i + 1}`) })) } : v)),
  };
}
