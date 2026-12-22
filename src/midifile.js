// Standard MIDI Files (.mid) in and out of Studio One (so-ooa.3).
//
// Studio One's own MIDI file import and export are not reachable unattended
// (so-ooa.1, on 5.5.2): Song/Import File and Event/Export Selection both open a
// dialog, and there is no Export MIDI File command. So the file is read and
// written here, in Node:
//  - import parses the .mid and puts its notes on instrument tracks through the
//    bridge's part and note ops (live_create_part / live_add_notes), adding a
//    track with live_add_instrument_track when the song has none of that name;
//  - export reads the notes, tempo map and time signatures of a saved .song
//    (song.js) and writes a type 1 file.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { readSong } from './song.js';
import { addInstrumentTrack, createPart, addNotes } from './tracks.js';

const round = (x, d = 4) => Math.round(x * 10 ** d) / 10 ** d;

// ---- reading -------------------------------------------------------------------

// { format, ppq, tracks: [{ index, name, channels, notes: [{ pitch, velocity, channel, beat, length }] }],
//   tempos: [{ beat, bpm }], timeSignatures: [{ beat, numerator, denominator }], lengthBeats }
// Beats are quarter notes from the start of the file.
export function parseMidi(buf) {
  buf = Buffer.from(buf);
  if (buf.length < 14 || buf.toString('latin1', 0, 4) !== 'MThd') throw new Error('not a Standard MIDI File (no MThd header)');
  const headerLen = buf.readUInt32BE(4);
  const format = buf.readUInt16BE(8);
  const ntracks = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (division & 0x8000) throw new Error('SMPTE-timed MIDI files are not supported; save it with a PPQ (ticks per quarter note) division');
  if (format > 2) throw new Error(`unknown MIDI file format ${format}`);
  const ppq = division;
  if (!ppq) throw new Error('the MIDI file has a division of 0 ticks per quarter note');
  const tracks = [];
  const tempos = [];
  const timeSignatures = [];
  let pos = 8 + headerLen;
  let lastTick = 0;
  for (let ti = 0; ti < ntracks && pos + 8 <= buf.length; ti++) {
    const id = buf.toString('latin1', pos, pos + 4);
    const len = buf.readUInt32BE(pos + 4);
    const start = pos + 8;
    const end = Math.min(start + len, buf.length);
    pos = start + len;
    if (id !== 'MTrk') {
      ti--; // an unknown chunk is skipped and does not count as a track
      continue;
    }
    const track = readTrack(buf, start, end, ti);
    lastTick = Math.max(lastTick, track.endTick);
    for (const t of track.tempos) tempos.push(t);
    for (const s of track.timeSignatures) timeSignatures.push(s);
    tracks.push(track);
  }
  const beat = (tick) => round(tick / ppq);
  tempos.sort((a, b) => a.tick - b.tick);
  timeSignatures.sort((a, b) => a.tick - b.tick);
  return {
    format,
    ppq,
    tracks: tracks.map((t) => ({
      index: t.index,
      name: t.name,
      channels: [...new Set(t.notes.map((n) => n.channel))].sort((a, b) => a - b),
      notes: t.notes.map((n) => ({ pitch: n.pitch, velocity: n.velocity, channel: n.channel, beat: beat(n.on), length: beat(n.off - n.on) })),
    })),
    tempos: tempos.map((t) => ({ beat: beat(t.tick), bpm: round(60e6 / t.usPerQuarter, 3) })),
    timeSignatures: timeSignatures.map((s) => ({ beat: beat(s.tick), numerator: s.numerator, denominator: s.denominator })),
    lengthBeats: beat(lastTick),
  };
}

function readTrack(buf, start, end, index) {
  let p = start;
  let tick = 0;
  let status = 0;
  let name = null;
  const notes = [];
  const open = new Map(); // channel*128+pitch -> [{ on, velocity }] (first on, first off)
  const tempos = [];
  const timeSignatures = [];
  const varlen = () => {
    let v = 0;
    for (let i = 0; i < 4; i++) {
      if (p >= end) throw new Error(`MIDI track ${index + 1} ends inside a number`);
      const b = buf[p++];
      v = (v << 7) | (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
    throw new Error(`MIDI track ${index + 1} has a malformed delta time`);
  };
  const close = (key, at) => {
    const list = open.get(key);
    if (!list || !list.length) return;
    const n = list.shift();
    notes.push({ pitch: key & 127, channel: key >> 7, velocity: n.velocity, on: n.on, off: Math.max(at, n.on) });
  };
  while (p < end) {
    tick += varlen();
    if (p >= end) break;
    let b = buf[p];
    if (b & 0x80) {
      p++;
      if (b < 0xf0) status = b; // running status carries channel messages only
    } else {
      if (!status) throw new Error(`MIDI track ${index + 1}: data byte with no status`);
      b = status;
    }
    if (b === 0xff) {
      const type = buf[p++];
      const len = varlen();
      const data = buf.subarray(p, p + len);
      p += len;
      if (type === 0x2f) break;
      if (type === 0x03 && name === null) name = data.toString('latin1').trim();
      else if (type === 0x51 && len === 3) tempos.push({ tick, usPerQuarter: data.readUIntBE(0, 3) });
      else if (type === 0x58 && len >= 2) timeSignatures.push({ tick, numerator: data[0], denominator: 2 ** data[1] });
      continue;
    }
    if (b === 0xf0 || b === 0xf7) {
      const len = varlen(); // not `p += varlen()`: that adds to p as it was before the length
      p += len;
      continue;
    }
    if (b >= 0xf0) throw new Error(`MIDI track ${index + 1}: unexpected status byte 0x${b.toString(16)}`);
    const kind = b & 0xf0;
    const channel = b & 0x0f;
    const d1 = buf[p++];
    const d2 = kind === 0xc0 || kind === 0xd0 ? 0 : buf[p++];
    const key = channel * 128 + (d1 & 127);
    if (kind === 0x90 && d2 > 0) {
      if (!open.has(key)) open.set(key, []);
      open.get(key).push({ on: tick, velocity: d2 });
    } else if (kind === 0x80 || kind === 0x90) {
      close(key, tick);
    }
  }
  // Notes left sounding at the end of the track end there.
  for (const key of [...open.keys()]) while (open.get(key).length) close(key, tick);
  notes.sort((a, b) => a.on - b.on || a.pitch - b.pitch);
  return { index, name, notes, tempos, timeSignatures, endTick: tick };
}

// ---- writing -------------------------------------------------------------------

const vlq = (n) => {
  const out = [n & 0x7f];
  while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
  return out;
};
const text = (s) => [...Buffer.from(String(s), 'latin1')];

function chunk(events) {
  // events: [{ tick, order, bytes }], order breaks ties (offs before ons).
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  const out = [];
  let last = 0;
  for (const e of events) {
    out.push(...vlq(e.tick - last), ...e.bytes);
    last = e.tick;
  }
  out.push(0, 0xff, 0x2f, 0);
  const head = Buffer.alloc(8);
  head.write('MTrk', 0, 'latin1');
  head.writeUInt32BE(out.length, 4);
  return Buffer.concat([head, Buffer.from(out)]);
}

const meta = (type, data) => [0xff, type, ...vlq(data.length), ...data];

// A type 1 file: a conductor track (name, tempos, time signatures) and one track
// per entry of `tracks`, each { name, channel?, notes: [{ pitch, beat, length, velocity }] }.
export function writeMidi({ name = null, ppq = 480, tempos = [], timeSignatures = [], tracks = [] }) {
  const tick = (beat) => Math.max(0, Math.round(beat * ppq));
  const conductor = [];
  if (name) conductor.push({ tick: 0, order: 0, bytes: meta(0x03, text(name)) });
  for (const s of timeSignatures) {
    const pow = Math.log2(s.denominator);
    if (!Number.isInteger(pow)) throw new Error(`time signature ${s.numerator}/${s.denominator}: the denominator must be a power of 2`);
    conductor.push({ tick: tick(s.beat), order: 1, bytes: meta(0x58, [s.numerator, pow, 24, 8]) });
  }
  for (const t of tempos) {
    const us = Math.round(60e6 / t.bpm);
    conductor.push({ tick: tick(t.beat), order: 2, bytes: meta(0x51, [(us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]) });
  }
  const chunks = [chunk(conductor)];
  for (const tr of tracks) {
    const ch = (tr.channel ?? 0) & 0x0f;
    const evs = [];
    if (tr.name) evs.push({ tick: 0, order: 0, bytes: meta(0x03, text(tr.name)) });
    for (const n of tr.notes) {
      const on = tick(n.beat);
      const off = Math.max(on + 1, tick(n.beat + n.length));
      const pitch = Math.min(127, Math.max(0, Math.round(n.pitch)));
      const vel = Math.min(127, Math.max(1, Math.round(n.velocity ?? 100)));
      evs.push({ tick: off, order: 1, bytes: [0x80 | ch, pitch, 0] });
      evs.push({ tick: on, order: 2, bytes: [0x90 | ch, pitch, vel] });
    }
    chunks.push(chunk(evs));
  }
  const head = Buffer.alloc(14);
  head.write('MThd', 0, 'latin1');
  head.writeUInt32BE(6, 4);
  head.writeUInt16BE(1, 8);
  head.writeUInt16BE(chunks.length, 10);
  head.writeUInt16BE(ppq, 12);
  return Buffer.concat([head, ...chunks]);
}

// ---- import --------------------------------------------------------------------

// Which notes go to which track: every MIDI track with notes becomes one group,
// named after the track (else "<file> <n>"); a type 0 file, or splitChannels,
// splits a track by MIDI channel. `into` puts everything on one track.
export function importGroups(midi, { fileName = 'MIDI', into = null, splitChannels = false } = {}) {
  const withNotes = midi.tracks.filter((t) => t.notes.length);
  if (!withNotes.length) throw new Error('the MIDI file has no notes');
  const strip = (notes) => notes.map(({ pitch, velocity, beat, length }) => ({ pitch, velocity, beat, length }));
  if (into) {
    const notes = withNotes.flatMap((t) => t.notes).sort((a, b) => a.beat - b.beat || a.pitch - b.pitch);
    return [{ track: into, from: withNotes.map((t) => t.name || `track ${t.index + 1}`), notes: strip(notes) }];
  }
  const split = splitChannels || midi.format === 0;
  const groups = [];
  for (const t of withNotes) {
    const base = t.name || `${fileName} ${t.index + 1}`;
    if (split && t.channels.length > 1) {
      for (const ch of t.channels) groups.push({ track: `${base} ch${ch + 1}`, from: [`${base}, channel ${ch + 1}`], notes: strip(t.notes.filter((n) => n.channel === ch)) });
    } else {
      groups.push({ track: base, from: [base], notes: strip(t.notes) });
    }
  }
  // Two MIDI tracks of one name would land on one Studio One track: number them.
  const seen = new Map();
  for (const g of groups) seen.set(g.track, (seen.get(g.track) || 0) + 1);
  const count = new Map();
  for (const g of groups) {
    if (seen.get(g.track) < 2) continue;
    const n = (count.get(g.track) || 0) + 1;
    count.set(g.track, n);
    g.track = `${g.track} ${n}`;
  }
  return groups;
}

// How many notes go to the bridge in one call.
export const NOTE_CHUNK = 200;

// Puts the file's notes on instrument tracks of the song open in Studio One, one
// part per track, starting at `position` (file beat 0 lands there). Tracks that
// are not in the song are added with `instrument`; without one that is an error,
// checked before anything changes. Positions are turned into seconds with the
// tempo map of the song's last save (`timeline`, from song.js).
export async function importMidi(call, { file, position = '1', into = null, instrument = null, splitChannels = false, timeline }) {
  if (!existsSync(file)) throw new Error(`no such file: ${file}`);
  const midi = parseMidi(readFileSync(file));
  const groups = importGroups(midi, { fileName: basename(file, extname(file)), into, splitChannels });

  const song = await call('song');
  if (song.transport?.playing) throw new Error('stop playback first');
  const tracks = await call('tracks', { events: false });
  const byName = new Map(tracks.map((t) => [t.name, t]));
  const missing = [];
  for (const g of groups) {
    const t = byName.get(g.track);
    if (t && t.mediaType !== 'Music') throw new Error(`"${g.track}" is not an instrument track (it is ${t.mediaType || 'a folder or bus'}); pass into to choose another track`);
    if (!t) missing.push(g.track);
  }
  if (missing.length && !instrument) {
    throw new Error(`the song has no instrument track named ${missing.map((m) => JSON.stringify(m)).join(', ')}: pass instrument (live_plugins kind "instrument") to add them, or into to put every note on one existing track`);
  }

  // The part runs from the position to the end of the bar the last note ends in
  // (bars as the file counts them; at least one).
  const sig = midi.timeSignatures[0] || { numerator: 4, denominator: 4 };
  const bar = (sig.numerator * 4) / sig.denominator;
  const startBeat = timeline.toBeats(position);
  const startSec = timeline.beatsToSeconds(startBeat);
  const out = [];
  for (const g of groups) {
    const last = Math.max(...g.notes.map((n) => n.beat + n.length));
    const lengthBeats = Math.max(bar, Math.ceil(last / bar - 1e-9) * bar);
    const endSec = timeline.beatsToSeconds(startBeat + lengthBeats);
    let created = null;
    if (!byName.has(g.track)) created = await addInstrumentTrack(call, { instrument, name: g.track });
    const [first, ...rest] = chunks(g.notes, NOTE_CHUNK);
    const made = await createPart(call, { track: g.track, start: startSec, end: endSec, notes: first });
    if (!made.part) throw new Error(`Studio One did not make a part on ${g.track}`);
    let added = made.added || 0;
    const errors = [...(made.errors || [])];
    for (const c of rest) {
      const r = await addNotes(call, { track: g.track, part: made.part.number, notes: c });
      added += r.added || 0;
      errors.push(...(r.errors || []));
    }
    out.push({ track: g.track, from: g.from, createdWith: created ? created.instrument : undefined, part: made.part, notes: g.notes.length, added, lengthBeats, errors: errors.length ? errors.slice(0, 10) : undefined });
  }
  return {
    file,
    format: midi.format,
    position: timeline.at(startBeat),
    imported: out,
    fileTempos: midi.tempos,
    fileTimeSignatures: midi.timeSignatures,
    note:
      "The song's tempo and time signature are left alone: the file's are listed above, and live_tempo / live_time_signature set them. " +
      "Part lengths use the tempo map of the song's last save. Each part (and each added track) is its own undo step, so live_undo per part.",
  };
}

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out.length ? out : [[]];
}

// ---- export --------------------------------------------------------------------

// Notes of a saved song's instrument tracks as a .mid: one MIDI track per Studio
// One track (named after it), with the song's tempo map (ramps as steps) and
// time signatures. tracks picks some by name; from/to (seconds or bars) keep the
// notes that start in that range, and the file then starts at `from`. Muted parts
// are left out unless includeMuted.
export function exportMidi(songPath, { out = null, tracks = null, from = null, to = null, includeMuted = false, overwrite = false } = {}) {
  const song = readSong(songPath);
  const t = song._t;
  const instrumentTracks = song.tracks.filter((tr) => tr.mediaType === 'Music');
  if (tracks) {
    const names = new Set(instrumentTracks.map((tr) => tr.name));
    const unknown = tracks.filter((n) => !names.has(n));
    if (unknown.length) throw new Error(`no instrument track named ${unknown.map((n) => JSON.stringify(n)).join(', ')} (instrument tracks: ${[...names].join(', ') || 'none'})`);
  }
  const fromBeat = from === null || from === undefined ? 0 : t.toBeats(from);
  const toBeat = to === null || to === undefined ? Infinity : t.toBeats(to);
  if (!(toBeat > fromBeat)) throw new Error('to must come after from');
  const picked = instrumentTracks.filter((tr) => !tracks || tracks.includes(tr.name));
  const outTracks = [];
  let mutedParts = 0;
  for (const tr of picked) {
    const notes = [];
    for (const ev of tr.events || []) {
      if (ev.type !== 'MusicPart' || !ev.notes) continue;
      if (ev.muted && !includeMuted) {
        mutedParts++;
        continue;
      }
      for (const n of ev.notes) {
        const b = n.start.beats;
        if (b < fromBeat || b >= toBeat) continue;
        notes.push({ pitch: n.pitch, velocity: n.velocity, beat: b - fromBeat, length: n.lengthBeats });
      }
    }
    notes.sort((a, b) => a.beat - b.beat || a.pitch - b.pitch);
    outTracks.push({ name: tr.name, notes });
  }
  const total = outTracks.reduce((s, x) => s + x.notes.length, 0);
  if (!total) throw new Error(`no notes to export${picked.length ? '' : ': the song has no instrument tracks'}${mutedParts ? ` (${mutedParts} muted part(s) left out; include_muted adds them)` : ''}`);

  // The tempo and signature in effect at `from` start the file; later changes follow.
  const shift = (list, beatOf) => {
    const before = list.filter((x) => beatOf(x) <= fromBeat).pop();
    const after = list.filter((x) => beatOf(x) > fromBeat && beatOf(x) < toBeat);
    return [...(before ? [before] : []), ...after].map((x) => ({ ...x, beat: Math.max(0, beatOf(x) - fromBeat) }));
  };
  const tempos = shift(song.tempo, (x) => x.atBeat).map((x) => ({ beat: x.beat, bpm: x.bpm }));
  const timeSignatures = shift(song.timeSignatures, (x) => x.atBeat).map((x) => {
    const [numerator, denominator] = x.signature.split('/').map(Number);
    return { beat: x.beat, numerator, denominator };
  });
  const target = out || join(dirname(songPath), `${song.title}.mid`);
  if (extname(target).toLowerCase() !== '.mid' && extname(target).toLowerCase() !== '.midi') throw new Error(`out must end in .mid: ${target}`);
  if (existsSync(target) && !overwrite) throw new Error(`${target} already exists; pass overwrite: true to replace it`);
  writeFileSync(target, writeMidi({ name: song.title, tempos, timeSignatures, tracks: outTracks }));
  return {
    file: target,
    song: songPath,
    from: fromBeat ? t.at(fromBeat) : undefined,
    to: Number.isFinite(toBeat) ? t.at(toBeat) : undefined,
    tracks: outTracks.map((x) => ({ name: x.name, notes: x.notes.length })),
    tempos,
    timeSignatures,
    mutedPartsLeftOut: mutedParts || undefined,
    rampsAsSteps: song.tempo.some((x) => x.ramp) || undefined,
  };
}
