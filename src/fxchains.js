// FX chains and Multi Instruments: list them, load them, and store a channel's
// inserts as an FX chain (so-9jm.3).
//
// Both are preset files Studio One keeps beside the per-plug-in presets:
//  - <presets>/<vendor>/FX Chains/[folder/]<name>.multipreset, a zip of
//    metainfo.xml (Class:Category FXChain, Preset:SubFolder), presetparts.xml
//    (one <PresetPart> per insert: its class, DeviceSlot:* attributes and
//    Preset:DataFile) and Data/data[(n)].<ext>, each insert's state;
//  - <presets>/<vendor>/Multi Instrument/[folder/]<name>.instrument, a zip whose
//    main part is an .fxpack (the combined instruments) plus per-channel insert
//    states.
//
// Loading goes through the MCP Track Edit task with the calls Studio One's own
// Insert FX scripts make (DeviceEditFunctions.insertDevice with an FX chain
// preset; MusicPartFunctions.addInstrument with a Multi Instrument preset): see
// McpTrackOps.js. Storing has no script call (the Inserts rack's Store FX Chain
// opens a dialog), so it goes through the saved song as live_plugin_preset does:
// the song keeps each insert's state as Presets/Channels/<channel>/<n> - <name>.<ext>.
//
// Building a Multi Instrument out of separate instruments is not reachable: the
// script kinds that combine them (AudioSynthEditFunctions,
// SynthCombinatorGraphEditFunctions) are not created for scripts on 5.5.2, and
// the .fxpack inside an .instrument is a format of its own (README).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { Archive } from './instruments.js';
import { MIXER, elements } from './mixfile.js';
import { channelInserts } from './presets.js';
import { presetRoots, userPresetRoot } from './paths.js';
import { trackTask } from './tracks.js';

const BOM = '﻿';
const NL = '\r\n';
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return m ? unesc(m[1]) : null;
};
const ext = (p) => (String(p).match(/\.([^./]+)$/) || [])[1] || '';
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim();

export const KINDS = {
  fx: { folder: 'FX Chains', ext: '.multipreset', what: 'FX chain' },
  multi: { folder: 'Multi Instrument', ext: '.instrument', what: 'Multi Instrument' },
};

// The mime type Studio One writes for an insert's state, by extension (seen in
// factory and user .multipreset files on 5.5.2).
const MIME = {
  fxpreset: 'audio/x-fxpreset+xml',
  dsppreset: 'audio/x-dsp-preset+json',
  vstpreset: 'application/x-steinberg-vstpreset',
  aupreset: 'application/x-apple-aupreset',
};

// ---- listing --------------------------------------------------------------

function* walk(dir, suffix, depth = 0) {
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
    if (st.isDirectory()) yield* walk(p, suffix, depth + 1);
    else if (e.toLowerCase().endsWith(suffix)) yield p;
  }
}

// The plug-ins a chain or Multi Instrument holds, from its presetparts.xml.
export function chainParts(path) {
  let files;
  try {
    files = unzipSync(readFileSync(path), { filter: (f) => f.name === 'presetparts.xml' });
  } catch {
    return null;
  }
  const xml = files['presetparts.xml'] ? utf8.decode(files['presetparts.xml']) : '';
  const out = [];
  for (const m of xml.matchAll(/<PresetPart>([\s\S]*?)<\/PresetPart>/g)) {
    const get = (id) => {
      const a = m[1].match(new RegExp(`<Attribute id="${id}" value="([^"]*)"`));
      return a ? unesc(a[1]) : null;
    };
    out.push({ plugin: get('DeviceSlot:deviceName') || get('Class:Name'), className: get('Class:Name'), bypassed: get('DeviceSlot:bypass') === '1' || undefined });
  }
  return out;
}

// FX chains (kind "fx") or Multi Instruments (kind "multi") in the preset
// folders, user ones first: { total, chains: [{ preset, folder, name, path, user, parts }] }.
// preset is the path Studio One's own preset list knows it by ("Mixing/De-Esser").
export function listChains({ kind = 'fx', filter, roots = presetRoots(), user = userPresetRoot(), limit = 500, parts = true } = {}) {
  const k = KINDS[kind];
  if (!k) throw new Error(`kind is fx or multi, not ${kind}`);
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
      let sub;
      try {
        sub = readdirSync(join(root, vendor)).find((d) => d.toLowerCase() === k.folder.toLowerCase());
      } catch {
        continue;
      }
      if (!sub) continue;
      const base = join(root, vendor, sub);
      for (const p of walk(base, k.ext)) {
        const rel = relative(base, p).split(sep).join('/');
        const preset = rel.slice(0, -k.ext.length);
        const i = preset.lastIndexOf('/');
        const row = { preset, folder: i < 0 ? '' : preset.slice(0, i), name: preset.slice(i + 1), path: p, user: root === user };
        if (f && !preset.toLowerCase().includes(f)) continue;
        out.push(row);
      }
    }
  }
  const shown = out.slice(0, limit);
  if (parts) for (const r of shown) r.parts = chainParts(r.path);
  return { kind, total: out.length, chains: shown };
}

// A chain by "Name", "Folder/Name" or its file: the preset path Studio One knows
// it by. With no preset folders on this machine the name is passed on as given,
// for Studio One to look up.
export function resolveChain(spec, { kind = 'fx', roots = presetRoots() } = {}) {
  const k = KINDS[kind];
  if (!spec || !String(spec).trim()) throw new Error(`give the ${k.what} to load (${kind === 'fx' ? 'fx_chains' : 'fx_chains with kind "multi"'} lists them)`);
  const all = listChains({ kind, roots, limit: Infinity, parts: false }).chains;
  if (existsSync(spec)) {
    const hit = all.find((c) => c.path === spec);
    if (hit) return hit.preset;
    throw new Error(`${spec} is not in a ${k.folder} preset folder, so Studio One cannot load it by name; copy it into <user presets>/PreSonus/${k.folder}/`);
  }
  if (!all.length) return String(spec).replace(/\\/g, '/').replace(new RegExp(`\\${k.ext}$`, 'i'), '');
  const want = String(spec).replace(/\\/g, '/').replace(new RegExp(`\\${k.ext}$`, 'i'), '').replace(/^\/+|\/+$/g, '').toLowerCase();
  const exact = all.filter((c) => c.preset.toLowerCase() === want);
  const hits = exact.length ? exact : all.filter((c) => c.preset.toLowerCase().endsWith('/' + want));
  const names = [...new Set(hits.map((c) => c.preset))];
  if (names.length === 1) return names[0];
  if (names.length > 1) throw new Error(`${k.what} "${spec}" is ambiguous: ${names.join(', ')}`);
  throw new Error(`No ${k.what} "${spec}". ${kind === 'fx' ? 'fx_chains' : 'fx_chains with kind "multi"'} lists them.`);
}

// ---- storing a channel's inserts as an FX chain ----------------------------

// One <PresetPart> for an insert block of audiomixer.xml, its state stored as dataFile.
export function presetPart(ins, dataFile) {
  const rows = [];
  const add = (id, v) => {
    if (v !== null && v !== undefined && v !== '') rows.push(`\t\t<Attribute id="${id}" value="${esc(v)}"/>`);
  };
  const native = /^\(Native\)/.test(ins.subCategory || '');
  add('Class:ID', ins.classId);
  add('Class:Name', ins.className);
  add('Class:Category', ins.category || 'AudioEffect');
  add('Class:SubCategory', ins.subCategory);
  add('Class:Vendor', ins.vendor || (native ? 'PreSonus' : null));
  const els = elements(ins.block);
  const top = els[0];
  if (top && attr(top.tag, 'bypass') === '1') add('DeviceSlot:bypass', '1');
  const ghost = els.find((e) => e.parent === top && e.name === 'Attributes' && attr(e.tag, 'x:id') === 'ghostData');
  if (ghost) {
    const value = ins.block.slice(ghost.start, ghost.close).replace(/^<Attributes x:id="ghostData"/, '<Attributes x:id="value"');
    rows.push(`\t\t<Attribute id="DeviceSlot:ghostData">${NL}\t\t\t${value}${NL}\t\t</Attribute>`);
  }
  const uid = (parent, xid) => {
    const e = els.find((x) => x.parent === parent && x.name === 'UID' && attr(x.tag, 'x:id') === xid);
    return e ? attr(e.tag, 'uid') : null;
  };
  const dev = els.find((e) => e.parent === top && e.name === 'Attributes' && attr(e.tag, 'x:id') === 'deviceData');
  add('DeviceSlot:deviceName', ins.deviceName || ins.className);
  add('DeviceSlot:deviceUID', dev ? uid(dev, 'uniqueID') : null);
  add('DeviceSlot:slotUID', uid(top, 'uniqueID'));
  add('Document:Title', ins.deviceName || ins.className);
  add('Preset:DataFile', dataFile);
  add('Preset:DataMimeType', MIME[ext(dataFile)] || 'application/octet-stream');
  return `\t<PresetPart>${NL}${rows.join(NL)}${NL}\t</PresetPart>`;
}

// metainfo.xml of a new FX chain.
export function chainMeta({ title, folder = '' }) {
  const rows = [
    ['Class:Vendor', 'PreSonus'],
    ['Class:Category', 'FXChain'],
    ['Class:Name', 'FX Chains'],
    ['Document:Title', title],
    ['Document:Description', ''],
    ['Preset:SubFolder', folder],
    ['Document:MimeType', 'application/x-presonus-multipreset'],
  ];
  return `${BOM}<?xml version="1.0" encoding="UTF-8"?>${NL}<MetaInformation>${NL}${rows.map(([id, v]) => `\t<Attribute id="${id}" value="${esc(v)}"/>`).join(NL)}${NL}</MetaInformation>${NL}`;
}

// The files of a .multipreset for a channel's inserts in a song buffer.
export function chainFromSong(buf, channel) {
  const zip = new Archive(buf);
  const xml = zip.text(MIXER);
  if (xml === null) throw new Error(`no ${MIXER} in the song`);
  const { label, blocks } = channelInserts(xml, channel);
  if (!blocks.length) throw new Error(`"${label}" has no inserts to store`);
  const used = new Map();
  const files = {};
  const parts = [];
  const plugins = [];
  for (const ins of blocks) {
    const data = ins.presetPath && zip.raw(ins.presetPath);
    if (!data) throw new Error(`The ${ins.className || 'plug-in'} in slot ${ins.slot} on "${label}" has no saved state in the song (${ins.presetPath || 'no presetPath'})`);
    if (!ins.className) throw new Error(`Cannot tell which plug-in is in slot ${ins.slot} on "${label}"`);
    const e = ext(ins.presetPath) || 'fxpreset';
    const n = (used.get(e) || 0) + 1;
    used.set(e, n);
    const dataFile = `Data/data${n > 1 ? `(${n})` : ''}.${e}`;
    files[dataFile] = data;
    parts.push(presetPart(ins, dataFile));
    plugins.push({ slot: ins.slot, plugin: ins.deviceName || ins.className, ...(/\sbypass="1"/.test(elements(ins.block)[0]?.tag || '') ? { bypassed: true } : {}) });
  }
  files['presetparts.xml'] = strToU8(`${BOM}<?xml version="1.0" encoding="UTF-8"?>${NL}<PresetParts>${NL}${parts.join(NL)}${NL}</PresetParts>${NL}`);
  return { channel: label, files, plugins };
}

// Store a channel's inserts from a song buffer as
// <root>/PreSonus/FX Chains/[folder/]<name>.multipreset.
export function saveFxChain(buf, { channel, name, folder, overwrite }, { root = userPresetRoot(), now = () => new Date() } = {}) {
  const title = name && safeName(name);
  if (!title) throw new Error('save needs name: what to call the FX chain');
  if (channel === undefined) throw new Error('save needs channel: the mixer channel whose inserts to store');
  const sub = (folder || '').split(/[\\/]+/).map(safeName).filter(Boolean);
  const chain = chainFromSong(buf, channel);
  const dir = join(root, 'PreSonus', KINDS.fx.folder, ...sub);
  const file = join(dir, `${title}${KINDS.fx.ext}`);
  if (existsSync(file) && !overwrite) throw new Error(`${file} already exists; pass overwrite: true to replace it`);
  const mtime = now();
  const entries = { 'metainfo.xml': [strToU8(chainMeta({ title: name, folder: sub.join('/') })), { mtime }] };
  for (const [n, d] of Object.entries(chain.files)) entries[n] = [d, { mtime }];
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, zipSync(entries));
  return { saved: file, channel: chain.channel, preset: [...sub, title].join('/'), plugins: chain.plugins };
}

// ---- live -----------------------------------------------------------------

// Store: the inserts' state is what the song file holds, so the song is saved
// first (when there is anything to save; File/Save is disabled otherwise).
export async function liveSaveFxChain(call, req, opts = {}) {
  const song = await call('song');
  if (!song.fileUrl) throw new Error('The open song has never been saved; save it once (File/Save As) so it has a file');
  if (song.transport && song.transport.recording) throw new Error('Studio One is recording; stop first');
  const canSave = await call('command', { category: 'File', name: 'Save', checkOnly: true });
  if (canSave && canSave.enabled) await call('save', { newVersion: false });
  const file = fileURLToPath(song.fileUrl);
  return { song: file, songSaved: !!(canSave && canSave.enabled), ...saveFxChain(readFileSync(file), req, opts) };
}

// Load: the chain's plug-ins go onto the channel after the inserts already there.
export async function liveLoadFxChain(call, { channel, chain }, { roots } = {}) {
  const preset = resolveChain(chain, { kind: 'fx', ...(roots ? { roots } : {}) });
  const r = await trackTask(call, { op: 'loadFxChain', channel, chain: preset });
  const [rack] = await call('inserts', { channel });
  return { channel, loaded: r.loaded, inserts: rack ? rack.inserts : null, note: 'One live_undo takes the chain off again.' };
}

export async function liveFxChain(call, { action, channel, chain, name, folder, overwrite }, opts = {}) {
  if (!channel) throw new Error(`${action} needs channel: the mixer channel label`);
  if (action === 'load') {
    if (!chain) throw new Error('load needs chain: an FX chain from fx_chains ("Name" or "Folder/Name")');
    return liveLoadFxChain(call, { channel, chain }, opts);
  }
  if (action === 'save') {
    if (!(name && safeName(name))) throw new Error('save needs name: what to call the FX chain');
    return liveSaveFxChain(call, { channel, name, folder, overwrite }, opts);
  }
  throw new Error(`action is load or save, not ${action}`);
}

// An instrument track playing a new Multi Instrument from a preset.
export async function liveAddMultiInstrument(call, { preset, name }, { roots } = {}) {
  const p = resolveChain(preset, { kind: 'multi', ...(roots ? { roots } : {}) });
  const r = await trackTask(call, { op: 'addMultiInstrumentTrack', preset: p, name });
  return { track: r.track, multiInstrument: r.preset, channel: r.channel, connected: r.connected, note: 'One live_undo removes the track and the Multi Instrument.' };
}
