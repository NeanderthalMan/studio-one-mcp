// Sounds for instrument tracks: load a preset into a track's instrument, copy an
// instrument's state (an Impact kit, say) from another song, or change an
// instrument that has no usable content (Presence without its sound set) into
// one that has (Mai Tai). Studio One 5.5 offers no script call that loads a
// preset without a dialog, so this edits the saved .song file:
//
//  - Devices/musictrackdevice.xml: each instrument track's channel has a
//    `destination` Connection whose objectID is "{deviceUID}/MusicInput00".
//  - Devices/audiosynthfolder.xml: one <Attributes name="InstNN"> block per
//    instrument; its deviceData uniqueID is that deviceUID, and its presetPath
//    names the instrument's state in the zip (Presets/Synths/N - X.fxpreset).
//  - A factory or user .preset is a zip whose data.fxpreset is that same state.
//
// Tracks and mixer channels refer to the instrument by UID only, so changing
// the instrument's class keeps notes, routing, names and colours, as long as
// the new instrument has the same audio outputs. Edits are textual, so the rest
// of the file stays byte-for-byte as Studio One wrote it.
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, copyFileSync } from 'node:fs';
import { join, basename, dirname, relative, sep } from 'node:path';
import { platform } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { presetRoots, studioOneApps } from './paths.js';

// Instruments whose class and outputs are known, so a track can be changed into
// one of them from a .preset file alone. Taken from songs saved by Studio One 5.5.2.
const impactOutputs = [...Array.from({ length: 16 }, (_, i) => `Impact St ${i + 1}`), ...Array.from({ length: 16 }, (_, i) => `Impact M ${i + 1}`)];
export const KNOWN_INSTRUMENTS = {
  'Mai Tai': { classId: '{B625F134-4485-4A50-A3C8-C9CF0C5495E1}', subCategory: '(Native)/Synth', outputs: ['Out 1'], musicInput: 'Synth Input' },
  Presence: { classId: '{3713E26C-2FCA-4024-9F25-17E9D2BE2B9A}', subCategory: '(Native)/Sampler', outputs: ['Out 1'], musicInput: 'Sampler Input' },
  Impact: { classId: '{3713E26C-2FCA-4024-9F25-17E9D2BE2B9B}', subCategory: '(Native)/Sampler/Drum', outputs: impactOutputs, musicInput: 'Sampler Input' },
};
const IMPACT = KNOWN_INSTRUMENTS.Impact.classId;

// Keeps a leading BOM (fflate's strFromU8 drops it), so XML goes back out as it came in.
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
const strFromU8 = (d) => utf8.decode(d);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const attr = (text, name) => {
  const m = text.match(new RegExp(`\\b${reEsc(name)}="([^"]*)"`));
  return m ? unesc(m[1]) : null;
};

// ---- zip ----------------------------------------------------------------

// Compression method per entry, from the central directory (fflate drops it).
function zipMethods(buf) {
  const out = {};
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) return out;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const nameLen = buf.readUInt16LE(p + 28);
    out[buf.toString('utf8', p + 46, p + 46 + nameLen)] = buf.readUInt16LE(p + 10);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

// [{ name, data, method }] in the archive's order.
export function readArchive(buf) {
  buf = Buffer.from(buf);
  const methods = zipMethods(buf);
  return Object.entries(unzipSync(buf)).map(([name, data]) => ({ name, data, method: methods[name] ?? 8 }));
}

// Same order, and stored entries stay stored.
export function writeArchive(entries) {
  const files = {};
  for (const e of entries) files[e.name] = [e.data, { level: e.method === 0 ? 0 : 6 }];
  return Buffer.from(zipSync(files));
}

class Archive {
  constructor(buf) {
    this.entries = readArchive(buf);
  }
  has(name) {
    return this.entries.some((e) => e.name === name);
  }
  raw(name) {
    const e = this.entries.find((x) => x.name === name);
    return e ? e.data : null;
  }
  text(name) {
    const d = this.raw(name);
    return d ? strFromU8(d) : null; // a leading BOM stays in the string, and goes back out
  }
  set(name, data) {
    const e = this.entries.find((x) => x.name === name);
    if (!e) throw new Error(`${name} is not in the song`);
    e.data = typeof data === 'string' ? strToU8(data) : data;
  }
  toBuffer() {
    return writeArchive(this.entries);
  }
}

// ---- reading instruments ------------------------------------------------

const TRACKS = 'Devices/musictrackdevice.xml';
const SYNTHS = 'Devices/audiosynthfolder.xml';

function musicTracks(mt) {
  const out = [];
  for (const m of (mt || '').matchAll(/<MusicTrackChannel\b[^>]*>[\s\S]*?<\/MusicTrackChannel>/g)) {
    const open = m[0].slice(0, m[0].indexOf('>') + 1);
    const dest = m[0].match(/<Connection x:id="destination" objectID="(\{[^}]+\})\/[^"]*" friendlyName="([^"]*)"\/>/);
    out.push({ label: attr(open, 'label'), deviceUid: dest ? dest[1] : null, friendlyName: dest ? unesc(dest[2]) : null, connection: dest ? dest[0] : null });
  }
  return out;
}

function parseSynth(block) {
  const data = block.match(/<Attributes x:id="deviceData" name="([^"]*)">\s*<UID x:id="uniqueID" uid="([^"]+)"/);
  const info = block.match(/<Attributes x:id="classInfo"[^>]*\/>/);
  const list = (id) => {
    const m = block.match(new RegExp(`<List x:id="${id}">([\\s\\S]*?)</List>`));
    return m ? [...m[1].matchAll(/<PortDescription\b[^>]*label="([^"]*)"/g)].map((x) => unesc(x[1])) : [];
  };
  const presets = block.match(/<Attributes x:id="Presets"[^>]*?(?:\/>|>[\s\S]*?<\/Attributes>)/);
  const presetPath = block.match(/<String x:id="presetPath" text="([^"]*)"\/>/);
  return {
    deviceName: data ? unesc(data[1]) : null,
    deviceUid: data ? data[2] : null,
    classId: info ? attr(info[0], 'classID') : null,
    className: info ? attr(info[0], 'name') : null,
    subCategory: info ? attr(info[0], 'subCategory') : null,
    outputs: list('audioOutputs'),
    musicInput: list('musicInputs')[0] || null,
    preset: presets ? attr(presets[0], 'pname') : null,
    presetUrl: presets ? attr(presets[0].slice(presets[0].indexOf('>') + 1), 'url') : null,
    presetPath: presetPath ? unesc(presetPath[1]) : null,
  };
}

function synthBlocks(sf) {
  return [...(sf || '').matchAll(/\t<Attributes name="(Inst\d+)">[\s\S]*?\r?\n\t<\/Attributes>/g)].map((m) => ({ slot: m[1], block: m[0], ...parseSynth(m[0]) }));
}

// The name a kit or patch goes by: Impact keeps the kit name inside its state.
function stateName(xml) {
  const m = xml && xml.match(/<Attributes x:id="programData"[^>]*\bpreset="([^"]+)"/);
  return m ? unesc(m[1]) : null;
}

function locate(zip, track) {
  const tracks = musicTracks(zip.text(TRACKS));
  const t = tracks.find((x) => x.label === track) || tracks.find((x) => (x.label || '').toLowerCase() === track.toLowerCase());
  if (!t) throw new Error(`No instrument track "${track}". Instrument tracks: ${tracks.map((x) => x.label).join(', ') || 'none'}`);
  const synth = synthBlocks(zip.text(SYNTHS)).find((s) => s.deviceUid && s.deviceUid === t.deviceUid);
  if (!synth) throw new Error(`Track "${t.label}" does not play a Studio One instrument in this song (its output goes to ${t.friendlyName || 'nothing'}).`);
  return { track: t, synth };
}

// Every instrument track with the instrument it plays and the sound loaded.
export function songInstruments(buf) {
  const zip = new Archive(buf);
  const synths = synthBlocks(zip.text(SYNTHS));
  return musicTracks(zip.text(TRACKS)).map((t) => {
    const s = synths.find((x) => x.deviceUid && x.deviceUid === t.deviceUid);
    if (!s) return { track: t.label, instrument: null, output: t.friendlyName };
    const state = s.presetPath ? zip.text(s.presetPath) : null;
    const kit = s.classId === IMPACT ? stateName(state) : null;
    const pads = s.classId === IMPACT && state ? (state.match(/<Zone\b/g) || []).length : undefined;
    return { track: t.label, instrument: s.deviceName, className: s.className, sound: kit || s.preset, ...(pads !== undefined ? { samples: pads } : {}) };
  });
}

// ---- sound sources ------------------------------------------------------

// A .preset file (zip of metainfo.xml + data.fxpreset) as a sound to load.
export function presetFileSound(path) {
  let files;
  try {
    files = unzipSync(readFileSync(path));
  } catch (e) {
    throw new Error(`Cannot read preset ${path}: ${e.message}`);
  }
  const text = (n) => (files[n] ? strFromU8(files[n]) : null);
  const meta = text('metainfo.xml') || '';
  const m = (id) => {
    const x = meta.match(new RegExp(`id="${reEsc(id)}" value="([^"]*)"`));
    return x ? unesc(x[1]) : null;
  };
  const dataFile = m('Preset:DataFile') || 'data.fxpreset';
  const xml = text(dataFile);
  if (!xml || !/<AudioEffectPreset\b/.test(xml)) throw new Error(`${basename(path)} holds no instrument state Studio One can load this way (${dataFile})`);
  const cid = (xml.match(/<AudioEffectPreset cid="([^"]+)"/) || [])[1] || m('Class:ID');
  const className = m('Class:Name');
  const known = KNOWN_INSTRUMENTS[className];
  return {
    data: files[dataFile],
    classId: cid,
    className,
    subCategory: m('Class:SubCategory') || (known && known.subCategory) || null,
    outputs: known && known.classId === cid ? known.outputs : null,
    musicInput: known && known.classId === cid ? known.musicInput : null,
    name: stateName(xml) || m('Document:Title') || basename(path, '.preset'),
    url: fileUrl(path),
    source: path,
  };
}

// The instrument state of a track in another song (e.g. an Impact kit).
export function songTrackSound(songPath, track) {
  const zip = new Archive(readFileSync(songPath));
  const { track: t, synth } = locate(zip, track);
  const data = synth.presetPath && zip.raw(synth.presetPath);
  if (!data) throw new Error(`"${t.label}" in ${basename(songPath)} has no saved instrument state`);
  const xml = strFromU8(data);
  return {
    data,
    classId: (xml.match(/<AudioEffectPreset cid="([^"]+)"/) || [])[1] || synth.classId,
    className: synth.className,
    subCategory: synth.subCategory,
    outputs: synth.outputs,
    musicInput: synth.musicInput,
    name: stateName(xml) || synth.preset || synth.className,
    url: synth.presetUrl,
    source: `${songPath} / ${t.label}`,
  };
}

// Studio One writes these URLs unencoded: file:///Applications/Studio One 5.app/…
function fileUrl(path) {
  const p = path.split(sep).join('/');
  return `file://${p.startsWith('/') ? '' : '/'}${p}`;
}

// ---- preset library -----------------------------------------------------

function* walkPresets(dir, depth = 0) {
  if (depth > 6 || !existsSync(dir)) return;
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const e of names) {
    const p = join(dir, e);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) yield* walkPresets(p, depth + 1);
    else if (e.endsWith('.preset')) yield p;
  }
}

// Presets under <root>/<Vendor>/<Instrument>/[folders/]Name.preset, by
// instrument folder and name. Only folder names are read, not the files.
export function listPresets({ instrument, filter, roots = presetRoots(), limit = 500 } = {}) {
  const want = instrument ? instrument.toLowerCase() : null;
  const f = filter ? filter.toLowerCase() : null;
  const out = [];
  for (const root of roots) {
    let vendors;
    try {
      vendors = readdirSync(root);
    } catch {
      continue;
    }
    for (const vendor of vendors) {
      let plugins;
      try {
        plugins = readdirSync(join(root, vendor));
      } catch {
        continue;
      }
      for (const plugin of plugins) {
        if (want && plugin.toLowerCase() !== want) continue;
        const base = join(root, vendor, plugin);
        for (const p of walkPresets(base)) {
          const folder = dirname(relative(base, p)).split(sep).join('/');
          const name = basename(p, '.preset');
          const row = { instrument: plugin, folder: folder === '.' ? '' : folder, name, path: p };
          if (f && !`${row.folder}/${name}`.toLowerCase().includes(f)) continue;
          out.push(row);
        }
      }
    }
  }
  return { total: out.length, presets: out.slice(0, limit) };
}

// A preset by path, "Name", "Folder/Name" or "Instrument/Folder/Name". Several
// matches: one for the instrument the track already plays wins.
export function resolvePreset(spec, { className, roots = presetRoots() } = {}) {
  if (/\.preset$/i.test(spec) && existsSync(spec)) return spec;
  const want = spec.replace(/\.preset$/i, '').toLowerCase().split('/').filter(Boolean);
  const name = want[want.length - 1];
  const hits = listPresets({ roots, limit: Infinity }).presets.filter((p) => {
    if (p.name.toLowerCase() !== name) return false;
    const full = [p.instrument, ...p.folder.split('/').filter(Boolean), p.name].map((s) => s.toLowerCase());
    return want.every((w, i) => full[full.length - want.length + i] === w);
  });
  if (!hits.length) throw new Error(`No preset "${spec}". instrument_presets lists them (e.g. instrument "Mai Tai").`);
  const same = className ? hits.filter((h) => h.instrument.toLowerCase() === className.toLowerCase()) : [];
  const pool = same.length ? same : hits;
  if (pool.length > 1) throw new Error(`"${spec}" matches ${pool.length} presets: ${pool.slice(0, 8).map((h) => `${h.instrument}/${h.folder ? h.folder + '/' : ''}${h.name}`).join('; ')}. Name it as Instrument/Folder/Name.`);
  return pool[0].path;
}

// ---- writing ------------------------------------------------------------

function uniqueDeviceName(sf, base, exceptSlot) {
  const used = new Set(synthBlocks(sf).filter((s) => s.slot !== exceptSlot).map((s) => s.deviceName));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base} ${n}`)) return `${base} ${n}`;
}

function samePorts(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// The block with another instrument class in it: class IDs, class info, input
// label and a device name of its own. UIDs and synthChannels stay, which is what
// keeps the track and the mixer channel attached.
function swapClass(block, synth, sound, deviceName) {
  let b = block.split(synth.classId).join(sound.classId);
  b = b.replace(/(<Attributes x:id="deviceData" name=")[^"]*"/, (_, p) => `${p}${esc(deviceName)}"`);
  b = b.replace(/(<Attributes x:id="classInfo"[^>]*?\bname=")[^"]*"/, (_, p) => `${p}${esc(sound.className)}"`);
  if (sound.subCategory) b = b.replace(/(<Attributes x:id="classInfo"[^>]*?\bsubCategory=")[^"]*"/, (_, p) => `${p}${esc(sound.subCategory)}"`);
  if (sound.musicInput && synth.musicInput) {
    b = b.replace(/(<List x:id="musicInputs">[\s\S]*?label=")[^"]*"/, (_, p) => `${p}${esc(sound.musicInput)}"`);
  }
  return b;
}

function setPresetInfo(block, name, url) {
  const nl = block.includes('\r\n') ? '\r\n' : '\n';
  const indent = (block.match(/\n(\t*)<Attributes x:id="Presets"/) || [, '\t\t'])[1];
  const open = `<Attributes x:id="Presets" pname="${esc(name)}" dirty="0"`;
  const repl = url ? `${open}>${nl}${indent}\t<Attributes x:id="url" type="1" url="${esc(url)}"/>${nl}${indent}</Attributes>` : `${open}/>`;
  return block.replace(/<Attributes x:id="Presets"[^>]*?(?:\/>|>[\s\S]*?<\/Attributes>)/, () => repl);
}

// Impact: every pad onto the first stereo output (on a fresh track only that
// one has a mixer channel, so pads on other outputs are silent).
function padsToMain(xml) {
  return xml.replace(/(<(?:Attributes x:id="attributes"|Zone)\s[^>]*?\s)output="\d+"/g, '$1output="0"');
}

// Impact: copy the pad on one note to another, e.g. a tambourine to the note a
// shaker pattern plays. The target pad is replaced.
function copyPad(xml, { from, to, title }) {
  const layers = [...xml.matchAll(/[ \t]*<Layer\b[^>]*>[\s\S]*?<\/Layer>/g)].map((m) => m[0]);
  const on = (n) => layers.find((l) => new RegExp(`\\btriggerKey1="${n}"`).test(l));
  const src = on(from);
  if (!src || !/<Zone\b/.test(src)) throw new Error(`No pad with a sample on note ${from}`);
  const dst = on(to);
  if (!dst) throw new Error(`No pad on note ${to}`);
  let copy = src.replace(new RegExp(`\\btriggerKey1="${from}"`), `triggerKey1="${to}"`).replace(new RegExp(`\\blowKey="${from}"`, 'g'), `lowKey="${to}"`);
  const srcTitle = attr(src.slice(0, src.indexOf('>') + 1), 'title');
  const newTitle = title || srcTitle;
  if (newTitle) {
    copy = /^[ \t]*<Layer\b[^>]*\btitle="/.test(copy)
      ? copy.replace(/^([ \t]*<Layer\b[^>]*?\btitle=")[^"]*"/, (_, p) => `${p}${esc(newTitle)}"`)
      : copy.replace(/^([ \t]*<Layer name="[^"]*")/, (_, p) => `${p} title="${esc(newTitle)}"`);
  }
  return { xml: xml.replace(dst, () => copy), copied: { from, to, title: newTitle || null } };
}

// Load one sound into one track of an open archive. Returns what changed.
function applySound(zip, { track, sound, copyPads = [], padOutputs = 'main' }) {
  const { track: t, synth } = locate(zip, track);
  if (!synth.presetPath || !zip.has(synth.presetPath)) throw new Error(`"${t.label}": its instrument state (${synth.presetPath}) is missing from the song`);
  let sf = zip.text(SYNTHS);
  let block = synth.block;
  let deviceName = synth.deviceName;
  const swapped = sound.classId !== synth.classId;
  if (swapped) {
    const ports = sound.outputs;
    if (!ports || !sound.className) {
      throw new Error(`"${t.label}" plays ${synth.className}; changing it to ${sound.className || sound.classId} needs that instrument's outputs, which are not known. Add a ${sound.className || 'new'} track (live_add_instrument_track) and load the preset there, or copy from a song that has one (from_song).`);
    }
    if (!samePorts(ports, synth.outputs)) {
      throw new Error(`"${t.label}" plays ${synth.className} (outputs: ${synth.outputs.join(', ')}); ${sound.className} has different outputs (${ports.slice(0, 3).join(', ')}${ports.length > 3 ? '…' : ''}), so the mixer channel would not fit. Add a ${sound.className} track instead.`);
    }
    deviceName = uniqueDeviceName(sf, sound.className, synth.slot);
    block = swapClass(block, synth, sound, deviceName);
  }
  block = setPresetInfo(block, sound.name, sound.url);
  sf = sf.replace(synth.block, () => block);
  zip.set(SYNTHS, sf);

  if (swapped && t.connection) {
    const prefix = (t.friendlyName.match(/^\d+ - /) || [''])[0];
    const input = sound.musicInput || (t.friendlyName.split('/')[1] ?? '');
    const conn = t.connection.replace(/friendlyName="[^"]*"/, () => `friendlyName="${esc(`${prefix}${deviceName}/${input}`)}"`);
    zip.set(TRACKS, zip.text(TRACKS).replace(t.connection, () => conn));
  }

  let data = sound.data;
  const copied = [];
  if (sound.classId === IMPACT) {
    let xml = strFromU8(data);
    if (padOutputs !== 'keep') xml = padsToMain(xml);
    for (const c of copyPads) {
      const r = copyPad(xml, c);
      xml = r.xml;
      copied.push(r.copied);
    }
    data = strToU8(xml);
  } else if (copyPads.length) {
    throw new Error(`copy_pads is for Impact kits; "${t.label}" gets ${sound.className}`);
  }
  zip.set(synth.presetPath, data);

  return {
    track: t.label,
    before: { instrument: synth.deviceName, className: synth.className, sound: synth.preset },
    after: { instrument: deviceName, className: sound.className, sound: sound.name },
    changedInstrument: swapped,
    ...(copied.length ? { padsCopied: copied } : {}),
    source: sound.source,
  };
}

// Resolve one request ({track, preset} or {track, from_song, from_track}) into a sound.
export function soundFor(zipBuf, req, { roots, resolveSongPath = (s) => s } = {}) {
  if (req.preset && req.from_song) throw new Error(`"${req.track}": give preset or from_song, not both`);
  if (req.from_song) return songTrackSound(resolveSongPath(req.from_song), req.from_track || req.track);
  if (!req.preset) throw new Error(`"${req.track}": give preset (a name from instrument_presets, or a .preset path) or from_song`);
  const { synth } = locate(new Archive(zipBuf), req.track);
  return presetFileSound(resolvePreset(req.preset, { className: synth.className, roots }));
}

// Load sounds into a song file's tracks. Returns { buffer, loaded }; nothing is
// written here. Every request is checked before any is applied.
export function loadSounds(songBuf, requests, opts = {}) {
  const zip = new Archive(songBuf);
  const resolved = requests.map((r) => ({ r, sound: soundFor(songBuf, r, opts) }));
  const loaded = resolved.map(({ r, sound }) =>
    applySound(zip, { track: r.track, sound, copyPads: r.copy_pads || [], padOutputs: r.pad_outputs || 'main' }),
  );
  return { buffer: zip.toBuffer(), loaded };
}

// ---- live ---------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function backupPath(song) {
  const base = song.replace(/\.song$/i, '');
  for (let n = 1; ; n++) {
    const p = `${base} before-sounds${n > 1 ? ` ${n}` : ''}.song.bak`;
    if (!existsSync(p)) return p;
  }
}

// A closed song on disk: write the sounds in, keeping the old file as a backup.
export function fileLoadSounds(path, requests, opts = {}) {
  const { buffer, loaded } = loadSounds(readFileSync(path), requests, opts);
  const backup = backupPath(path);
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, loaded };
}

export function reopenSong(path) {
  return new Promise((resolve, reject) => {
    const done = (e) => (e ? reject(e) : resolve());
    if (platform() === 'darwin') {
      const app = studioOneApps()[0];
      const args = app ? ['-a', app.replace(/\/Contents$/, ''), path] : [path];
      execFile('open', args, done);
    } else if (platform() === 'win32') {
      execFile('cmd', ['/c', 'start', '""', path], done);
    } else reject(new Error('Reopening Studio One is only done on macOS and Windows'));
  });
}

// The song open in Studio One: stop, save, rewrite the saved file, close it,
// write it, open it again and wait for the bridge. The previous file is kept as
// "<song> before-sounds.song.bak".
export async function liveLoadSounds(call, requests, { roots, resolveSongPath, reopen = reopenSong, wait = sleep, openTimeoutMs = 90000 } = {}) {
  const song = await call('song');
  if (!song.fileUrl) throw new Error('The open song has never been saved; save it once (File/Save As) so it has a file');
  const file = fileURLToPath(song.fileUrl);
  const t = song.transport || {};
  if (t.recording) throw new Error('Studio One is recording; stop first');
  if (t.playing) await call('command', { category: 'Transport', name: 'Stop' });
  await call('save', { newVersion: false });

  // Everything is checked against the saved file before the song is closed.
  const before = readFileSync(file);
  const { buffer, loaded } = loadSounds(before, requests, { roots, resolveSongPath });
  const backup = backupPath(file);
  copyFileSync(file, backup);

  try {
    await call('command', { category: 'File', name: 'Close' });
  } catch {
    // The bridge can go quiet as the song closes; the check below decides.
  }
  await wait(1500);
  try {
    const still = await call('song', {}, { timeoutMs: 2000 });
    if (still && still.fileUrl === song.fileUrl) throw new Error('still-open');
  } catch (e) {
    if (e.message === 'still-open') throw new Error(`Studio One did not close "${song.title}" (a dialog may be open). Nothing was written; backup at ${backup}`);
  }
  writeFileSync(file, buffer);
  await reopen(file);

  const until = Date.now() + openTimeoutMs;
  let reopened = false;
  while (Date.now() < until) {
    await wait(2000);
    try {
      const s = await call('song', {}, { timeoutMs: 3000 });
      if (s && s.fileUrl === song.fileUrl) {
        reopened = true;
        break;
      }
    } catch {
      // not open yet
    }
  }
  return {
    song: file,
    backup,
    loaded,
    reopened,
    note: reopened
      ? 'Play the song and check live_meters: a loaded kit can be louder than the empty instrument was.'
      : `Studio One has not reopened the song yet; open ${file} by hand. The file is written.`,
  };
}
