// Routing and sends in a saved .song: Devices/audiomixer.xml. Studio One 5.5's
// scripts cannot send a channel to an FX channel or bus that already exists,
// nor reliably route an instrument's channel (mp-0g4, mp-uj1), so these edits
// are made in the file, the way they were done by hand on 2026-12-05.
//
// Shape (from songs Studio One 5.5.2 saved):
//
//   <ChannelGroup name="AudioTrack|AudioSynth|AudioGroup|AudioEffect|AudioOutput|AudioInput">
//     <AudioTrackChannel ... label="Vox" ...>
//       <UID x:id="uniqueID" uid="{…}"/>
//       <Connection x:id="destination" objectID="{<bus uid>}/Input" friendlyName="Music Bus"/>   output
//       <Attributes x:id="Sends">
//         <Attributes name="Send01" bypass="0" prefader="0" level="<linear>" pan="0.5">
//           <Connection x:id="destination" objectID="{<fx uid>}/Input" friendlyName="Dub Verb"/>
//         </Attributes>
//         <Attributes x:id="Presets" pname="default" dirty="0"/>
//       </Attributes>
//
// A channel refers to its output and its send targets by UID. Edits are
// textual, so the rest of the file stays as Studio One wrote it.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { Archive } from './instruments.js';
import { backupPath, liveEditSong } from './reload.js';

export const MIXER = 'Devices/audiomixer.xml';

const KINDS = { AudioTrack: 'audio', AudioSynth: 'instrument', AudioGroup: 'bus', AudioEffect: 'fx', AudioOutput: 'output', AudioInput: 'input' };
const ROUTE_TARGETS = ['AudioGroup', 'AudioEffect', 'AudioOutput'];
const SEND_TARGETS = ['AudioGroup', 'AudioEffect'];
const SOURCES = ['AudioTrack', 'AudioSynth', 'AudioGroup', 'AudioEffect'];

const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attrRaw = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return m ? m[1] : null;
};
const attr = (tag, name) => {
  const r = attrRaw(tag, name);
  return r === null ? null : unesc(r);
};

// Every element with its depth and offsets: { name, tag, depth, start, end (after the start tag), close (after the end tag) }.
export function elements(xml) {
  const out = [];
  const stack = [];
  const re = /<(\/?)([A-Za-z][\w:.-]*)((?:[^>"]|"[^"]*")*?)(\/?)>/g;
  let m;
  while ((m = re.exec(xml))) {
    const [whole, closing, name, , selfClosing] = m;
    if (closing) {
      const el = stack.pop();
      if (!el || el.name !== name) throw new Error(`${MIXER}: unexpected </${name}>`);
      el.close = m.index + whole.length;
      el.closeStart = m.index;
      continue;
    }
    const el = { name, tag: whole, depth: stack.length, start: m.index, end: m.index + whole.length, parent: stack[stack.length - 1] || null };
    out.push(el);
    if (selfClosing) {
      el.close = el.end;
      el.closeStart = el.end;
    } else stack.push(el);
  }
  return out;
}

const within = (el, outer) => el.start > outer.start && el.close <= outer.close;
const childrenOf = (els, parent) => els.filter((e) => e.parent === parent);
const uidOfConnection = (tag) => {
  const id = attr(tag, 'objectID') || '';
  const m = id.match(/^(\{[^}]+\})\/Input$/);
  return m ? m[1] : null;
};
const toDb = (level) => (level > 0 ? Math.round(20 * Math.log10(level) * 10) / 10 : null);

// The mixer's channels, each with its output and sends, and where they are in the text.
export function parseMixer(xml) {
  const els = elements(xml);
  const channels = [];
  for (const group of els.filter((e) => e.name === 'ChannelGroup')) {
    const groupName = attr(group.tag, 'name');
    for (const ch of childrenOf(els, group)) {
      if (!/^Audio\w*Channel$/.test(ch.name)) continue;
      const kids = childrenOf(els, ch);
      const uidEl = kids.find((k) => k.name === 'UID' && attr(k.tag, 'x:id') === 'uniqueID');
      const dest = kids.find((k) => k.name === 'Connection' && attr(k.tag, 'x:id') === 'destination');
      const sendsEl = kids.find((k) => k.name === 'Attributes' && attr(k.tag, 'x:id') === 'Sends');
      const sends = sendsEl
        ? childrenOf(els, sendsEl)
            .filter((k) => k.name === 'Attributes' && /^Send\d+$/.test(attr(k.tag, 'name') || ''))
            .map((k) => {
              const c = els.find((e) => e.parent === k && e.name === 'Connection');
              const level = Number(attr(k.tag, 'level'));
              return { el: k, name: attr(k.tag, 'name'), level, prefader: attr(k.tag, 'prefader') === '1', bypass: attr(k.tag, 'bypass') === '1', toUid: c ? uidOfConnection(c.tag) : null, toLabel: c ? attr(c.tag, 'friendlyName') : null };
            })
        : null;
      channels.push({
        group: groupName,
        kind: KINDS[groupName] || groupName,
        label: attr(ch.tag, 'label'),
        labelRaw: attrRaw(ch.tag, 'label'),
        uid: uidEl ? attr(uidEl.tag, 'uid') : null,
        el: ch,
        dest,
        destUid: dest ? uidOfConnection(dest.tag) : null,
        sendsEl,
        sends,
        presets: sendsEl ? childrenOf(els, sendsEl).find((k) => k.name === 'Attributes' && attr(k.tag, 'x:id') === 'Presets') : null,
      });
    }
  }
  return channels;
}

// What song_mixer shows: every channel that can be routed, its output and its sends.
export function songMixer(buf) {
  const zip = new Archive(buf);
  const xml = zip.text(MIXER);
  if (xml === null) throw new Error(`no ${MIXER} in the song`);
  const chans = parseMixer(xml);
  const byUid = new Map(chans.map((c) => [c.uid, c]));
  return chans
    .filter((c) => c.group !== 'AudioInput')
    .map((c) => ({
      channel: c.label,
      kind: c.kind,
      ...(c.dest ? { output: byUid.get(c.destUid)?.label ?? attr(c.dest.tag, 'friendlyName') } : {}),
      ...(c.sends ? { sends: c.sends.map((s) => ({ to: byUid.get(s.toUid)?.label ?? s.toLabel, levelDb: toDb(s.level), prefader: s.prefader, ...(s.bypass ? { bypassed: true } : {}) })) } : {}),
    }));
}

function find(chans, label, allowed, role) {
  const want = String(label);
  let hits = chans.filter((c) => c.label === want && allowed.includes(c.group));
  if (!hits.length && role === 'to' && /^main$/i.test(want)) hits = chans.filter((c) => c.group === 'AudioOutput').slice(0, 1);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`more than one channel is named "${want}" (${hits.map((h) => h.kind).join(', ')}); rename one first`);
  const elsewhere = chans.filter((c) => c.label === want);
  if (elsewhere.length) throw new Error(`"${want}" is ${elsewhere[0].kind === 'input' ? 'an input' : `a ${elsewhere[0].kind} channel`}, which cannot be ${role === 'to' ? 'a target here' : 'routed or sent from'}`);
  const names = chans.filter((c) => allowed.includes(c.group)).map((c) => c.label);
  throw new Error(`no channel named "${want}"${names.length ? ` (${role === 'to' ? 'targets' : 'channels'}: ${names.join(', ')})` : ''}`);
}

// Would an edge from -> to close a loop? Edges are outputs and sends.
function reaches(chans, fromUid, toUid) {
  const byUid = new Map(chans.map((c) => [c.uid, c]));
  const seen = new Set();
  const todo = [fromUid];
  while (todo.length) {
    const u = todo.pop();
    if (u === toUid) return true;
    if (seen.has(u)) continue;
    seen.add(u);
    const c = byUid.get(u);
    if (!c) continue;
    if (c.destUid) todo.push(c.destUid);
    for (const s of c.sends || []) if (s.toUid) todo.push(s.toUid);
  }
  return false;
}

const connection = (target) => `<Connection x:id="destination" objectID="${target.uid}/Input" friendlyName="${target.labelRaw}"/>`;
const splice = (xml, start, end, text) => xml.slice(0, start) + text + xml.slice(end);

export function routeChannel(xml, { channel, to }) {
  const chans = parseMixer(xml);
  const src = find(chans, channel, SOURCES, 'from');
  const dst = find(chans, to, ROUTE_TARGETS, 'to');
  if (src === dst) throw new Error(`"${src.label}" cannot be routed to itself`);
  if (!src.dest) throw new Error(`"${src.label}" has no output connection in the file`);
  const before = chans.find((c) => c.uid === src.destUid)?.label ?? attr(src.dest.tag, 'friendlyName');
  if (src.destUid === dst.uid) return { xml, change: { route: src.label, from: before, to: dst.label, unchanged: true } };
  if (reaches(chans, dst.uid, src.uid)) throw new Error(`routing "${src.label}" to "${dst.label}" would make a loop ("${dst.label}" already feeds "${src.label}")`);
  return { xml: splice(xml, src.dest.start, src.dest.close, connection(dst)), change: { route: src.label, from: before, to: dst.label } };
}

const formatLevel = (db) => {
  if (db === undefined || db === null || db === -Infinity) return '0';
  if (typeof db !== 'number' || !Number.isFinite(db) || db > 10) throw new Error('level_db must be a number up to +10 (or omitted for -inf)');
  return String(Math.pow(10, db / 20));
};

export function addSend(xml, { channel, to, level_db, prefader }) {
  const chans = parseMixer(xml);
  const src = find(chans, channel, SOURCES, 'from');
  const dst = find(chans, to, SEND_TARGETS, 'to');
  if (src === dst) throw new Error(`"${src.label}" cannot send to itself`);
  if (!src.sendsEl) throw new Error(`"${src.label}" has no sends in the file`);
  const level = formatLevel(level_db);
  const existing = src.sends.find((s) => s.toUid === dst.uid);
  if (existing) {
    // Already sending there: set its level / pre-fader instead of adding a second send.
    let tag = existing.el.tag;
    if (level_db !== undefined) tag = tag.replace(/(\slevel=")[^"]*"/, `$1${level}"`);
    if (prefader !== undefined) tag = tag.replace(/(\sprefader=")[^"]*"/, `$1${prefader ? 1 : 0}"`);
    const change = { send: src.label, to: dst.label, levelDb: toDb(Number(attr(tag, 'level'))), prefader: attr(tag, 'prefader') === '1', updated: true };
    return { xml: splice(xml, existing.el.start, existing.el.end, tag), change };
  }
  if (reaches(chans, dst.uid, src.uid)) throw new Error(`a send from "${src.label}" to "${dst.label}" would make a loop ("${dst.label}" already feeds "${src.label}")`);
  const n = Math.max(0, ...src.sends.map((s) => Number(s.name.slice(4)))) + 1;
  const name = `Send${String(n).padStart(2, '0')}`;
  // Indent like the Presets line the send goes in front of (or the Sends element's first child).
  const anchor = src.presets ? src.presets.start : src.sendsEl.closeStart;
  const lineStart = xml.lastIndexOf('\n', anchor) + 1;
  const indent = src.presets ? xml.slice(lineStart, anchor) : xml.slice(lineStart, anchor) + '\t';
  const block =
    `<Attributes name="${name}" bypass="0" prefader="${prefader ? 1 : 0}" level="${level}" pan="0.5">\n` +
    `${indent}\t${connection(dst)}\n` +
    `${indent}</Attributes>\n${indent}`;
  const at = src.presets ? src.presets.start : src.sendsEl.closeStart;
  return { xml: splice(xml, at, at, block), change: { send: src.label, to: dst.label, levelDb: toDb(Number(level)), prefader: !!prefader, added: name } };
}

// routes: [{ channel, to }], sends: [{ channel, to, level_db?, prefader? }].
// Every edit is checked before any is kept; returns the new song buffer.
export function mixEdit(buf, { routes = [], sends = [] } = {}) {
  if (!routes.length && !sends.length) throw new Error('nothing to change: give routes or sends');
  const zip = new Archive(buf);
  let xml = zip.text(MIXER);
  if (xml === null) throw new Error(`no ${MIXER} in the song`);
  const changes = [];
  for (const r of routes) {
    const out = routeChannel(xml, r);
    xml = out.xml;
    changes.push(out.change);
  }
  for (const s of sends) {
    const out = addSend(xml, s);
    xml = out.xml;
    changes.push(out.change);
  }
  parseMixer(xml); // still well formed
  zip.set(MIXER, xml);
  return { buffer: zip.toBuffer(), changes };
}

// A closed song on disk, keeping the old file as "<song> before-mix.song.bak".
export function fileMixEdit(path, edits) {
  const { buffer, changes } = mixEdit(readFileSync(path), edits);
  const backup = backupPath(path, 'mix');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, changes };
}

// live_add_send with `to`: a send from a channel to a bus or FX channel that already
// exists, in the song open in Studio One (#4). Scripts cannot do this on 5.5.2
// (so-d4c.1 survey), so it goes through the reload pass: save, close, write the
// send, reopen. Returns the channel's sends as the reopened song has them.
export async function liveAddSendTo(call, { channel, to, level_db, prefader }, opts = {}) {
  const r = await liveEditSong(call, (buf) => mixEdit(buf, { sends: [{ channel, to, level_db, prefader }] }), { backupAs: 'send', ...opts });
  const chan = songMixer(readFileSync(r.song)).find((c) => c.channel === channel);
  return { ...r, channel, sends: chan ? chan.sends : [] };
}
