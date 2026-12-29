// Song Setup (sample rate, resolution, start/end, timecode) and the song's
// metadata, read from and written to the saved .song (so-ciz.3).
//
// Studio One 5.5.2's scripts cannot set these (so-ciz.1): File/Document Setup
// always opens its dialog, and the live SongSetup object under
// ://hostapp/DocumentManager/ActiveDocument holds only the dialog's defaults
// until the dialog opens. So, like the other song-file edits, this writes the
// file, and live_set_song_setup runs it inside the save / close / edit / reopen
// pass (reload.js).
//
// Where each value lives, from songs Studio One 5.5.2 saved (test/fixtures/ccprobe.song):
//  - metainfo.xml <Attribute id value>: Document:Title, Document:Creator,
//    Media:Artist, Media:ArtistPage, Media:Genre, Media:Year, Media:BitDepth,
//    Media:SampleRate, Media:FrameType, Media:Length (seconds).
//  - Song/song.xml <Song popup copyrighted masterWithEffects> (0/1 each).
//  - <Attributes x:id="Root" length> (seconds, the End marker's time).
//  - <Attributes x:id="timeContext" sampleRate frameType frameOffset timeOffset barOffset>.
//  - The Marker Track's <MarkerEvent markerType="2"> (Start, `start` left out
//    when 0) and markerType="3" (End), in quarter-note beats.
//
// Not written, on purpose:
//  - The sample rate. Song Setup converts the song's audio when it changes, so a
//    changed number in the file would leave the media at the old rate.
//  - Song Setup's other metadata fields (album, composer, songwriter, arranger,
//    copyright, description, keywords, comment). No saved song here has them
//    filled, so the attribute names they are saved under are not known.
// Every byte the edit does not change is kept as Studio One wrote it.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { Archive } from './instruments.js';
import { backupPath } from './reload.js';
import { readSong } from './song.js';
import { parseXml, kids, byXid, child, num } from './xml.js';

const META = 'metainfo.xml';
const SONG = 'Song/song.xml';
const round = (n, d = 3) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The metadata a tool may set: field name -> metainfo.xml attribute id.
export const METADATA = {
  title: 'Document:Title',
  artist: 'Media:Artist',
  artistPage: 'Media:ArtistPage',
  genre: 'Media:Genre',
  year: 'Media:Year',
  creator: 'Document:Creator',
};
// The <Song> element's flags.
export const SONG_FLAGS = { popup: 'popup', copyrighted: 'copyrighted', masterWithEffects: 'masterWithEffects' };
// timeContext's timecode attributes, written as Studio One stores them.
export const TIMECODE = { frameType: 'frameType', frameOffset: 'frameOffset', timeOffset: 'timeOffset', barOffset: 'barOffset' };
export const BIT_DEPTHS = [16, 24, 32, 64];

const bool = (v) => (v === undefined ? null : v === '1');

function markers(songRoot) {
  const root = byXid(songRoot, 'Root') || child(songRoot, 'Attributes');
  const track = kids(byXid(root, 'Tracks')).find((t) => t.tag === 'MarkerTrack');
  const evs = track ? [...kids(track), ...kids(track, 'List').flatMap((l) => kids(l))].filter((e) => e.tag === 'MarkerEvent') : [];
  return { start: evs.find((e) => e.attrs.markerType === '2'), end: evs.find((e) => e.attrs.markerType === '3') };
}

// Song Setup as the saved song holds it.
export function readSongSetup(buf, { path = 'song.song' } = {}) {
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  const meta = {};
  for (const a of kids(parseXml(zip.text(META) || '<MetaInformation/>'), 'Attribute')) meta[a.attrs.id] = a.attrs.value;
  const doc = parseXml(zip.text(SONG));
  const songEl = doc.tag === 'Song' ? doc : child(doc, 'Song') || doc;
  const root = byXid(songEl, 'Root') || child(songEl, 'Attributes');
  const ctx = byXid(root, 'timeContext');
  const m = markers(songEl);
  const pos = (ev) => (ev ? t.at(num(ev.attrs.start)) : null);

  const metadata = {};
  for (const [field, id] of Object.entries(METADATA)) metadata[field] = meta[id] ?? null;
  const flags = {};
  for (const [field, attr] of Object.entries(SONG_FLAGS)) flags[field] = bool(songEl.attrs[attr]);
  const timecode = {};
  for (const [field, attr] of Object.entries(TIMECODE)) timecode[field] = num(ctx?.attrs[attr], null);
  return {
    sampleRate: num(ctx?.attrs.sampleRate, num(meta['Media:SampleRate'], null)),
    bitDepth: num(meta['Media:BitDepth'], null),
    start: pos(m.start),
    end: pos(m.end),
    lengthSeconds: num(root?.attrs.length, num(meta['Media:Length'], null)),
    timecode,
    metadata,
    ...flags,
    // Other attributes metainfo.xml carries that are not fields above (read-only).
    otherMetadata: Object.fromEntries(
      Object.entries(meta).filter(([id]) => !Object.values(METADATA).includes(id) && !/^Media:(SampleRate|BitDepth|FrameType|Length|Tempo|TimeSignature|KeySignature|TrackCount|TimeFormat)|^Document:(MimeType|FormatVersion|Generator|Notes)$/.test(id)),
    ),
  };
}

export function songSetup(path) {
  return { song: path, ...readSongSetup(readFileSync(path), { path }) };
}

// ---- writing ----------------------------------------------------------------------

// Set (or add) one attribute in the first start tag `tagRe` matches in xml.
function setAttr(xml, tagRe, name, value, what) {
  const m = tagRe.exec(xml);
  if (!m) throw new Error(`${what} is not in the song`);
  const tag = m[0];
  const attrRe = new RegExp(`(\\s${name}=")[^"]*(")`);
  const next = attrRe.test(tag) ? tag.replace(attrRe, `$1${esc(value)}$2`) : tag.replace(/(\s*\/?>)$/, ` ${name}="${esc(value)}"$1`);
  return xml.slice(0, m.index) + next + xml.slice(m.index + tag.length);
}

// Set (or add) <Attribute id="<id>" value="..."/> in metainfo.xml.
function setMeta(xml, id, value) {
  const re = new RegExp(`<Attribute\\s+id="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`);
  if (re.test(xml)) return setAttr(xml, re, 'value', value, id);
  const close = xml.lastIndexOf('</MetaInformation>');
  if (close < 0) throw new Error(`${META} has no MetaInformation element`);
  const indent = /\n([ \t]*)<Attribute/.exec(xml)?.[1] ?? '\t';
  return `${xml.slice(0, close)}${indent}<Attribute id="${id}" value="${esc(value)}"/>\n${xml.slice(close)}`;
}

const numText = (n) => String(round(n, 9));

// The start tag of the Start (2) or End (3) marker.
const markerTag = (type) => new RegExp(`<MarkerEvent\\b(?=[^>]*\\smarkerType="${type}")[^>]*>`);

// edit: { sampleRate?, bitDepth?, start?, end?, timecode?: {...}, metadata?: {...}, popup?, copyrighted?, masterWithEffects? }
// Returns { buffer, changed, setup } with the setup read back from the new bytes.
export function songSetupEdit(buf, edit = {}, { path = 'song.song' } = {}) {
  if (edit.sampleRate !== undefined) {
    throw new Error("The sample rate cannot be changed here: Studio One's Song Setup converts the song's audio when it changes, and editing the number in the file would leave the media at the old rate. Change it in Song > Song Setup by hand.");
  }
  const before = readSongSetup(buf, { path });
  const t = readSong(path, { buffer: buf })._t;
  const zip = new Archive(buf);
  let meta = zip.text(META);
  let song = zip.text(SONG);
  if (meta === null) throw new Error(`${path}: no ${META}`);
  const changed = [];

  const { bitDepth, start, end, timecode = {}, metadata = {} } = edit;
  if (bitDepth !== undefined) {
    if (!BIT_DEPTHS.includes(bitDepth)) throw new Error(`bitDepth is one of ${BIT_DEPTHS.join(', ')}`);
    meta = setMeta(meta, 'Media:BitDepth', String(bitDepth));
    changed.push('bitDepth');
  }

  for (const [field, value] of Object.entries(metadata)) {
    const id = METADATA[field];
    if (!id) throw new Error(`metadata takes ${Object.keys(METADATA).join(', ')}; not ${field}`);
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`metadata.${field} is text`);
    if (field === 'title' && !value.trim()) throw new Error('the title cannot be empty');
    meta = setMeta(meta, id, value);
    changed.push(`metadata.${field}`);
  }

  for (const field of Object.keys(SONG_FLAGS)) {
    if (edit[field] === undefined) continue;
    if (typeof edit[field] !== 'boolean') throw new Error(`${field} is true or false`);
    song = setAttr(song, /<Song\b[^>]*>/, SONG_FLAGS[field], edit[field] ? '1' : '0', 'The <Song> element');
    changed.push(field);
  }

  for (const [field, value] of Object.entries(timecode)) {
    if (!TIMECODE[field]) throw new Error(`timecode takes ${Object.keys(TIMECODE).join(', ')}; not ${field}`);
    if (value === undefined) continue;
    if (!Number.isFinite(value)) throw new Error(`timecode.${field} is a number`);
    if (field !== 'timeOffset' && !Number.isInteger(value)) throw new Error(`timecode.${field} is a whole number`);
    song = setAttr(song, /<Attributes\s+x:id="timeContext"[^>]*>/, TIMECODE[field], numText(value), 'The song\'s timeContext');
    if (field === 'frameType') meta = setMeta(meta, 'Media:FrameType', String(value));
    changed.push(`timecode.${field}`);
  }

  if (start !== undefined || end !== undefined) {
    const startBeats = start !== undefined ? t.toBeats(start) : before.start?.beats ?? 0;
    const endBeats = end !== undefined ? t.toBeats(end) : before.end?.beats;
    if (end !== undefined && !markerTag(3).test(song)) throw new Error('the song has no End marker to move');
    if (start !== undefined && !markerTag(2).test(song)) throw new Error('the song has no Start marker to move');
    if (endBeats !== undefined && endBeats !== null && !(endBeats > startBeats + 1e-9)) {
      throw new Error(`the end (${round(t.beatsToSeconds(endBeats))} s) must be after the start (${round(t.beatsToSeconds(startBeats))} s)`);
    }
    if (start !== undefined) {
      song = setAttr(song, markerTag(2), 'start', numText(startBeats), 'The Start marker');
      changed.push('start');
    }
    if (end !== undefined) {
      song = setAttr(song, markerTag(3), 'start', numText(endBeats), 'The End marker');
      const secs = numText(t.beatsToSeconds(endBeats));
      song = setAttr(song, /<Attributes\s+x:id="Root"[^>]*>/, 'length', secs, 'The song\'s Root');
      meta = setMeta(meta, 'Media:Length', secs);
      changed.push('end');
    }
  }

  if (!changed.length) throw new Error('nothing to change: give bitDepth, start, end, timecode, metadata, popup, copyrighted or masterWithEffects');
  zip.set(META, meta);
  zip.set(SONG, song);
  const buffer = zip.toBuffer();
  // Read it back before keeping it.
  const after = readSongSetup(buffer, { path });
  const check = (ok, what) => {
    if (!ok) throw new Error(`${what} did not read back as written; nothing was saved`);
  };
  if (bitDepth !== undefined) check(after.bitDepth === bitDepth, 'bitDepth');
  for (const [field, value] of Object.entries(metadata)) if (value !== undefined) check(after.metadata[field] === value, `metadata.${field}`);
  for (const field of Object.keys(SONG_FLAGS)) if (edit[field] !== undefined) check(after[field] === edit[field], field);
  for (const [field, value] of Object.entries(timecode)) if (value !== undefined) check(Math.abs(after.timecode[field] - value) < 1e-6, `timecode.${field}`);
  if (start !== undefined) check(Math.abs(after.start.beats - round(t.toBeats(start))) < 1e-3, 'start');
  if (end !== undefined) check(Math.abs(after.end.beats - round(t.toBeats(end))) < 1e-3, 'end');
  return { buffer, changed, setup: after };
}

// A closed song on disk, keeping the old file as "<song> before-setup.song.bak".
export function fileSongSetupEdit(path, edit) {
  const { buffer, ...report } = songSetupEdit(readFileSync(path), edit, { path });
  const backup = backupPath(path, 'setup');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}
