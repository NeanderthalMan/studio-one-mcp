// Channel presets (a channel's inserts plus its settings) and the Fat Channel
// as one unit (so-d4c.8).
//
// Channel presets. Studio One 5.5's own channel-preset commands (Presets/Store
// Preset, Load Preset File, Import / Export Preset) take no arguments and open
// file dialogs (so-d4c.1 survey), so they go through the song file, the third
// route in the reachability order:
//
//  - save reads a channel out of the saved song: each pre-fader insert's block
//    in Devices/audiomixer.xml with its state file (Presets/Channels/<label>/
//    <n> - <name>.<ext>), and the channel's volume (gain), pan and, where the
//    channel has Input Controls, input gain and polarity (InputFX). It writes a
//    <name>.channelpreset under the studio-one-mcp data folder: a zip that is also
//    a well-formed FX chain (metainfo.xml, presetparts.xml, Data/*, as
//    live_fx_chain writes) plus channelpreset.xml, which holds the settings and
//    the insert blocks the song edit needs.
//  - load replaces a channel's inserts with the preset's (fresh UIDs, state
//    files renamed for the new channel) and sets its settings, in the file, then
//    reopens the song (reload.js), as live_plugin_preset does.
//
// Sends, routing, mute and solo are left alone: sends and the output point at
// other channels of one song by UID, and mute and solo are state, not sound.
// Post-fader inserts are not carried either.
//
// The Fat Channel is one plug-in ("Fat Channel" in live_plugins), so driving it
// as a unit is the plug-in ops the bridge already has (inserts, addPlugin,
// pluginParams, setPluginParam, setInsertBypass): find it on the channel (or add
// it), set several parameters in one call, and read them back by section
// (filter, gate, comp, eq, limiter…).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, copyFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';
import { Archive } from './instruments.js';
import { MIXER, elements } from './mixfile.js';
import { channelInserts } from './presets.js';
import { chainFromSong, chainMeta } from './fxchains.js';
import { dataDir } from './paths.js';
import { backupPath, liveEditSong } from './reload.js';
import { trackTask } from './tracks.js';
import { pluginParamNames } from './plugins.js';

const BOM = '﻿';
const NL = '\r\n';
export const EXT = '.channelpreset';
export const ENTRY = 'channelpreset.xml';
export const presetDir = () => join(dataDir, 'channel-presets');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return m ? unesc(m[1]) : null;
};
const setAttr = (tag, name, value) => {
  const re = new RegExp(`(\\s${name}=")[^"]*"`);
  if (re.test(tag)) return tag.replace(re, `$1${esc(value)}"`);
  return tag.replace(/(\s*\/?>)$/, ` ${name}="${esc(value)}"$1`);
};
const ext = (p) => (String(p).match(/\.([^./]+)$/) || [])[1] || '';
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim();
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const toDb = (g) => (g > 0 ? round(20 * Math.log10(g), 1) : null);
const newUid = () => `{${randomUUID().toUpperCase()}}`;
const splice = (s, start, end, text) => s.slice(0, start) + text + s.slice(end);

// The settings kept in a channel preset, as the channel tag and its InputFX hold them.
const SETTINGS = ['gain', 'pan'];
const INPUT = ['gain', 'invertPhaseL', 'invertPhaseR'];

// ---- reading a channel out of a song --------------------------------------

function channelEl(xml, label) {
  const els = elements(xml);
  const { label: found } = channelInserts(xml, label); // the same lookup and errors as the other insert tools
  const ch = els.find((e) => /^Audio\w*Channel$/.test(e.name) && e.parent && e.parent.name === 'ChannelGroup' && attr(e.tag, 'label') === found);
  const kid = (name, xid) => els.find((e) => e.parent === ch && e.name === name && attr(e.tag, 'x:id') === xid) || null;
  return { els, ch, label: found, rack: kid('Attributes', 'Inserts'), input: kid('Attributes', 'InputFX') };
}

// What the tools show of a preset's settings.
const describeSettings = (s) => ({
  ...(s.gain !== undefined ? { volumeDb: toDb(Number(s.gain)) } : {}),
  ...(s.pan !== undefined ? { pan: round((Number(s.pan) - 0.5) * 2) } : {}),
  ...(s.input ? { inputGainDb: round(Number(s.input.gain || 0), 1), polarityInverted: s.input.invertPhaseL === '1' || s.input.invertPhaseR === '1' } : {}),
});

// A channel of a song buffer as a channel preset: { channel, settings, inserts: [{ block, dataExt, data, plugin }], chain }.
export function channelFromSong(buf, channel) {
  const zip = new Archive(buf);
  const xml = zip.text(MIXER);
  if (xml === null) throw new Error(`no ${MIXER} in the song`);
  const { ch, label, input } = channelEl(xml, channel);
  const settings = {};
  for (const k of SETTINGS) if (attr(ch.tag, k) !== null) settings[k] = attr(ch.tag, k);
  if (input) settings.input = Object.fromEntries(INPUT.filter((k) => attr(input.tag, k) !== null).map((k) => [k, attr(input.tag, k)]));
  const { blocks } = channelInserts(xml, label);
  const inserts = blocks.map((b) => {
    const data = b.presetPath && zip.raw(b.presetPath);
    if (!data) throw new Error(`The ${b.className || 'plug-in'} in slot ${b.slot} on "${label}" has no saved state in the song (${b.presetPath || 'no presetPath'})`);
    return { block: b.block, dataExt: ext(b.presetPath) || 'fxpreset', data, plugin: b.deviceName || b.className };
  });
  return { channel: label, settings, inserts, chain: inserts.length ? chainFromSong(buf, label) : null };
}

// ---- the .channelpreset file ----------------------------------------------

// channelpreset.xml: the settings, then one <Insert> per slot with its block as CDATA.
export function presetXml({ title, channel, settings, inserts }) {
  const s = SETTINGS.filter((k) => settings[k] !== undefined).map((k) => ` ${k}="${esc(settings[k])}"`).join('');
  const input = settings.input ? `${NL}\t<InputFX${INPUT.filter((k) => settings.input[k] !== undefined).map((k) => ` ${k}="${esc(settings.input[k])}"`).join('')}/>` : '';
  const ins = inserts.map((i, n) => `${NL}\t<Insert slot="${n}" plugin="${esc(i.plugin || '')}" dataFile="${esc(i.dataFile)}"><![CDATA[${i.block.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]></Insert>`).join('');
  return `${BOM}<?xml version="1.0" encoding="UTF-8"?>${NL}<ChannelPreset title="${esc(title)}" channel="${esc(channel)}" version="1">${NL}\t<Settings${s}/>${input}${ins}${NL}</ChannelPreset>${NL}`;
}

// { title, channel, settings, inserts: [{ block, dataExt, data, plugin }] } of a .channelpreset.
export function readChannelPreset(path) {
  let files;
  try {
    files = unzipSync(readFileSync(path));
  } catch (e) {
    throw new Error(`${path} is not a channel preset (${e.message})`);
  }
  if (!files[ENTRY]) throw new Error(`${path} is not a channel preset (no ${ENTRY})`);
  const xml = strFromU8(files[ENTRY]).replace(/^﻿/, '');
  const top = xml.match(/<ChannelPreset\b[^>]*>/);
  const st = xml.match(/<Settings\b[^>]*\/>/);
  const inp = xml.match(/<InputFX\b[^>]*\/>/);
  const settings = {};
  for (const k of SETTINGS) if (st && attr(st[0], k) !== null) settings[k] = attr(st[0], k);
  if (inp) settings.input = Object.fromEntries(INPUT.filter((k) => attr(inp[0], k) !== null).map((k) => [k, attr(inp[0], k)]));
  const inserts = [...xml.matchAll(/<Insert\b([^>]*)><!\[CDATA\[([\s\S]*?)\]\]><\/Insert>/g)].map((m) => {
    const dataFile = attr(m[1], 'dataFile');
    const data = files[dataFile];
    if (!data) throw new Error(`${path}: ${dataFile} is missing`);
    return { block: m[2].replace(/\]\]\]\]><!\[CDATA\[>/g, ']]>'), dataExt: ext(dataFile) || 'fxpreset', data, plugin: attr(m[1], 'plugin') };
  });
  return { title: top ? attr(top[0], 'title') : null, channel: top ? attr(top[0], 'channel') : null, settings, inserts };
}

// Store a channel of a song buffer as <dir>/[folder/]<name>.channelpreset.
export function saveChannelPreset(buf, { channel, name, folder, overwrite }, { dir = presetDir(), now = () => new Date() } = {}) {
  const title = name && safeName(name);
  if (!title) throw new Error('save needs name: what to call the channel preset');
  if (channel === undefined) throw new Error('save needs channel: the mixer channel to store');
  const sub = (folder || '').split(/[\\/]+/).map(safeName).filter(Boolean);
  const c = channelFromSong(buf, channel);
  const file = join(dir, ...sub, `${title}${EXT}`);
  if (existsSync(file) && !overwrite) throw new Error(`${file} already exists; pass overwrite: true to replace it`);
  const mtime = now();
  const entries = { 'metainfo.xml': [strToU8(chainMeta({ title: name, folder: sub.join('/') })), { mtime }] };
  // The FX chain's own Data/* names, so presetparts.xml and channelpreset.xml point at the same files.
  const chainFiles = c.chain ? Object.keys(c.chain.files).filter((f) => f.startsWith('Data/')) : [];
  const inserts = c.inserts.map((i, n) => ({ ...i, dataFile: chainFiles[n] || `Data/data${n ? `(${n + 1})` : ''}.${i.dataExt}` }));
  if (c.chain) for (const [n, d] of Object.entries(c.chain.files)) entries[n] = [d, { mtime }];
  else entries['presetparts.xml'] = [strToU8(`${BOM}<?xml version="1.0" encoding="UTF-8"?>${NL}<PresetParts>${NL}</PresetParts>${NL}`), { mtime }];
  for (const i of inserts) entries[i.dataFile] = [i.data, { mtime }];
  entries[ENTRY] = [strToU8(presetXml({ title: name, channel: c.channel, settings: c.settings, inserts })), { mtime }];
  mkdirSync(join(dir, ...sub), { recursive: true });
  writeFileSync(file, zipSync(entries));
  return { saved: file, preset: [...sub, title].join('/'), channel: c.channel, settings: describeSettings(c.settings), plugins: inserts.map((i, n) => ({ slot: n, plugin: i.plugin })) };
}

// Every channel preset under dir: { preset, file, channel, plugins, settings }.
export function listChannelPresets({ filter, dir = presetDir() } = {}) {
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.toLowerCase().endsWith(EXT)) {
        const preset = relative(dir, p).split(sep).join('/').slice(0, -EXT.length);
        if (filter && !preset.toLowerCase().includes(String(filter).toLowerCase())) continue;
        try {
          const r = readChannelPreset(p);
          out.push({ preset, file: p, from: r.channel, plugins: r.inserts.map((i) => i.plugin), settings: describeSettings(r.settings) });
        } catch (e) {
          out.push({ preset, file: p, error: e.message });
        }
      }
    }
  };
  walk(dir);
  return { dir, presets: out };
}

// A preset by name ("Name", "Folder/Name") or a path to a .channelpreset.
export function resolveChannelPreset(spec, { dir = presetDir() } = {}) {
  if (!spec) throw new Error('load needs preset: a channel preset from action "list"');
  const s = String(spec);
  if (s.toLowerCase().endsWith(EXT) && existsSync(s)) return s;
  const want = s.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(new RegExp(`\\${EXT}$`, 'i'), '').toLowerCase();
  const all = listChannelPresets({ dir }).presets;
  const exact = all.filter((p) => p.preset.toLowerCase() === want);
  const hits = exact.length ? exact : all.filter((p) => p.preset.toLowerCase().endsWith('/' + want));
  if (hits.length === 1) return hits[0].file;
  if (hits.length > 1) throw new Error(`channel preset "${spec}" is ambiguous: ${hits.map((h) => h.preset).join(', ')}`);
  throw new Error(`no channel preset "${spec}"${all.length ? ` (have: ${all.map((p) => p.preset).join(', ')})` : ` in ${dir}; save one first`}`);
}

// ---- loading a preset into a song -----------------------------------------

// An insert block re-made for slot n of the channel labelled `label`: new UIDs
// (the same preset may go on two channels of one song) and its own state file.
export function retarget(block, { n, label, dataExt, plugin }) {
  const uids = new Map();
  let b = block.replace(/(<UID x:id="uniqueID" uid=")(\{[^}]+\})(")/g, (_, a, old, z) => {
    if (!uids.has(old)) uids.set(old, newUid());
    return a + uids.get(old) + z;
  });
  b = b.replace(/^(<Attributes name=")FX\d+(")/, `$1FX${String(n + 1).padStart(2, '0')}$2`);
  const path = `Presets/Channels/${safeName(label)}/${n + 1} - ${safeName(plugin || 'Insert')}.${dataExt}`;
  if (/<String x:id="presetPath" text="[^"]*"\/>/.test(b)) b = b.replace(/(<String x:id="presetPath" text=")[^"]*("\/>)/, `$1${esc(path)}$2`);
  else b = b.replace(/(\r?\n?\s*)<\/Attributes>\s*$/, `$1\t<String x:id="presetPath" text="${esc(path)}"/>$1</Attributes>`);
  return { block: b, path };
}

// Write a channel preset ({ settings, inserts }) onto `channel` of a song buffer.
// inserts: false keeps the channel's inserts; settings: false keeps its settings.
export function applyChannelPreset(buf, preset, { channel, inserts: doInserts = true, settings: doSettings = true } = {}) {
  if (!doInserts && !doSettings) throw new Error('nothing to load: inserts and settings are both false');
  const zip = new Archive(buf);
  let xml = zip.text(MIXER);
  if (xml === null) throw new Error(`no ${MIXER} in the song`);
  const { ch, label, rack, input } = channelEl(xml, channel);
  const report = { channel: label };
  const put = (name, data) => (zip.has(name) ? zip.set(name, data) : zip.add(name, data));
  // Edits run back to front so earlier offsets stay good: inserts (inside the
  // channel), then InputFX, then the channel's own start tag.
  const edits = [];
  if (doInserts) {
    if (!rack) throw new Error(`"${label}" has no insert rack in the file`);
    const { slots } = channelInserts(xml, label);
    const kids = elements(xml.slice(rack.start, rack.close));
    const presetsKid = kids.find((e) => e.depth === 1 && e.name === 'Attributes' && attr(e.tag, 'x:id') === 'Presets');
    const anchor = presetsKid ? rack.start + presetsKid.start : rack.closeStart;
    const lineStart = xml.lastIndexOf('\n', anchor) + 1;
    const indent = /^\s*$/.test(xml.slice(lineStart, anchor)) ? xml.slice(lineStart, anchor) : '\t\t\t\t\t';
    const eol = xml.includes('\r\n') ? '\r\n' : '\n';
    const made = preset.inserts.map((i, n) => {
      const r = retarget(i.block, { n, label, dataExt: i.dataExt, plugin: i.plugin });
      put(r.path, i.data);
      return r.block;
    });
    // Take the old slots out (with the whitespace before each), then put the new ones in front of the rack's Presets.
    const from = slots.length ? slots[0].start : anchor;
    const to = slots.length ? Math.max(...slots.map((s) => s.close)) : anchor;
    const head = slots.length ? xml.slice(xml.lastIndexOf('\n', from) + 1, from) : null;
    if (slots.length && head.trim() === '' && to <= anchor) {
      const between = xml.slice(to, anchor);
      const text = made.map((b) => b + eol + indent).join('');
      if (!/^\s*$/.test(between)) throw new Error(`"${label}": unexpected content between its inserts and the rack's presets`);
      edits.push([from, anchor, text]);
    } else {
      for (const s of [...slots].reverse()) edits.push([s.start, s.close, '']);
      edits.push([anchor, anchor, made.map((b) => b + eol + indent).join('')]);
    }
    report.inserts = preset.inserts.map((i, n) => ({ slot: n, plugin: i.plugin }));
    report.replaced = slots.length;
  }
  if (doSettings) {
    const s = preset.settings || {};
    if (s.input && input) {
      let tag = input.tag;
      for (const k of INPUT) if (s.input[k] !== undefined) tag = setAttr(tag, k, s.input[k]);
      edits.push([input.start, input.end, tag]);
    }
    let tag = ch.tag;
    for (const k of SETTINGS) if (s[k] !== undefined) tag = setAttr(tag, k, s[k]);
    edits.push([ch.start, ch.end, tag]);
    report.settings = describeSettings({ ...s, ...(s.input && !input ? { input: undefined } : {}) });
    if (s.input && !input) report.note = `"${label}" has no Input Controls, so the preset's input gain and polarity were left out`;
  }
  edits.sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  for (const [a, z, text] of edits) xml = splice(xml, a, z, text);
  channelInserts(xml, label); // still well formed, and the channel still there
  zip.set(MIXER, xml);
  return { buffer: zip.toBuffer(), ...report };
}

// ---- the tool -------------------------------------------------------------

const openSongFile = async (call) => {
  const song = await call('song');
  if (!song.fileUrl) throw new Error('The open song has never been saved; save it once (File/Save As) so it has a file');
  return song;
};

// action list | save | load. With `song` (a path), works on that saved file and
// leaves Studio One alone; without it, on the song open in Studio One.
export async function channelPreset(call, { action, channel, preset, name, folder, overwrite, inserts, settings, song }, { dir = presetDir(), now, ...pass } = {}) {
  if (action === 'list') return listChannelPresets({ filter: preset, dir });
  if (!channel) throw new Error(`${action} needs channel: the mixer channel label`);
  if (action === 'save') {
    if (!(name && safeName(name))) throw new Error('save needs name: what to call the channel preset');
    if (song) return { song, ...saveChannelPreset(readFileSync(song), { channel, name, folder, overwrite }, { dir, now }) };
    const s = await openSongFile(call);
    if (s.transport && s.transport.recording) throw new Error('Studio One is recording; stop first');
    const canSave = await call('command', { category: 'File', name: 'Save', checkOnly: true });
    if (canSave && canSave.enabled) await call('save', { newVersion: false });
    const file = fileURLToPath(s.fileUrl);
    return { song: file, songSaved: !!(canSave && canSave.enabled), ...saveChannelPreset(readFileSync(file), { channel, name, folder, overwrite }, { dir, now }) };
  }
  if (action === 'load') {
    const p = readChannelPreset(resolveChannelPreset(preset, { dir }));
    const edit = (buf) => applyChannelPreset(buf, p, { channel, inserts, settings });
    if (song) {
      const { buffer, ...report } = edit(readFileSync(song));
      const backup = backupPath(song, 'channel-preset');
      copyFileSync(song, backup);
      writeFileSync(song, buffer);
      return { song, backup, preset: p.title, ...report };
    }
    const r = await liveEditSong(call, edit, { backupAs: 'channel-preset', ...pass });
    return { preset: p.title, ...r };
  }
  throw new Error(`action is list, save or load, not ${action}`);
}

// ---- the Fat Channel as a unit --------------------------------------------

export const FAT = 'Fat Channel';
// Parameter names when no preset or remote map on this machine lists them: the
// sections seen in Fat Channel presets and BridgeComponent.js's comment.
const FALLBACK = ['filter.hpf', 'gate.on', 'gate.threshold', 'comp.on', 'comp.threshold', 'comp.ratio', 'comp.attack', 'comp.release', 'comp.gain', 'eq.on', 'limiter.on'];

// Parameters grouped by section: "comp.threshold" -> sections.comp.threshold.
export function bySection(params) {
  const out = {};
  for (const p of params) {
    const i = p.name.indexOf('.');
    const [sec, key] = i > 0 ? [p.name.slice(0, i), p.name.slice(i + 1)] : ['other', p.name];
    (out[sec] ||= {})[key] = { value: p.value, ...(p.text !== undefined ? { text: p.text } : {}), ...(p.min !== undefined ? { min: p.min, max: p.max } : {}) };
  }
  return out;
}

const fatSlot = (rack) => (rack ? rack.inserts.filter((i) => i.name === FAT || /^Fat Channel\b/i.test(i.name)) : []);

// Find (or with add, add) the Fat Channel on a channel; set any of `set`
// ({ "comp.threshold": "-20 dB", "comp.on": 1 }: a string is display text, a
// number a raw value); bypass or un-bypass it with `bypassed`; return every
// parameter by section. `section` narrows the read-back ("comp", "eq"…).
export async function fatChannel(call, { channel, slot, add = false, set = {}, bypassed, section } = {}, { names } = {}) {
  if (!channel) throw new Error('give channel: the mixer channel label');
  let [rack] = await call('inserts', { channel });
  let fats = fatSlot(rack);
  let added = false;
  if (slot !== undefined) fats = fats.filter((f) => f.slot === slot);
  if (!fats.length) {
    if (slot !== undefined) throw new Error(`slot ${slot} on "${channel}" is not a Fat Channel`);
    if (!add) throw new Error(`no Fat Channel on "${channel}"; pass add: true to add one`);
    await trackTask(call, { op: 'addPlugin', channel, plugin: FAT });
    [rack] = await call('inserts', { channel });
    fats = fatSlot(rack);
    if (!fats.length) throw new Error(`Studio One did not add a Fat Channel to "${channel}"`);
    fats = [fats[fats.length - 1]];
    added = true;
  }
  if (fats.length > 1) throw new Error(`"${channel}" has ${fats.length} Fat Channels (slots ${fats.map((f) => f.slot).join(', ')}); give slot`);
  const at = fats[0].slot;
  const changes = [];
  for (const [param, v] of Object.entries(set || {})) {
    if (typeof v !== 'string' && typeof v !== 'number') throw new Error(`set.${param}: give display text (a string) or a raw value (a number)`);
    const r = await call('setPluginParam', { channel, slot: at, param, ...(typeof v === 'string' ? { text: v } : { value: v }) });
    changes.push({ param, before: r.before, after: r.after });
  }
  if (bypassed !== undefined) await call('setInsertBypass', { channel, slot: at, bypassed });
  let known = names || pluginParamNames(FAT).names;
  if (!known.length) known = FALLBACK;
  for (const p of Object.keys(set || {})) if (!known.includes(p)) known = [...known, p];
  const want = section ? known.filter((n) => n.toLowerCase().startsWith(String(section).toLowerCase() + '.')) : known;
  const r = want.length ? await call('pluginParams', { channel, slot: at, names: want }) : { params: [] };
  [rack] = await call('inserts', { channel });
  const now = rack && rack.inserts.find((i) => i.slot === at);
  return {
    channel,
    slot: at,
    ...(added ? { added: true, note: 'One live_undo removes the added Fat Channel.' } : {}),
    ...(now && now.bypassed != null ? { bypassed: !!now.bypassed } : {}),
    ...(changes.length ? { changes } : {}),
    sections: bySection(r.params || []),
  };
}
