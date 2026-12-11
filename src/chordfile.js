// song_chords / song_chord_edit, and the chord edit live_reload_song applies:
// the chord track of a saved song, read, estimated from its notes, or written.
// The format and the estimation are in chords.js (ported from studio-one-file).
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { Archive } from './instruments.js';
import { backupPath } from './reload.js';
import { readSong, buildTimeline } from './song.js';
import { parseXml } from './xml.js';
import { parseChordName, writeChordEvents, readChordTrack, estimateKey, estimateChords, mergeChords, harmonicNotes, chordName, CHORD_TEMPLATES } from './chords.js';

export const SONG_XML = 'Song/song.xml';

const round = (n) => Math.round(n * 1000) / 1000;


// The key to spell chords in: the song's first key signature with a key set (Studio One 5.5 writes root="0" scale="" when none is).
const keyFifthsOf = (song) => song.keySignatures.find((k) => k.key)?.fifths;

// What song_chords returns: the chord track, the key signatures and, with
// analyze, the key and chords the notes suggest.
export function songChords(path, { analyze = false, tracks, half = false } = {}) {
  const song = readSong(path);
  const out = {
    song: song.title,
    keySignatures: song.keySignatures,
    chordTrack: song.chords === null ? null : song.chords,
    ...(song.chords === null ? { note: 'this song has no chord track (open it in Studio One with View > Open Chord Track, add a chord, and save)' } : {}),
  };
  if (analyze) out.analysis = analyzeSong(song, { tracks, half });
  return out;
}

function analyzeSong(song, { tracks, half }) {
  const t = timelineOf(song);
  const { notes, tracks: used } = harmonicNotes(song, { tracks });
  if (!notes.length) return { tracks: used, note: tracks?.length ? `no notes on tracks matching ${tracks.join(', ')}` : 'the song has no instrument notes to analyse (drum tracks are left out)' };
  const key = estimateKey(notes);
  const keyFifths = keyFifthsOf(song) ?? key.fifths;
  const segments = estimateChords(notes, t, { half });
  return {
    tracks: used,
    key,
    chords: segments.map((s) => ({
      chord: s.root === undefined ? 'N.C.' : chordName(s.root, s.quality, keyFifths, s.bass),
      ...t.span(s.startBeats, s.lengthBeats),
      ...(s.confidence !== undefined ? { confidence: s.confidence } : {}),
      ...(s.carried ? { carried: true } : {}),
    })),
  };
}

const timelineOf = (song) => song._t;

// chords: [{ chord: "Am7", at: "5" | "5.3" | seconds, until?: same }]. An
// omitted until runs to the next chord; the last chord runs to the end of its bar.
export function planChords(chords, t) {
  const items = chords.map((c, i) => {
    const parsed = parseChordName(c.chord);
    if (parsed.bass !== null && parsed.bass !== parsed.root) throw new Error(`${c.chord}: slash chords cannot be written to the chord track yet (its bass note format is unknown); give ${c.chord.split('/')[0]}`);
    let start;
    try {
      start = t.toBeats(c.at);
    } catch (e) {
      throw new Error(`chord ${i + 1} (${c.chord}): ${e.message}`);
    }
    return { ...parsed, startBeats: start, until: c.until === undefined ? undefined : t.toBeats(c.until), name: c.chord };
  });
  items.sort((a, b) => a.startBeats - b.startBeats);
  for (let i = 1; i < items.length; i++) {
    if (Math.abs(items[i].startBeats - items[i - 1].startBeats) < 1e-6) throw new Error(`two chords start at the same place (${items[i - 1].name} and ${items[i].name})`);
  }
  return items.map((c, i) => {
    const next = items[i + 1]?.startBeats;
    let end = c.until;
    if (end === undefined) end = next ?? t.barStarts(c.startBeats + 1e-6).find((b) => b > c.startBeats + 1e-6);
    if (next !== undefined && end > next + 1e-6) throw new Error(`${c.name} runs past the start of the next chord`);
    if (!(end > c.startBeats)) throw new Error(`${c.name} must end after it starts`);
    return { root: c.root, quality: c.quality, startBeats: c.startBeats, lengthBeats: end - c.startBeats };
  });
}

// Write the chord track of a song buffer. edits: { chords } (replace the chord
// track with these), { from_notes: true, tracks?, half? } (replace it with the
// chords the notes suggest), or { clear: true }. Returns the new buffer and what
// the track now holds.
export function chordEdit(buf, { chords, from_notes = false, clear = false, tracks, half = false } = {}, { path = 'song.song' } = {}) {
  const given = [chords?.length ? 'chords' : null, from_notes ? 'from_notes' : null, clear ? 'clear' : null].filter(Boolean);
  if (given.length !== 1) throw new Error('give exactly one of chords, from_notes or clear');
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const keyFifths = keyFifthsOf(song);
  let plan;
  let analysis;
  if (clear) plan = [];
  else if (from_notes) {
    analysis = analyzeSong(song, { tracks, half });
    if (!analysis.chords) throw new Error(analysis.note);
    plan = mergeChords(estimateChords(harmonicNotes(song, { tracks }).notes, t, { half }));
  } else plan = planChords(chords, t);

  const zip = new Archive(buf);
  const xml = zip.text(SONG_XML);
  if (xml === null) throw new Error(`no ${SONG_XML} in the song`);
  const next = writeChordEvents(xml, plan, keyFifths ?? analysis?.key.fifths ?? 0);
  const written = readChordTrack(parseXml(next), buildTimeline(parseXml(next)));
  if (!written || written.events.length !== plan.length) throw new Error('the written chord track did not read back as written; nothing was saved');
  zip.set(SONG_XML, next);
  return {
    buffer: zip.toBuffer(),
    chords: written.events.map((e) => ({ chord: e.chord, bar: e.start.bar, beat: e.start.beat, lengthBeats: round(e.lengthBeats) })),
    replaced: song.chords?.length || 0,
    ...(analysis ? { from: { tracks: analysis.tracks, key: analysis.key.key } } : {}),
  };
}

// A closed song on disk, keeping the old file as "<song> before-chords.song.bak".
export function fileChordEdit(path, edits) {
  const { buffer, ...report } = chordEdit(readFileSync(path), edits, { path });
  const backup = backupPath(path, 'chords');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}

export const QUALITIES = Object.values(CHORD_TEMPLATES).map(([, s]) => s || '(major)');
