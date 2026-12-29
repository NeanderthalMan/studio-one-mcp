// Plug-in presets by name: load one onto an insert or an instrument of the open
// song, or store a plug-in's current state as a user preset.
//
// Studio One 5.5 has no script call for either (so-9jm.1): the slot's Presets
// commands open the Load / Store Preset dialogs, and no method takes a preset.
// Both go through the saved .song instead, which keeps every plug-in's state as
// a file of its own:
//
//  - Devices/audiomixer.xml: a channel's <Attributes x:id="Inserts"> holds one
//    <Attributes name="FXnn"> per insert (slot 0 is the first, as live_inserts
//    numbers them), with its class (deviceClassID / ghostData classInfo) and
//    <String x:id="presetPath" text="Presets/Channels/<channel>/<n> - <name>.fxpreset"/>.
//  - Devices/audiosynthfolder.xml does the same for instruments (Presets/Synths/…).
//  - A .preset file is a zip of metainfo.xml (class, title, data file name) and
//    that same state as data.fxpreset (or data.<ext> for other formats).
//
// So loading writes the preset's data file over the slot's state file and
// reopens the song (reload.js); storing saves the song and zips the slot's state
// file into <user presets>/<vendor>/<plug-in>/[folder/]<name>.preset, where
// Studio One's own preset browser and instrument_presets find it.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, basename, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { Archive, locate, loadSounds, listPresets, resolvePreset } from './instruments.js';
import { MIXER, elements } from './mixfile.js';
import { presetRoots, userPresetRoot } from './paths.js';
import { liveEditSong } from './reload.js';

const BOM = '﻿';
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return m ? unesc(m[1]) : null;
};
const ext = (p) => (String(p).match(/\.([^./]+)$/) || [])[1] || '';
const stateCid = (data) => (utf8.decode(data.subarray(0, 4096)).match(/<AudioEffectPreset\b[^>]*\bcid="([^"]+)"/) || [])[1] || null;

// ---- the plug-in in a slot ------------------------------------------------

// What a slot block says about its plug-in: class, name and where its state is.
function slotInfo(block) {
  const info = block.match(/<Attributes x:id="classInfo"[^>]*\/?>/);
  const cls = block.match(/<UID x:id="deviceClassID" uid="([^"]+)"/);
  const dev = block.match(/<Attributes x:id="deviceData"[^>]*>/);
  const path = block.match(/<String x:id="presetPath" text="([^"]*)"\/>/);
  const presets = block.match(/<Attributes x:id="Presets"[^>]*>/);
  return {
    classId: (info && attr(info[0], 'classID')) || (cls && cls[1]) || null,
    className: (info && attr(info[0], 'name')) || (dev && attr(dev[0], 'name')) || null,
    deviceName: (dev && attr(dev[0], 'name')) || null,
    subCategory: (info && attr(info[0], 'subCategory')) || null,
    category: (info && attr(info[0], 'category')) || null,
    vendor: (info && attr(info[0], 'vendor')) || null,
    presetPath: path ? unesc(path[1]) : null,
    preset: presets ? attr(presets[0], 'pname') : null,
  };
}

// The insert in `slot` (0 = first, as live_inserts counts) on the channel
// labelled `channel`: { file, start, close, ...slotInfo }.
export function insertAt(xml, channel, slot) {
  const { label, slots } = channelInserts(xml, channel);
  const el = slots[slot];
  if (!el) throw new Error(`No insert in slot ${slot} on "${label}"${slots.length ? ` (slots 0..${slots.length - 1})` : ' (it has no inserts)'}`);
  return { file: MIXER, channel: label, slot, start: el.start, close: el.close, ...slotInfo(xml.slice(el.start, el.close)) };
}

// Every insert on the channel labelled `channel`, in slot order:
// { label, slots: [element], blocks: [{ slot, start, close, block, ...slotInfo }] }.
export function channelInserts(xml, channel) {
  const els = elements(xml);
  const chans = els.filter((e) => /^Audio\w*Channel$/.test(e.name) && e.parent && e.parent.name === 'ChannelGroup');
  const want = String(channel);
  let hits = chans.filter((c) => attr(c.tag, 'label') === want);
  if (!hits.length) hits = chans.filter((c) => (attr(c.tag, 'label') || '').toLowerCase() === want.toLowerCase());
  if (!hits.length) throw new Error(`No mixer channel "${channel}". Channels: ${chans.map((c) => attr(c.tag, 'label')).filter(Boolean).join(', ')}`);
  // A hardware input often has a track's default name ("Channel 2"); live_inserts lists only the track's.
  if (hits.length > 1) hits = hits.filter((c) => c.name !== 'AudioInputChannel');
  if (hits.length !== 1) throw new Error(`Two mixer channels are labelled "${channel}"; rename one first`);
  const ch = hits[0];
  const rack = els.find((e) => e.parent === ch && e.name === 'Attributes' && attr(e.tag, 'x:id') === 'Inserts');
  const slots = rack ? els.filter((e) => e.parent === rack && e.name === 'Attributes' && !attr(e.tag, 'x:id')) : [];
  const blocks = slots.map((e, i) => {
    const block = xml.slice(e.start, e.close);
    return { slot: i, start: e.start, close: e.close, block, ...slotInfo(block) };
  });
  return { label: attr(ch.tag, 'label'), slots, blocks };
}

// The plug-in a request names, in an open archive: an insert ({channel, slot})
// or a track's instrument ({track}).
export function pluginAt(zip, { channel, slot, track }) {
  if (track !== undefined && channel !== undefined) throw new Error('give channel and slot (an insert) or track (an instrument), not both');
  if (track !== undefined) {
    const { track: t, synth } = locate(zip, track);
    return { file: null, track: t.label, ...slotInfo(synth.block), deviceName: synth.deviceName, className: synth.className, classId: synth.classId };
  }
  if (channel === undefined || slot === undefined) throw new Error('give channel and slot (an insert) or track (an instrument)');
  const xml = zip.text(MIXER);
  if (xml === null) throw new Error(`no ${MIXER} in the song`);
  return insertAt(xml, channel, slot);
}

const where = (p) => (p.track !== undefined ? `"${p.track}"` : `slot ${p.slot} on "${p.channel}"`);

// ---- .preset files --------------------------------------------------------

// { meta, metaText, dataFile, data } of a .preset zip.
export function readPresetFile(path) {
  let files;
  try {
    files = unzipSync(readFileSync(path));
  } catch (e) {
    throw new Error(`Cannot read preset ${path}: ${e.message}`);
  }
  const metaText = files['metainfo.xml'] ? utf8.decode(files['metainfo.xml']) : '';
  const meta = {};
  for (const m of metaText.matchAll(/<Attribute\b[^>]*>/g)) {
    const id = attr(m[0], 'id');
    if (id) meta[id] = attr(m[0], 'value');
  }
  const dataFile = meta['Preset:DataFile'] || Object.keys(files).find((n) => n.startsWith('data.'));
  if (!dataFile || !files[dataFile]) throw new Error(`${basename(path)} holds no plug-in state (${dataFile || 'no data file'})`);
  return { meta, metaText, dataFile, data: files[dataFile] };
}

// metainfo.xml for a new preset: an existing preset of the same plug-in is the
// template where there is one (Studio One's own attributes kept, title changed).
export function presetMeta({ title, classId, className, category, subCategory, vendor, dataFile }, template = null) {
  const nl = '\r\n';
  if (template) {
    const set = (text, id, value) => {
      const re = new RegExp(`(<Attribute id="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" value=")[^"]*(")`);
      return re.test(text) ? text.replace(re, (_, a, b) => `${a}${esc(value)}${b}`) : text.replace(/<\/MetaInformation>/, () => `\t<Attribute id="${id}" value="${esc(value)}"/>${nl}</MetaInformation>`);
    };
    let t = set(template, 'Document:Title', title);
    t = set(t, 'Preset:DataFile', dataFile);
    if (classId) t = set(t, 'Class:ID', classId);
    return t;
  }
  const rows = [
    ['Class:ID', classId],
    ['Class:Name', className],
    ['Class:Category', category],
    ['Class:SubCategory', subCategory],
    ['Class:Vendor', vendor],
    ['Document:Title', title],
    ['Preset:DataFile', dataFile],
  ].filter(([, v]) => v);
  return `${BOM}<?xml version="1.0" encoding="UTF-8"?>${nl}<MetaInformation>${nl}${rows.map(([id, v]) => `\t<Attribute id="${id}" value="${esc(v)}"/>`).join(nl)}${nl}</MetaInformation>${nl}`;
}

// ---- load -----------------------------------------------------------------

// Load a preset onto one plug-in of a song buffer. Returns { buffer, loaded }.
// An instrument goes through loadSounds (which can also change the instrument);
// an insert must already be the plug-in the preset is for.
export function loadPreset(buf, req, { roots = presetRoots() } = {}) {
  if (!req.preset) throw new Error('load needs preset: a name from instrument_presets ("Name", "Folder/Name", "Plug-in/Folder/Name") or a .preset path');
  const zip = new Archive(buf);
  const p = pluginAt(zip, req);
  if (p.track !== undefined) {
    const r = loadSounds(buf, [{ track: req.track, preset: req.preset }], { roots });
    return { buffer: r.buffer, loaded: r.loaded[0] };
  }
  if (!p.presetPath || !zip.has(p.presetPath)) throw new Error(`The ${p.className || 'plug-in'} in ${where(p)} has no saved state in the song to replace`);
  const path = resolvePreset(req.preset, { className: p.className, roots });
  const preset = readPresetFile(path);
  const cid = preset.meta['Class:ID'] || stateCid(preset.data);
  const pname = preset.meta['Class:Name'];
  if ((cid && p.classId && cid !== p.classId) || (!cid && pname && p.className && pname !== p.className)) {
    throw new Error(`${basename(path)} is a ${pname || cid} preset; ${where(p)} holds ${p.className}. Load it onto a ${pname || 'matching'} insert, or add one with live_add_plugin.`);
  }
  if (ext(preset.dataFile) !== ext(p.presetPath)) {
    throw new Error(`${basename(path)} keeps its state as .${ext(preset.dataFile)}, but the song keeps this ${p.className}'s as .${ext(p.presetPath)}; Studio One would not read it`);
  }
  zip.set(p.presetPath, preset.data);
  const name = preset.meta['Document:Title'] || basename(path, '.preset');
  // The slot's preset name, as the insert's header shows it.
  const xml = zip.text(MIXER);
  const block = xml.slice(p.start, p.close);
  const named = block.replace(/<Attributes x:id="Presets"[^>]*>/, (tag) => tag.replace(/\bpname="[^"]*"/, () => `pname="${esc(name)}"`).replace(/\bdirty="1"/, 'dirty="0"'));
  if (named !== block) zip.set(MIXER, xml.slice(0, p.start) + named + xml.slice(p.close));
  return {
    buffer: zip.toBuffer(),
    loaded: { channel: p.channel, slot: p.slot, plugin: p.deviceName || p.className, before: p.preset, after: name, source: path },
  };
}

// ---- save -----------------------------------------------------------------

// The vendor folder a plug-in's presets live in: where its existing presets
// are, else PreSonus for a native one, else the class's vendor or "Other".
function vendorFolder(p, roots) {
  const known = p.className ? listPresets({ instrument: p.className, roots, limit: 1 }).presets[0] : null;
  if (known) {
    const root = roots.find((r) => known.path.startsWith(r + sep) || known.path.startsWith(r + '/'));
    if (root) return { vendor: relative(root, known.path).split(/[\\/]/)[0], template: known.path };
  }
  return { vendor: p.vendor || (/^\(Native\)/.test(p.subCategory || '') ? 'PreSonus' : 'Other'), template: null };
}

const safeName = (s) => String(s).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim();

// Store one plug-in's state from a song buffer as <root>/<vendor>/<plug-in>/[folder/]<name>.preset.
export function savePreset(buf, req, { root = userPresetRoot(), roots = presetRoots(), now = () => new Date() } = {}) {
  const name = req.name && safeName(req.name);
  if (!name) throw new Error('save needs name: what to call the preset');
  const zip = new Archive(buf);
  const p = pluginAt(zip, req);
  const data = p.presetPath && zip.raw(p.presetPath);
  if (!data) throw new Error(`The ${p.className || 'plug-in'} in ${where(p)} has no saved state in the song (${p.presetPath || 'no presetPath'})`);
  if (!p.className) throw new Error(`Cannot tell which plug-in is in ${where(p)}`);
  const folder = (req.folder || '').split(/[\\/]+/).map(safeName).filter(Boolean);
  const { vendor, template } = vendorFolder(p, [root, ...roots.filter((r) => r !== root)]);
  const dir = join(root, safeName(vendor), safeName(p.className), ...folder);
  const file = join(dir, `${name}.preset`);
  if (existsSync(file) && !req.overwrite) throw new Error(`${file} already exists; pass overwrite: true to replace it`);
  const dataFile = `data.${ext(p.presetPath) || 'fxpreset'}`;
  let templateText = null;
  if (template) {
    try {
      templateText = readPresetFile(template).metaText || null;
    } catch {
      templateText = null;
    }
  }
  const meta = presetMeta(
    { title: req.name, classId: p.classId || stateCid(data), className: p.className, category: p.category, subCategory: p.subCategory, vendor: p.vendor, dataFile },
    templateText,
  );
  const mtime = now();
  const out = zipSync({ 'metainfo.xml': [strToU8(meta), { mtime }], [dataFile]: [data, { mtime }] });
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, out);
  return {
    saved: file,
    plugin: p.deviceName || p.className,
    ...(p.track !== undefined ? { track: p.track } : { channel: p.channel, slot: p.slot }),
    preset: [...folder, name].join('/'),
  };
}

// ---- live -----------------------------------------------------------------

// Load: the save / close / edit / reopen pass, keeping "<song> before-preset.song.bak".
export function liveLoadPreset(call, req, { roots, root, now, ...pass } = {}) {
  return liveEditSong(call, (buf) => loadPreset(buf, req, { roots }), { backupAs: 'preset', ...pass });
}

// Save: the plug-in's state is what the song file holds, so the song is saved
// first (when there is anything to save; File/Save is disabled otherwise).
export async function liveSavePreset(call, req, opts = {}) {
  const song = await call('song');
  if (!song.fileUrl) throw new Error('The open song has never been saved; save it once (File/Save As) so it has a file');
  if (song.transport && song.transport.recording) throw new Error('Studio One is recording; stop first');
  const canSave = await call('command', { category: 'File', name: 'Save', checkOnly: true });
  if (canSave && canSave.enabled) await call('save', { newVersion: false });
  const file = fileURLToPath(song.fileUrl);
  return { song: file, songSaved: !!(canSave && canSave.enabled), ...savePreset(readFileSync(file), req, opts) };
}

// Arguments are checked before Studio One is asked anything.
export function checkRequest({ action, channel, slot, track, preset, name }) {
  if (track !== undefined && (channel !== undefined || slot !== undefined)) throw new Error('give channel and slot (an insert) or track (an instrument), not both');
  if (track === undefined && (channel === undefined || slot === undefined)) throw new Error('give channel and slot (an insert) or track (an instrument)');
  if (action === 'load' && !preset) throw new Error('load needs preset: a name from instrument_presets or a .preset path');
  if (action === 'save' && !(name && safeName(name))) throw new Error('save needs name: what to call the preset');
}

export async function livePluginPreset(call, { action, ...req }, opts = {}) {
  checkRequest({ action, ...req });
  if (action === 'load') return liveLoadPreset(call, req, opts);
  if (action === 'save') return liveSavePreset(call, req, opts);
  throw new Error(`action is load or save, not ${action}`);
}
