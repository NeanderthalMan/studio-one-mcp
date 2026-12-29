// Patterns (Studio One's step-sequencer parts) on instrument tracks in a saved
// song: read their variations and steps, create a pattern part, and set its
// steps, length and variations (so-97c.4).
//
// Why the saved song: Studio One 5.5.2 gives scripts nothing past the selection
// commands (so-97c.1). "Convert Part to Pattern" works live, but a pattern event
// has no sequence iterator, the 22 Pattern/* commands are disabled unless the
// pattern editor has focus and take no arguments, and PatternFunctions /
// MusicPatternFunctions are null. So this edits the .song, as notefile.js does
// for notes, and the open song goes through live_reload_song.
//
// Format (from the factory "House Techno" template that ships with Studio One
// 5.5.2, which Studio One opens with its patterns playing):
//  - Song/mediapool.xml, folder "Pattern":
//      <MusicPatternClip mediaID="{guid}" useCount="n">
//        <Url x:id="dataPath" type="1" url="media:///Performances/<track>/<name>(k).pattern"/>
//      </MusicPatternClip>
//  - Song/song.xml, in the track's Events list:
//      <MusicPatternPart velocity="0" activePatternID="{variation id}" clipID="{guid}"
//                        start="16" timeFormat="2" length="4" name="Kick"/>
//    start and length are quarter-note beats (start left out at 0); the part
//    loops its active variation for its whole length. activePatternID is left
//    out when the pattern's first variation is the one playing.
//  - The .pattern file is XML (UTF-8 with a BOM), one PatternPerformance per
//    variation:
//      <PatternBank><List x:id="performances">
//        <PatternPerformance [melodic="1"] stepCount="16" stepLength="0.25" id="{guid}" title="Variation 1">
//          <PatternStep [start="4"] pitch="60" velocity="0.6000000238…" [mute="1"]/>
//    start is the step index from 0 (left out at 0), stepLength is in beats
//    (0.25 = a 16th), velocity is 0..1 holding a float32, mute="1" is a step
//    that is there but switched off. melodic="1" is the melodic (not drum) mode.
//    Studio One adds noteId="n" to each step when it saves; it opens steps
//    without one, so new steps are written without it.
// Attributes this does not know are kept as they were on every variation and
// step the edit does not replace.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Archive } from './instruments.js';
import { backupPath } from './reload.js';
import { readSong } from './song.js';
import { parseXml, kids, byXid } from './xml.js';
import { mediaTracks, pickTrack, insertEvent } from './audioimport.js';

const EPS = 1e-6;
const MAX_STEPS = 128;
const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unesc(m[1]) : undefined;
};
// Set (or, with undefined, remove) one attribute of an opening tag.
function setAttr(tag, name, value) {
  const re = new RegExp(`\\s${name}="[^"]*"`);
  if (value === undefined) return tag.replace(re, '');
  if (re.test(tag)) return tag.replace(re, ` ${name}="${esc(value)}"`);
  return tag.replace(/\s*(\/?)>$/, (m, slash) => ` ${name}="${esc(value)}"${slash}>`);
}
const guid = () => `{${randomUUID().toUpperCase()}}`;
const BOM = '﻿';

// MIDI velocity 1..127 <-> the stored 0..1 float32.
const velocityToRaw = (v) => Math.fround(Math.max(0, Math.min(127, Math.round(v))) / 127);
const velocityFromRaw = (raw) => Math.round(Number(raw ?? 0) * 127);

const asText = (zip, name) => {
  const t = zip.text(name);
  if (t === null) throw new Error(`no ${name} in the song`);
  return t;
};

// ---- the .pattern file ------------------------------------------------------------

// [{ attrs, steps: [attrs] }] from a .pattern file's text.
export function parsePatternBank(text) {
  const root = parseXml(text);
  if (!root || root.tag !== 'PatternBank') throw new Error('not a pattern file (no <PatternBank>)');
  const list = byXid(root, 'performances') || kids(root, 'List')[0];
  return kids(list, 'PatternPerformance').map((p) => ({ attrs: { ...p.attrs }, steps: kids(p, 'PatternStep').map((s) => ({ ...s.attrs })) }));
}

const attrText = (attrs) =>
  Object.entries(attrs)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => ` ${k}="${esc(v)}"`)
    .join('');

// Studio One's layout: BOM, tabs, one step per line.
export function writePatternBank(variations) {
  const lines = [`${BOM}<?xml version="1.0" encoding="UTF-8"?>`, '<PatternBank>', '\t<List x:id="performances">'];
  for (const v of variations) {
    if (!v.steps.length) {
      lines.push(`\t\t<PatternPerformance${attrText(v.attrs)}/>`);
      continue;
    }
    lines.push(`\t\t<PatternPerformance${attrText(v.attrs)}>`);
    for (const s of v.steps) lines.push(`\t\t\t<PatternStep${attrText(s)}/>`);
    lines.push('\t\t</PatternPerformance>');
  }
  lines.push('\t</List>', '</PatternBank>', '');
  return lines.join('\n');
}

// What a reader sees of one variation. Steps count from 1, as the editor shows them.
function variationView(v, i) {
  const stepCount = Number(v.attrs.stepCount ?? 16);
  const stepLength = Number(v.attrs.stepLength ?? 0.25);
  return {
    variation: i + 1,
    title: v.attrs.title ?? '',
    ...(v.attrs.id ? { id: v.attrs.id } : {}),
    steps: stepCount,
    stepLength,
    lengthBeats: round(stepCount * stepLength, 6),
    ...(v.attrs.melodic === '1' ? { melodic: true } : {}),
    notes: v.steps
      .map((s) => ({
        step: Number(s.start ?? 0) + 1,
        pitch: Number(s.pitch),
        velocity: velocityFromRaw(s.velocity),
        ...(s.mute === '1' ? { muted: true } : {}),
      }))
      .sort((a, b) => a.step - b.step || a.pitch - b.pitch),
  };
}

// ---- the song ---------------------------------------------------------------------

// Pattern clips in mediapool.xml: Map mediaID -> { open, start, end, entry, useCount }.
function patternClips(pool) {
  const out = new Map();
  for (const m of pool.matchAll(/<MusicPatternClip\b[^>]*>[\s\S]*?<\/MusicPatternClip>/g)) {
    const open = m[0].slice(0, m[0].indexOf('>') + 1);
    const url = /<Url x:id="dataPath"[^>]*\surl="([^"]*)"/.exec(m[0]);
    const u = url ? unesc(url[1]) : '';
    out.set(attr(open, 'mediaID'), {
      start: m.index,
      open,
      entry: u.startsWith('media:///') ? decodeURI(u.slice('media:///'.length)) : null,
      useCount: Number(attr(open, 'useCount') ?? 1),
    });
  }
  return out;
}

// The pattern parts of one track, in time order: [{ index, tag, at, clipId, startBeats, lengthBeats, name, active }].
function patternParts(xml, tr) {
  const body = xml.slice(tr.openEnd, tr.end);
  const parts = [];
  for (const m of body.matchAll(/<MusicPatternPart\b[^>]*?\/?>/g)) {
    const tag = m[0];
    parts.push({
      tag,
      at: tr.openEnd + m.index,
      clipId: attr(tag, 'clipID'),
      startBeats: Number(attr(tag, 'start') ?? 0),
      lengthBeats: Number(attr(tag, 'length') ?? 0),
      name: attr(tag, 'name') ?? '',
      active: attr(tag, 'activePatternID'),
    });
  }
  parts.sort((a, b) => a.startBeats - b.startBeats || a.at - b.at);
  parts.forEach((p, i) => (p.index = i + 1));
  return parts;
}

function instrumentTrack(xml, name) {
  if (!name) throw new Error('track: the name of an instrument track');
  const tracks = mediaTracks(xml);
  const tr = pickTrack(tracks, name);
  if (!tr) {
    const names = tracks.filter((x) => x.mediaType === 'Music').map((x) => x.name);
    throw new Error(`no track named ${name}; instrument tracks: ${names.join(', ') || 'none'}`);
  }
  if (tr.mediaType !== 'Music') throw new Error(`${tr.name} is not an instrument track (it is ${tr.mediaType || 'not a media track'}); patterns go on instrument tracks`);
  return tr;
}

function partView(p, clips, zip, t) {
  const clip = clips.get(p.clipId);
  const text = clip?.entry ? zip.text(clip.entry) : null;
  const variations = text ? parsePatternBank(text).map(variationView) : [];
  const activeIdx = p.active ? variations.findIndex((v) => v.id === p.active) : 0;
  return {
    part: p.index,
    name: p.name,
    ...t.span(p.startBeats, p.lengthBeats),
    activeVariation: activeIdx >= 0 ? activeIdx + 1 : null,
    ...(clip && clip.useCount > 1 ? { shared: `this pattern is shared with ${clip.useCount - 1} other part(s): an edit changes them all` } : {}),
    ...(!text ? { missing: `its pattern file ${clip?.entry || '(none)'} is not in the song` } : {}),
    variations,
  };
}

// Every pattern part of a track (or of every instrument track), with variations and steps.
export function readPatterns(buf, { track, part } = {}, { path = 'song.song' } = {}) {
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  const xml = asText(zip, 'Song/song.xml');
  const clips = patternClips(asText(zip, 'Song/mediapool.xml'));
  const trs = track ? [instrumentTrack(xml, track)] : mediaTracks(xml).filter((x) => x.mediaType === 'Music');
  const out = [];
  for (const tr of trs) {
    let parts = patternParts(xml, tr);
    if (part !== undefined) {
      if (!parts.some((p) => p.index === part)) throw new Error(`${tr.name} has ${parts.length} pattern part(s); part must be 1 to ${parts.length}`);
      parts = parts.filter((p) => p.index === part);
    }
    if (track || parts.length) out.push({ track: tr.name, patterns: parts.map((p) => partView(p, clips, zip, t)) });
  }
  return { song: song.title, tracks: out };
}

export function songPatterns(path, opts) {
  return { file: path, ...readPatterns(readFileSync(path), opts, { path }) };
}

// ---- writing ------------------------------------------------------------------

function checkStepCount(v, what) {
  if (!Number.isInteger(v) || v < 1 || v > MAX_STEPS) throw new Error(`${what}: steps is a whole number of steps, 1-${MAX_STEPS}, not ${v}`);
}
function checkStepLength(v, what) {
  if (!(typeof v === 'number' && v > 0 && v <= 4)) throw new Error(`${what}: step_length is in beats (0.25 = a 16th note), more than 0 and at most 4, not ${v}`);
}

// The steps of one variation, checked, as PatternStep attrs.
function stepAttrs(notes, stepCount, what) {
  const seen = new Set();
  return notes
    .map((n, i) => {
      const w = `${what}, note ${i + 1}`;
      if (!Number.isInteger(n.step) || n.step < 1 || n.step > stepCount) throw new Error(`${w}: step is 1-${stepCount} (the pattern has ${stepCount} steps), not ${n.step}`);
      if (!Number.isInteger(n.pitch) || n.pitch < 0 || n.pitch > 127) throw new Error(`${w}: pitch is a MIDI note number 0-127, not ${n.pitch}`);
      if (n.velocity !== undefined && !(typeof n.velocity === 'number' && n.velocity >= 1 && n.velocity <= 127)) throw new Error(`${w}: velocity is 1-127, not ${n.velocity}`);
      const key = `${n.step}:${n.pitch}`;
      if (seen.has(key)) throw new Error(`${w}: step ${n.step} already has pitch ${n.pitch}`);
      seen.add(key);
      return { step: n.step, attrs: { ...(n.step > 1 ? { start: String(n.step - 1) } : {}), pitch: String(n.pitch), velocity: String(velocityToRaw(n.velocity ?? 100)), ...(n.muted ? { mute: '1' } : {}) } };
    })
    .sort((a, b) => a.step - b.step || Number(a.attrs.pitch) - Number(b.attrs.pitch))
    .map((s) => s.attrs);
}

// The new variation list: `variations` replaces the list, entry i keeping the
// id (and, without notes, the steps) of the variation i that was there.
// step_count / step_length / melodic at the top apply to every variation.
function buildVariations(old, { variations, steps, step_length, melodic }, what) {
  if (steps !== undefined) checkStepCount(steps, what);
  if (step_length !== undefined) checkStepLength(step_length, what);
  const wanted = variations ?? old.map(() => ({}));
  if (!wanted.length) throw new Error(`${what}: a pattern needs at least one variation`);
  return wanted.map((v, i) => {
    const w = `${what}, variation ${i + 1}`;
    const prev = old[i];
    const stepCount = v.steps ?? steps ?? Number(prev?.attrs.stepCount ?? old[0]?.attrs.stepCount ?? 16);
    const stepLength = v.step_length ?? step_length ?? Number(prev?.attrs.stepLength ?? old[0]?.attrs.stepLength ?? 0.25);
    checkStepCount(stepCount, w);
    checkStepLength(stepLength, w);
    const mel = v.melodic ?? melodic ?? (prev ? prev.attrs.melodic === '1' : old[0]?.attrs.melodic === '1');
    let stepList;
    if (v.notes) stepList = stepAttrs(v.notes, stepCount, w);
    else {
      stepList = prev ? prev.steps : [];
      const over = stepList.filter((s) => Number(s.start ?? 0) >= stepCount);
      if (over.length) throw new Error(`${w}: it has notes on step(s) ${[...new Set(over.map((s) => Number(s.start) + 1))].join(', ')}, past the new ${stepCount} steps; give its notes again`);
    }
    // Studio One's attribute order: melodic, stepCount, stepLength, id, title, then anything else it had.
    const attrs = {
      ...(mel ? { melodic: '1' } : {}),
      stepCount: String(stepCount),
      stepLength: String(stepLength),
      id: prev?.attrs.id || guid(),
      title: v.title ?? prev?.attrs.title ?? `Variation ${i + 1}`,
    };
    for (const [k, val] of Object.entries(prev?.attrs || {})) if (!(k in attrs) && k !== 'melodic') attrs[k] = val;
    return { attrs, steps: stepList };
  });
}

// Which variation plays: a number from 1 or a title; undefined keeps the part's.
function activeId(list, active, current, what) {
  if (active === undefined) {
    if (current && list.some((v) => v.attrs.id === current)) return current;
    return undefined; // the first one
  }
  const i = typeof active === 'number' ? active - 1 : list.findIndex((v) => v.attrs.title === active);
  if (!(i >= 0 && i < list.length)) throw new Error(`${what}: active is a variation number 1-${list.length} or a title (${list.map((v) => JSON.stringify(v.attrs.title)).join(', ')}), not ${JSON.stringify(active)}`);
  return i === 0 ? undefined : list[i].attrs.id;
}

const SAFE_NAME = (s) => String(s).replace(/[^A-Za-z0-9 _.-]+/g, '_').trim() || 'Pattern';

// Add a new clip to the pool's "Pattern" folder (made if missing).
function addPatternClip(pool, clipId, entry) {
  const clip = `<MusicPatternClip mediaID="${clipId}" useCount="1"><Url x:id="dataPath" type="1" url="media:///${esc(entry)}"/></MusicPatternClip>`;
  const folder = /<MediaFolder\b[^>]*\sname="Pattern"[^>]*>/.exec(pool);
  if (folder) {
    const at = folder.index + folder[0].length;
    return pool.slice(0, at) + clip + pool.slice(at);
  }
  const root = /<Attributes x:id="rootFolder"[^>]*>/.exec(pool);
  if (!root) throw new Error('Song/mediapool.xml has no rootFolder');
  const at = root.index + root[0].length;
  return pool.slice(0, at) + `<MediaFolder name="Pattern">${clip}</MediaFolder>` + pool.slice(at);
}

// A free Performances/<track>/<name>(k).pattern, k one past every (k) in Performances/.
function newEntry(zip, track, name) {
  let k = -1;
  for (const n of zip.names()) {
    const m = /^Performances\/.*\((\d+)\)\.[a-z]+$/i.exec(n);
    if (m) k = Math.max(k, Number(m[1]));
  }
  let entry;
  do entry = `Performances/${SAFE_NAME(track)}/${SAFE_NAME(name)}(${++k}).pattern`;
  while (zip.has(entry));
  return entry;
}

// Create a pattern part, or change one, on an instrument track in a song buffer.
// edit: { track, part?, create?: { at, name? }, steps?, step_length?, melodic?,
//         variations?: [{ title?, steps?, step_length?, melodic?, notes?: [{ step, pitch, velocity?, muted? }] }],
//         active?, length? }.
// Returns the new buffer and the part as read back from the written bytes.
export function patternEdit(buf, edit = {}, { path = 'song.song' } = {}) {
  const { track, part, create, length, active } = edit;
  if (create && part !== undefined) throw new Error('give part to change a pattern, or create to make one, not both');
  if (length !== undefined && !(typeof length === 'number' && length > 0)) throw new Error(`length is the part's length in beats and must be more than 0, not ${length}`);
  const song = readSong(path, { buffer: buf });
  const t = song._t;
  const zip = new Archive(buf);
  let xml = asText(zip, 'Song/song.xml');
  let pool = asText(zip, 'Song/mediapool.xml');
  const tr = instrumentTrack(xml, track);
  const what = create ? `create on ${tr.name}` : `${tr.name} part ${part ?? '?'}`;
  let clipId;
  let report;

  if (create) {
    if (create.at === undefined) throw new Error(`${what}: give create.at, a song position (seconds or "bar.beat")`);
    let startBeats;
    try {
      startBeats = round(t.toBeats(create.at), 6);
    } catch (e) {
      throw new Error(`${what}: ${e.message}`);
    }
    const name = create.name || tr.name;
    const list = buildVariations([], { ...edit, variations: edit.variations ?? [{}] }, what);
    const act = activeId(list, active, undefined, what);
    const loop = Number(list[act ? list.findIndex((v) => v.attrs.id === act) : 0].attrs.stepCount) * Number(list[0].attrs.stepLength);
    const len = length ?? round(loop, 6);
    clipId = guid();
    const entry = newEntry(zip, tr.name, name);
    zip.add(entry, writePatternBank(list));
    pool = addPatternClip(pool, clipId, entry);
    const event =
      `<MusicPatternPart velocity="0"${act ? ` activePatternID="${act}"` : ''} clipID="${clipId}"` +
      `${startBeats > EPS ? ` start="${startBeats}"` : ''} timeFormat="2" length="${len}" name="${esc(name)}"/>`;
    xml = insertEvent(xml, tr, event);
    report = { created: { entry, clipId } };
  } else {
    const parts = patternParts(xml, tr);
    if (!parts.length) throw new Error(`${tr.name} has no pattern parts; pass create to make one`);
    let p;
    if (part === undefined) {
      if (parts.length > 1) throw new Error(`${tr.name} has ${parts.length} pattern parts; give part (1-${parts.length}, in time order)`);
      p = parts[0];
    } else {
      p = parts.find((x) => x.index === part);
      if (!p) throw new Error(`${tr.name} has ${parts.length} pattern part(s); part must be 1 to ${parts.length}`);
    }
    const touchesBank = edit.variations !== undefined || edit.steps !== undefined || edit.step_length !== undefined || edit.melodic !== undefined;
    if (!touchesBank && length === undefined && active === undefined) throw new Error(`${what}: give variations, steps, step_length, melodic, active or length to change`);
    clipId = p.clipId;
    const clip = patternClips(pool).get(clipId);
    if (!clip?.entry) throw new Error(`${what}: its pattern clip ${clipId} is not in the media pool`);
    const text = zip.text(clip.entry);
    if (text === null) throw new Error(`${what}: its pattern file ${clip.entry} is not in the song`);
    const old = parsePatternBank(text);
    const list = touchesBank ? buildVariations(old, edit, what) : old;
    if (touchesBank) zip.set(clip.entry, writePatternBank(list));
    const act = activeId(list, active, p.active, what);
    let tag = setAttr(p.tag, 'activePatternID', act);
    if (length !== undefined) tag = setAttr(tag, 'length', String(length));
    xml = xml.slice(0, p.at) + tag + xml.slice(p.at + p.tag.length);
    // A variation the other parts on this clip pointed at may be gone: point them at the first.
    if (touchesBank && clip.useCount > 1) {
      const ids = new Set(list.map((v) => v.attrs.id));
      for (const other of mediaTracks(xml).flatMap((x) => patternParts(xml, x)).filter((x) => x.clipId === clipId && x.active && !ids.has(x.active)).sort((a, b) => b.at - a.at)) {
        xml = xml.slice(0, other.at) + setAttr(other.tag, 'activePatternID', undefined) + xml.slice(other.at + other.tag.length);
      }
    }
    report = { changed: { part: p.index, ...(clip.useCount > 1 ? { shared: `the pattern is shared with ${clip.useCount - 1} other part(s), which change too` } : {}) } };
  }

  zip.set('Song/song.xml', xml);
  zip.set('Song/mediapool.xml', pool);
  const buffer = zip.toBuffer();

  // Read it back before keeping it.
  const back = readPatterns(buffer, { track: tr.name }, { path }).tracks[0].patterns;
  const xmlBack = asText(new Archive(buffer), 'Song/song.xml');
  const mine = patternParts(xmlBack, pickTrack(mediaTracks(xmlBack), tr.name)).filter((x) => x.clipId === clipId);
  const view = back.filter((v) => mine.some((m) => m.index === v.part));
  if (!view.length || view.some((v) => v.missing || !v.variations.length)) throw new Error(`the pattern did not read back on ${tr.name}; nothing was written`);
  return { buffer, track: tr.name, ...report, readBack: view };
}

// A closed song on disk, keeping the old file as "<song> before-patterns.song.bak".
export function filePatternEdit(path, edits) {
  const { buffer, ...report } = patternEdits(readFileSync(path), edits, { path });
  const backup = backupPath(path, 'patterns');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}

// Several edits in order (live_reload_song patterns, song_pattern_edit).
export function patternEdits(buf, edits = [], opts = {}) {
  if (!edits.length) throw new Error('give at least one pattern edit');
  const patterns = [];
  for (const e of edits) {
    const { buffer, ...report } = patternEdit(buf, e, opts);
    buf = buffer;
    patterns.push(report);
  }
  return { buffer: buf, patterns };
}
