// Notes in an instrument part of a saved song: read with their ids, and added,
// deleted and changed in the part's own file in the .song,
// Performances/<track>/<part>(n).musicx (so-5nm.3). The closed song is edited
// on disk (song_note_edit); the open one through live_reload_song.
//
// Ported from studio-one-file (songfile/musicx.py, songfile/editing.py),
// https://github.com/halkawasemi/studio-one-file
// Copyright (c) 2026 halkawasemi. MIT License; ported with the author's
// permission (studio-one-mcp issue #5).
//
// Format (theirs, checked against test/fixtures/ccprobe.song saved by Studio
// One 5.5.2): the musicx is UBJSON { timeFormat, events: [note...], envelopes }.
// A note is { start?, pitch, noteId, length, velocity }, in that key order:
// start and length in clip beats as float64 (start is left out at 0), pitch an
// integer, velocity 0..1 as float64 holding a float32 (100 is 100/127).
// Their rules for an edit: note events stay sorted by start, existing noteIds
// are never renumbered, a new note gets the largest id + 1. Songs from Studio
// One 4 have no noteId; those notes are numbered in file order, as theirs does.
// Every byte the edit does not change is kept as Studio One wrote it: only the
// events array is rebuilt, from the old bytes of each note it keeps unchanged.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { Archive } from './instruments.js';
import { backupPath } from './reload.js';
import { readSong } from './song.js';
import { decodeUbjson, encodeUbjson, spansAt } from './ubjson.js';
import { partsOf, performanceOf, controllerEdit } from './controllers.js';

const EPS = 1e-6;
const NOTE_KEYS = ['start', 'pitch', 'noteId', 'length', 'velocity'];
const FLOATS = new Set(['start', 'length', 'velocity']);
const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const isNote = (e) => e && typeof e === 'object' && typeof e.pitch === 'number';

// MIDI velocity 1..127 <-> the stored 0..1 (a float32, as Studio One writes it).
export const velocityToRaw = (v) => Math.fround(Math.max(0, Math.min(127, Math.round(v))) / 127);
export const velocityFromRaw = (raw) => Math.round((raw ?? 0) * 127);

// One note's bytes: Studio One's key order, start left out at 0, any key it
// had that is not one of ours kept after them.
export function encodeNote(note) {
  const o = {};
  for (const k of NOTE_KEYS) {
    if (k === 'start' && !(Math.abs(note.start ?? 0) > EPS)) continue;
    if (note[k] !== undefined) o[k] = note[k];
  }
  for (const k of Object.keys(note)) if (!(k in o) && k !== 'start') o[k] = note[k];
  return encodeUbjson(o, { floatKeys: FLOATS });
}

// The events of a musicx with each one's bytes and its id (noteId, or the file-order number).
function eventsOf(bytes) {
  const top = spansAt(bytes, 0);
  const entry = top.entries.find((e) => e.key === 'events');
  if (!entry) throw new Error('this part has no events array');
  let n = 0;
  const events = spansAt(bytes, entry.start).items.map((it) => {
    const raw = bytes.subarray(it.start, it.end);
    const ev = decodeUbjson(raw);
    if (!isNote(ev)) return { raw, ev };
    n += 1;
    return { raw, ev, id: ev.noteId ?? n };
  });
  return { entry, events };
}

const noteView = (e, p, t) => ({
  id: e.id,
  pitch: e.ev.pitch,
  velocity: velocityFromRaw(e.ev.velocity),
  ...t.span(p.startBeats + (e.ev.start ?? 0) - p.offset, e.ev.length ?? 0),
});

const inWindow = (beat, p) => beat >= p.offset - EPS && beat < p.offset + p.lengthBeats - EPS;

// Every note of a track's parts (or one part), with its id and song position.
export function readPartNotes(buf, { track, part } = {}, { path = 'song.song' } = {}) {
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  const { track: tr, parts } = partsOf(song, track, part);
  return {
    song: song.title,
    track: tr.name,
    parts: parts.map((p) => {
      const { bytes } = performanceOf(zip, p);
      const notes = eventsOf(bytes).events.filter((e) => e.ev && isNote(e.ev));
      const inside = notes.filter((e) => inWindow(e.ev.start ?? 0, p));
      return {
        part: p.index,
        name: p.name,
        start: p.start,
        lengthBeats: p.lengthBeats,
        ...(p.useCount > 1 ? { shared: `this part's notes are shared with ${p.useCount - 1} other part(s): an edit changes them all` } : {}),
        notes: inside.map((e) => noteView(e, p, t)),
        ...(notes.length > inside.length ? { outsidePart: notes.length - inside.length } : {}),
      };
    }),
  };
}

export function songPartNotes(path, opts) {
  return { file: path, ...readPartNotes(readFileSync(path), opts, { path }) };
}

// ---- writing ------------------------------------------------------------------

function checkPitch(v, what) {
  if (!Number.isInteger(v) || v < 0 || v > 127) throw new Error(`${what}: pitch is a MIDI note number 0-127, not ${v}`);
}
function checkLength(v, what) {
  if (!(typeof v === 'number' && v > 0)) throw new Error(`${what}: length is in beats and must be more than 0, not ${v}`);
}
function checkVelocity(v, what) {
  if (!(typeof v === 'number' && v >= 1 && v <= 127)) throw new Error(`${what}: velocity is 1-127, not ${v}`);
}

// A song position (seconds or "bar.beat") as a clip beat of part p.
function clipBeat(t, p, at, what) {
  let beats;
  try {
    beats = t.toBeats(at);
  } catch (e) {
    throw new Error(`${what}: ${e.message}`);
  }
  return round(beats - p.startBeats + p.offset, 6);
}

// Which part a request is for: the part given, else the one part of the track,
// else (for an add) the part whose span holds the position.
function pickPart(parts, part, t, at, what) {
  if (part !== undefined) return parts[0];
  if (parts.length === 1) return parts[0];
  if (at !== undefined) {
    const beats = t.toBeats(at);
    const hit = parts.filter((p) => beats >= p.startBeats - EPS && beats < p.startBeats + p.lengthBeats - EPS);
    if (hit.length === 1) return hit[0];
    if (!hit.length) throw new Error(`${what}: no part of this track covers ${JSON.stringify(at)}; parts start at beats ${parts.map((p) => round(p.startBeats)).join(', ')}`);
  }
  throw new Error(`${what}: the track has ${parts.length} parts; give part (1-${parts.length}) to say which one the note ids are in`);
}

// Add, delete and change notes in a track's parts in a song buffer.
// edits: { track, part?, add?: [{ at, pitch, length, velocity? }], delete?: [id],
// update?: [{ id, at?, pitch?, length?, velocity? }] }. at is a song position,
// length is in beats, ids are as readPartNotes reports them (per part).
// Returns the new buffer and what was done, read back from the written bytes.
export function noteEdit(buf, { track, part, add = [], delete: del = [], update = [] } = {}, { path = 'song.song' } = {}) {
  if (!add.length && !del.length && !update.length) throw new Error('give notes to add, ids to delete, or notes to update');
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  const { track: tr, parts } = partsOf(song, track, part);

  // Group the requests by the part they land in.
  const plans = new Map();
  const planOf = (p) => {
    if (!plans.has(p.entry)) plans.set(p.entry, { p, add: [], del: [], update: [] });
    return plans.get(p.entry);
  };
  add.forEach((n, i) => {
    const what = `add ${i + 1}`;
    if (n.at === undefined) throw new Error(`${what}: give at, a song position (seconds or "bar.beat")`);
    checkPitch(n.pitch, what);
    checkLength(n.length, what);
    if (n.velocity !== undefined) checkVelocity(n.velocity, what);
    const p = pickPart(parts, part, t, n.at, what);
    const start = clipBeat(t, p, n.at, what);
    if (!inWindow(start, p)) throw new Error(`${what}: ${JSON.stringify(n.at)} is outside part ${p.index} (${p.name}); notes go inside a part`);
    planOf(p).add.push({ start, pitch: n.pitch, length: n.length, velocity: velocityToRaw(n.velocity ?? 100) });
  });
  if (del.length) {
    const p = pickPart(parts, part, t, undefined, 'delete');
    planOf(p).del.push(...del);
  }
  update.forEach((u, i) => {
    const what = `update ${i + 1}`;
    if (!Number.isInteger(u.id)) throw new Error(`${what}: give the id of the note to change (song_part_notes lists them)`);
    if (u.pitch !== undefined) checkPitch(u.pitch, what);
    if (u.length !== undefined) checkLength(u.length, what);
    if (u.velocity !== undefined) checkVelocity(u.velocity, what);
    if ([u.at, u.pitch, u.length, u.velocity].every((v) => v === undefined)) throw new Error(`${what}: give at, pitch, length or velocity to change`);
    const p = pickPart(parts, part, t, undefined, what);
    const start = u.at === undefined ? undefined : clipBeat(t, p, u.at, what);
    if (start !== undefined && !inWindow(start, p)) throw new Error(`${what}: ${JSON.stringify(u.at)} is outside part ${p.index} (${p.name})`);
    planOf(p).update.push({ id: u.id, start, pitch: u.pitch, length: u.length, velocity: u.velocity === undefined ? undefined : velocityToRaw(u.velocity) });
  });

  const results = [];
  for (const { p, add: adds, del: dels, update: ups } of plans.values()) {
    const { bytes, perf } = performanceOf(zip, p);
    const { entry, events } = eventsOf(bytes);
    const ids = new Set(events.filter((e) => e.id !== undefined).map((e) => e.id));
    for (const id of [...dels, ...ups.map((u) => u.id)]) if (!ids.has(id)) throw new Error(`part ${p.index} (${p.name}) has no note with id ${id}; nothing was saved`);
    const dupe = ups.map((u) => u.id).find((id, i, a) => a.indexOf(id) !== i);
    if (dupe !== undefined) throw new Error(`note ${dupe} is updated twice; nothing was saved`);
    const clash = ups.find((u) => dels.includes(u.id));
    if (clash) throw new Error(`note ${clash.id} is both deleted and updated; nothing was saved`);

    const dropped = new Set(dels);
    const byId = new Map(ups.map((u) => [u.id, u]));
    let next = Math.max(0, ...ids) + 1;
    const out = [];
    const added = [];
    for (const e of events) {
      if (e.id === undefined) { out.push(e); continue; }
      if (dropped.has(e.id)) continue;
      const u = byId.get(e.id);
      if (!u) { out.push(e); continue; }
      const ev = { ...e.ev };
      for (const k of ['start', 'pitch', 'length', 'velocity']) if (u[k] !== undefined) ev[k] = u[k];
      out.push({ raw: encodeNote(ev), ev, id: e.id });
    }
    for (const a of adds) {
      const ev = { start: a.start, pitch: a.pitch, noteId: next, length: a.length, velocity: a.velocity };
      added.push(next);
      out.push({ raw: encodeNote(ev), ev, id: next++ });
    }
    // Notes sorted by start (stable), anything else left where it was, as theirs does.
    const notes = out.filter((e) => e.id !== undefined).sort((a, b) => (a.ev.start ?? 0) - (b.ev.start ?? 0));
    let k = 0;
    const ordered = out.map((e) => (e.id !== undefined ? notes[k++] : e));
    const arr = Buffer.concat([Buffer.from('['), ...ordered.map((e) => e.raw), Buffer.from(']')]);
    const written = Buffer.concat([bytes.subarray(0, entry.start), arr, bytes.subarray(entry.end)]);

    // Read it back before keeping it: every other key unchanged, the notes as planned.
    const back = decodeUbjson(written);
    for (const key of Object.keys(perf)) {
      if (key !== 'events' && JSON.stringify(back[key]) !== JSON.stringify(perf[key])) throw new Error(`part ${p.index}: ${key} did not read back unchanged; nothing was saved`);
    }
    const backNotes = (back.events || []).filter(isNote);
    const want = events.filter((e) => e.id !== undefined).length - dels.length + adds.length;
    if (backNotes.length !== want) throw new Error(`part ${p.index}: ${backNotes.length} notes read back, expected ${want}; nothing was saved`);
    zip.set(p.entry, new Uint8Array(written));
    results.push({
      part: p.index,
      name: p.name,
      ...(added.length ? { added } : {}),
      ...(dels.length ? { deleted: dels } : {}),
      ...(ups.length ? { updated: ups.map((u) => u.id) } : {}),
      notes: backNotes.length,
      ...(p.useCount > 1 ? { shared: `notes shared with ${p.useCount - 1} other part(s), which change too` } : {}),
    });
  }
  const buffer = zip.toBuffer();
  const after = readPartNotes(buffer, { track: tr.name, part }, { path });
  return { buffer, track: tr.name, parts: results, readBack: after.parts.filter((q) => results.some((r) => r.part === q.part)) };
}

// A closed song on disk, keeping the old file as "<song> before-notes.song.bak".
export function fileNoteEdit(path, edits) {
  const { buffer, ...report } = noteEdit(readFileSync(path), edits, { path });
  const backup = backupPath(path, 'notes');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}

// The note and controller edits live_reload_song applies to the saved song
// between closing and reopening it: { notes: [noteEdit edits], controllers:
// [controllerEdit edits] }, one entry per track or part, applied in order.
export function partEdits(buf, { notes = [], controllers = [] } = {}, { path = 'song.song' } = {}) {
  const out = {};
  for (const e of notes) {
    const { buffer, ...report } = noteEdit(buf, e, { path });
    buf = buffer;
    (out.notes ||= []).push(report);
  }
  for (const e of controllers) {
    const { buffer, ...report } = controllerEdit(buf, e, { path });
    buf = buffer;
    (out.controllers ||= []).push(report);
  }
  return { buffer: buf, ...out };
}
