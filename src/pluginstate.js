// A plug-in's saved state in a .song, edited in place (so-5nm.2): the
// parameters of plug-ins whose state is text (Toontrack EZdrummer 3, EZbass,
// EZkeys 2), and a whole state carried from one song to another (any plug-in,
// e.g. Kontakt, whose state is opaque).
//
// Ported from studio-one-file (songfile/vstpreset.py, songfile/preset_drivers.py
// ToontrackDriver, SongFile.preset_copy / preset_transplant_copy),
// https://github.com/halkawasemi/studio-one-file
// Copyright (c) 2026 halkawasemi. MIT License; ported with the author's
// permission (studio-one-mcp issue #5). Their other drivers (MODO BASS,
// Omnisphere, Scaler, Vital, UJAM, Waves, Falcon) are not ported.
//
// Where the state is: each insert and instrument names its state file in the
// song with <String x:id="presetPath" text="Presets/…"/> (presets.js
// pluginAt). For a VST3 plug-in that file is a .vstpreset:
//  - a 48-byte header: 'VST3', version, the class id as 32 ASCII hex chars
//    (bytes 8..40) and the chunk list's offset, int64 LE at byte 40;
//  - the chunk payloads ('Comp' component state, 'Cont' controller state,
//    'Info' a small XML from the host);
//  - the chunk list: 'List', int32 count, then 20-byte entries (id, int64 LE
//    offset, int64 LE size).
// A rebuild keeps the header, the chunk order and the gaps between chunks, so
// chunks it does not replace stay byte for byte.
//
// Toontrack's Comp chunk is a text DSL ("key value" lines, "name {" … "}"
// blocks) between a binary head (a JUCE 'VstW' wrapper for EZdrummer and
// EZbass, nothing for EZkeys) and a host trailer (8 zero bytes then
// 'JUCEPrivateData'). In the VstW wrapper two big-endian lengths cover the
// text: the CcnK size at byte 20 (the chunk's length - 24) and the state
// length just before the text (the chunk's length - the text's start). An edit
// changes one line and moves both by the same number of bytes; a wrapper whose
// lengths do not match that layout is refused rather than guessed at.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { basename } from 'node:path';
import { Archive } from './instruments.js';
import { pluginAt } from './presets.js';
import { backupPath } from './reload.js';

// ---- the VST3 preset container ------------------------------------------------

export class VstPreset {
  constructor(data) {
    const b = Buffer.from(data);
    if (b.length < 48 || b.toString('latin1', 0, 4) !== 'VST3') throw new Error('not a VST3 preset (no VST3 header)');
    this.data = b;
    this.classId = b.toString('latin1', 8, 40);
    this.listOffset = Number(b.readBigInt64LE(40));
    const lo = this.listOffset;
    if (b.toString('latin1', lo, lo + 4) !== 'List') throw new Error('VST3 preset: no chunk list where the header says');
    const count = b.readInt32LE(lo + 4);
    this.chunks = [];
    for (let i = 0, at = lo + 8; i < count; i++, at += 20) {
      this.chunks.push({ id: b.toString('latin1', at, at + 4), offset: Number(b.readBigInt64LE(at + 4)), size: Number(b.readBigInt64LE(at + 12)) });
    }
  }
  chunk(id) {
    const c = this.chunks.find((x) => x.id === id);
    if (!c) throw new Error(`VST3 preset has no ${id} chunk`);
    return c;
  }
  chunkBytes(id) {
    const c = this.chunk(id);
    return this.data.subarray(c.offset, c.offset + c.size);
  }
  // New bytes with some chunk payloads replaced ({ Comp: bytes }).
  rebuild(blobs = {}) {
    const order = [...this.chunks].sort((a, b) => a.offset - b.offset);
    const first = order[0].offset;
    const header = Buffer.from(this.data.subarray(0, first));
    const body = [];
    const placed = new Map();
    let cursor = first;
    let prevEnd = first;
    for (const c of order) {
      if (c.offset < prevEnd) throw new Error('VST3 preset: chunks overlap');
      body.push(this.data.subarray(prevEnd, c.offset));
      cursor += c.offset - prevEnd;
      const blob = blobs[c.id] ?? this.chunkBytes(c.id);
      placed.set(c.id, { offset: cursor, size: blob.length });
      body.push(Buffer.from(blob));
      cursor += blob.length;
      prevEnd = c.offset + c.size;
    }
    if (this.listOffset < prevEnd) throw new Error('VST3 preset: a chunk overlaps the chunk list');
    body.push(this.data.subarray(prevEnd, this.listOffset));
    header.writeBigInt64LE(BigInt(cursor + this.listOffset - prevEnd), 40);
    const list = Buffer.alloc(8 + 20 * this.chunks.length);
    list.write('List', 0, 'latin1');
    list.writeInt32LE(this.chunks.length, 4);
    this.chunks.forEach((c, i) => {
      const at = 8 + 20 * i;
      const n = placed.get(c.id);
      list.write(c.id, at, 'latin1');
      list.writeBigInt64LE(BigInt(n.offset), at + 4);
      list.writeBigInt64LE(BigInt(n.size), at + 12);
    });
    const suffix = this.data.subarray(this.listOffset + 8 + 20 * this.chunks.length);
    return Buffer.concat([header, ...body, list, suffix]);
  }
}

export const isVstPreset = (data) => data && data.length >= 4 && Buffer.from(data.subarray(0, 4)).toString('latin1') === 'VST3';

// ---- Toontrack (EZdrummer 3 / EZbass / EZkeys 2) ------------------------------

const TRAILER = Buffer.from('JUCEPrivateData', 'latin1');

// [start, end) of the DSL text in a Toontrack Comp chunk.
function textSpan(comp) {
  const starts = [comp.indexOf('PlugVersion'), comp.indexOf('SAMPLER')].filter((i) => i >= 0);
  if (!starts.length) throw new Error('no Toontrack state text in this plug-in state');
  const start = Math.min(...starts);
  const juce = comp.indexOf(TRAILER);
  let end;
  if (juce >= 0) end = juce >= 8 && comp.subarray(juce - 8, juce).every((x) => x === 0) ? juce - 8 : juce;
  else {
    end = comp.length;
    while (end > start && comp[end - 1] === 0) end--;
  }
  return [start, end];
}

// The DSL's parameters: { path ("/"-joined blocks), key, value, line }.
export function parseDsl(text) {
  const params = [];
  const stack = [];
  text.split('\n').forEach((raw, line) => {
    const s = raw.trim();
    if (!s) return;
    if (s === '}') {
      stack.pop();
      return;
    }
    if (s.endsWith('{')) {
      stack.push(s.slice(0, -1).trim().split(' ')[0]);
      return;
    }
    const sp = s.indexOf(' ');
    params.push({ path: stack.join('/'), key: sp < 0 ? s : s.slice(0, sp), value: sp < 0 ? '' : s.slice(sp + 1), line });
  });
  return params;
}

export const toontrack = {
  name: 'toontrack',
  matches(comp) {
    let span;
    try {
      span = textSpan(comp);
    } catch {
      return false;
    }
    const text = comp.subarray(...span);
    return text.includes('SAMPLER') && (text.includes('soundlib "EZ') || text.includes('PlugVersion'));
  },
  params(comp) {
    const [start, end] = textSpan(comp);
    return parseDsl(comp.toString('utf8', start, end));
  },
  // New Comp bytes with one parameter changed; occurrence counts repeats of (path, key) from 1.
  set(comp, { path = '', key, value, occurrence = 1 }) {
    const [start, end] = textSpan(comp);
    const text = comp.toString('utf8', start, end);
    const hits = parseDsl(text).filter((p) => p.path === path && p.key === key);
    if (hits.length < occurrence) throw new Error(`no parameter ${path ? `${path}/` : ''}${key}${occurrence > 1 ? ` (occurrence ${occurrence})` : ''}: found ${hits.length}`);
    const value_ = String(value);
    if (/[\n\r{}]/.test(value_)) throw new Error(`${key}: a value cannot hold a line break or a brace`);
    const target = hits[occurrence - 1];
    const lines = text.split('\n');
    const raw = lines[target.line];
    lines[target.line] = raw.slice(0, raw.length - raw.trimStart().length) + key + (value_ ? ` ${value_}` : '');
    const next = Buffer.from(lines.join('\n'), 'utf8');
    const delta = next.length - (end - start);
    const head = Buffer.from(comp.subarray(0, start));
    if (comp.toString('latin1', 0, 4) === 'VstW') {
      if (comp.toString('latin1', 16, 20) !== 'CcnK') throw new Error('VstW wrapper without a CcnK chunk; not writing');
      const ccnk = comp.readInt32BE(20);
      const stateLen = comp.readInt32BE(start - 4);
      if (ccnk !== comp.length - 24 || stateLen !== comp.length - start) throw new Error('the VstW length fields do not match the known layout; not writing');
      head.writeInt32BE(ccnk + delta, 20);
      head.writeInt32BE(stateLen + delta, start - 4);
    }
    return { comp: Buffer.concat([head, next, comp.subarray(end)]), change: { path, key, before: target.value, after: value_, ...(occurrence > 1 ? { occurrence } : {}) } };
  },
};

export const DRIVERS = [toontrack];
export const driverFor = (comp) => DRIVERS.find((d) => d.matches(comp)) || null;

// ---- the plug-in in a song ----------------------------------------------------

const whereOf = (p) => (p.track !== undefined ? `the instrument on "${p.track}"` : `insert slot ${p.slot} on "${p.channel}"`);

// The plug-in a request names ({ track } or { channel, slot }) and its state bytes.
function stateOf(zip, target) {
  const p = pluginAt(zip, target);
  if (!p.presetPath) throw new Error(`${whereOf(p)} (${p.className || p.deviceName}) has no saved state in this song`);
  const data = zip.raw(p.presetPath);
  if (!data) throw new Error(`${whereOf(p)}: its state file ${p.presetPath} is not in the song`);
  return { p, data: Buffer.from(data) };
}

const plugin = (p) => ({ plugin: p.className || p.deviceName, ...(p.track !== undefined ? { track: p.track } : { channel: p.channel, slot: p.slot }), state: p.presetPath });

// A text-state plug-in's parameters. filter: only those whose path/key holds it.
export function readPluginState(buf, { track, channel, slot, filter, limit = 500 } = {}) {
  const zip = new Archive(buf);
  const { p, data } = stateOf(zip, { track, channel, slot });
  const base = { ...plugin(p), classId: p.classId };
  if (!isVstPreset(data)) return { ...base, format: basename(p.presetPath).split('.').pop(), editable: false, why: 'only VST3 plug-in states (.vstpreset) are read here; Studio One\'s own plug-ins have live_plugin_params' };
  const vst = new VstPreset(data);
  const comp = Buffer.from(vst.chunkBytes('Comp'));
  const driver = driverFor(comp);
  const out = { ...base, vst3ClassId: vst.classId, format: 'vstpreset', bytes: data.length };
  if (!driver) return { ...out, editable: false, why: 'its state is not text this server can edit (drivers: Toontrack EZdrummer 3, EZbass, EZkeys 2); song_plugin_transplant can still carry the whole state from another song' };
  const seen = new Map();
  const all = driver.params(comp).map((q) => {
    const id = `${q.path}\u0000${q.key}`;
    const n = (seen.get(id) || 0) + 1;
    seen.set(id, n);
    return { path: q.path, key: q.key, value: q.value, ...(n > 1 ? { occurrence: n } : {}) };
  });
  const f = filter ? String(filter).toLowerCase() : null;
  const picked = f ? all.filter((q) => `${q.path}/${q.key}`.toLowerCase().includes(f)) : all;
  return { ...out, editable: true, driver: driver.name, total: all.length, ...(f ? { matched: picked.length } : {}), params: picked.slice(0, limit), ...(picked.length > limit ? { more: picked.length - limit } : {}) };
}

export function songPluginState(path, opts) {
  return { file: path, ...readPluginState(readFileSync(path), opts) };
}

// Change parameters of a text-state plug-in in a song buffer.
// edits: { track | channel+slot, set: [{ path?, key, value, occurrence? }] }.
export function pluginStateEdit(buf, { track, channel, slot, set = [] } = {}) {
  if (!set.length) throw new Error('give parameters to set: [{ path, key, value }] (song_plugin_state lists them)');
  const zip = new Archive(buf);
  const { p, data } = stateOf(zip, { track, channel, slot });
  if (!isVstPreset(data)) throw new Error(`${whereOf(p)} (${p.className}) is not a VST3 plug-in; its state is not edited here`);
  const vst = new VstPreset(data);
  let comp = Buffer.from(vst.chunkBytes('Comp'));
  const driver = driverFor(comp);
  if (!driver) throw new Error(`${whereOf(p)} (${p.className}): its state is not text this server can edit (drivers: Toontrack EZdrummer 3, EZbass, EZkeys 2)`);
  const changes = [];
  for (const s of set) {
    if (!s.key) throw new Error('each parameter needs a key');
    const r = driver.set(comp, s);
    comp = r.comp;
    changes.push(r.change);
  }
  const next = vst.rebuild({ Comp: comp });
  // Read it back before keeping it: the container parses, the other chunks are unchanged, the values are set.
  const back = new VstPreset(next);
  for (const c of vst.chunks) if (c.id !== 'Comp' && !back.chunkBytes(c.id).equals(vst.chunkBytes(c.id))) throw new Error(`the ${c.id} chunk did not read back unchanged; nothing was saved`);
  const params = driver.params(Buffer.from(back.chunkBytes('Comp')));
  for (const ch of changes) {
    const hits = params.filter((q) => q.path === ch.path && q.key === ch.key);
    if (hits[(ch.occurrence || 1) - 1]?.value !== ch.after) throw new Error(`${ch.key} did not read back as ${ch.after}; nothing was saved`);
  }
  zip.set(p.presetPath, new Uint8Array(next));
  return { buffer: zip.toBuffer(), ...plugin(p), driver: driver.name, changes, bytes: { before: data.length, after: next.length } };
}

// Replace a plug-in's whole state with another's: from a plug-in in another
// song ({ song, track | channel+slot }) or a .vstpreset file ({ file }). The
// plug-in must be the same one (its class id) unless force is given, since a
// state made for another plug-in cannot load. The state file keeps its name.
export function pluginTransplant(buf, { track, channel, slot, from = {}, force = false } = {}, { readSongFile = (s) => readFileSync(s) } = {}) {
  const zip = new Archive(buf);
  const { p, data } = stateOf(zip, { track, channel, slot });
  let donor;
  let donorClass = null;
  let source;
  if (from.file) {
    donor = Buffer.from(readFileSync(from.file));
    if (!isVstPreset(donor)) throw new Error(`${from.file} is not a .vstpreset (for a Studio One .preset use live_plugin_preset)`);
    source = from.file;
  } else if (from.song) {
    const other = new Archive(readSongFile(from.song));
    const d = stateOf(other, { track: from.track, channel: from.channel, slot: from.slot });
    donor = d.data;
    donorClass = d.p.classId;
    source = `${from.song} / ${whereOf(d.p)}`;
  } else throw new Error('give from: { song, track } or { song, channel, slot } (a plug-in in another song), or { file } (a .vstpreset)');
  const reasons = [];
  if (donorClass && p.classId && donorClass !== p.classId) reasons.push(`the source plug-in is ${donorClass}, the target ${p.classId}`);
  if (isVstPreset(data) !== isVstPreset(donor)) reasons.push('one state is a VST3 preset and the other is not');
  else if (isVstPreset(data) && new VstPreset(data).classId !== new VstPreset(donor).classId) reasons.push(`VST3 class ${new VstPreset(donor).classId} is not the target's ${new VstPreset(data).classId}`);
  if (reasons.length && !force) throw new Error(`not the same plug-in: ${reasons.join('; ')}. A state made for another plug-in will not load (force: true writes it anyway)`);
  if (Buffer.compare(data, donor) === 0) return { buffer: buf, ...plugin(p), source, unchanged: 'the state is already the same, byte for byte' };
  zip.set(p.presetPath, new Uint8Array(donor));
  return { buffer: zip.toBuffer(), ...plugin(p), source, bytes: { before: data.length, after: donor.length }, ...(reasons.length ? { forced: reasons } : {}) };
}

// Closed songs on disk, keeping the old file as "<song> before-plugin.song.bak".
function onDisk(path, fn) {
  const { buffer, ...report } = fn(readFileSync(path));
  if (report.unchanged) return { song: path, ...report };
  const backup = backupPath(path, 'plugin');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}
export const filePluginStateEdit = (path, edits) => onDisk(path, (buf) => pluginStateEdit(buf, edits));
export const filePluginTransplant = (path, req, opts) => onDisk(path, (buf) => pluginTransplant(buf, req, opts));
