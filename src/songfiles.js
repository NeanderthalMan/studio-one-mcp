// Opening, creating, switching between and closing songs in the running Studio
// One (so-ciz.2).
//
// None of it goes through a Studio One command that takes a file: File/Open and
// File/New Song only open dialogs, and the DocumentManager the bridge can see
// has an activeDocument but no list of open songs and no setter. So:
//  - open and switch hand the .song to the OS (`open` on macOS, `start` on
//    Windows), which opens it in Studio One, or brings it forward when it is
//    already open in another tab; the bridge follows the active song.
//  - new copies a template's song (a .songtemplate names a .data file, which is
//    a zipped song) into the Songs folder under the new title, then opens it.
//  - close is the bridge's deferred closeSong (src/reload.js), after a save.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readArchive, writeArchive } from './instruments.js';
import { songRoots, studioOneApps } from './paths.js';
import { resolveSong } from './library.js';
import { reopenSong, closeSong, waitForSong } from './reload.js';
import { bridgeStatus } from './bridge.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const samePath = (a, b) => !!a && !!b && resolve(a).normalize() === resolve(b).normalize();
const urlPath = (u) => {
  try {
    return u ? fileURLToPath(u) : null;
  } catch {
    return null;
  }
};

// The song open in Studio One, or null when the bridge does not answer (Studio
// One closed, or on its Start page).
async function activeSong(call) {
  try {
    const s = await call('song', {}, { timeoutMs: 3000 });
    return s && s.title != null ? { title: s.title, file: urlPath(s.fileUrl), fileUrl: s.fileUrl || null } : null;
  } catch {
    return null;
  }
}

// ---- templates --------------------------------------------------------------------

export function templateRoots() {
  if (process.env.STUDIO_ONE_TEMPLATES) return process.env.STUDIO_ONE_TEMPLATES.split(':').filter(Boolean);
  const home = homedir();
  const user = [join(home, 'Documents/Studio One/templates'), join(home, 'Documents/Studio Pro/templates')];
  return [...user, ...studioOneApps().map((a) => join(a, 'templates'))].filter(existsSync);
}

function walk(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  let list;
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of list) {
    const p = join(dir, d.name);
    if (d.isDirectory()) walk(p, out, depth + 1);
    else out.push(p);
  }
  return out;
}

// The song a .songtemplate stands for: a .data file it names, or failing that
// the .data with its own name beside it.
export function templateData(file) {
  const dir = dirname(file);
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // unreadable: fall back to the name
  }
  for (const m of text.matchAll(/="([^"]+\.data)"/gi)) {
    let ref = m[1];
    if (/^file:/i.test(ref)) ref = urlPath(ref) || ref;
    else ref = ref.replace(/^[a-z]+:\/\/\//i, '');
    const p = isAbsolute(ref) ? ref : join(dir, ref);
    if (existsSync(p)) return p;
    if (existsSync(join(dir, basename(ref)))) return join(dir, basename(ref));
  }
  const beside = join(dir, basename(file, extname(file)) + '.data');
  return existsSync(beside) ? beside : null;
}

const attr = (text, re) => {
  const m = text.match(re);
  return m ? m[1] : null;
};

// [{ name, file, data, factory }] for every song template, the user's first.
export function listTemplates({ query } = {}) {
  const userRoots = new Set(templateRoots().filter((r) => !studioOneApps().some((a) => r.startsWith(a))));
  const out = [];
  for (const root of templateRoots()) {
    for (const file of walk(root)) {
      if (!/\.songtemplate$/i.test(file)) continue;
      let text = '';
      try {
        text = readFileSync(file, 'utf8');
      } catch {
        // name it from the file
      }
      const name = attr(text, /(?:title|name)="([^"]+)"/i) || basename(file, extname(file));
      if (query && !name.toLowerCase().includes(query.toLowerCase())) continue;
      out.push({ name, file, data: templateData(file), factory: !userRoots.has(root) });
    }
  }
  return out;
}

// The song file a template argument names: a template by name (exact, else the
// first containing it), or a path to a .songtemplate, .data or .song.
export function resolveTemplate(template) {
  if (/\.(song|data)$/i.test(template)) {
    if (existsSync(template)) return { name: basename(template, extname(template)), data: template };
    if (/\.song$/i.test(template)) return { name: basename(template, '.song'), data: resolveSong(template).path };
    throw new Error(`No template file at ${template}`);
  }
  if (/\.songtemplate$/i.test(template) && existsSync(template)) {
    const data = templateData(template);
    if (!data) throw new Error(`${template} names no .data file that exists`);
    return { name: basename(template, extname(template)), data };
  }
  const all = listTemplates();
  const hit = all.find((t) => t.name.toLowerCase() === template.toLowerCase()) || all.find((t) => t.name.toLowerCase().includes(template.toLowerCase()));
  if (!hit) {
    const names = all.map((t) => t.name);
    throw new Error(`No song template matching "${template}".${names.length ? ` Templates: ${names.join(', ')}` : ' No templates found (set $STUDIO_ONE_TEMPLATES, or pass a .song path).'}`);
  }
  if (!hit.data) throw new Error(`Template "${hit.name}" (${hit.file}) names no .data file that exists`);
  return { name: hit.name, data: hit.data };
}

// ---- new song ---------------------------------------------------------------------

const BAD_TITLE = /[/\\:*?"<>|\u0000-\u001f]/;
const xmlAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Set Document:Title in metainfo.xml, adding it when the template has none.
export function retitle(metaXml, title) {
  const v = xmlAttr(title);
  if (/<Attribute\s+id="Document:Title"/.test(metaXml)) return metaXml.replace(/(<Attribute\s+id="Document:Title"\s+value=")[^"]*(")/, `$1${v}$2`);
  if (/<\/MetaInformation>/.test(metaXml)) return metaXml.replace(/<\/MetaInformation>/, `  <Attribute id="Document:Title" value="${v}"/>\n</MetaInformation>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<MetaInformation>\n  <Attribute id="Document:Title" value="${v}"/>\n</MetaInformation>\n`;
}

// Write <Songs>/<title>/<title>.song from a template's song. Refuses a title
// whose folder already exists, so no song is ever overwritten.
export function createSongFile(title, template, { folder } = {}) {
  title = String(title || '').trim();
  if (!title) throw new Error('title: the new song needs a title');
  if (BAD_TITLE.test(title) || title === '.' || title === '..') throw new Error(`title: "${title}" cannot be a file name (no / \\ : * ? " < > |)`);
  const root = folder || songRoots()[0];
  if (!root) throw new Error('No Songs folder found (set $STUDIO_ONE_SONGS)');
  const dir = join(root, title);
  if (existsSync(dir)) throw new Error(`A song folder "${title}" already exists at ${dir}; pick another title, or open it with live_open_song`);
  const src = resolveTemplate(template);
  let entries;
  try {
    entries = readArchive(readFileSync(src.data));
  } catch (e) {
    throw new Error(`Template "${src.name}" (${src.data}) is not a zipped song: ${e.message}`);
  }
  if (!entries.some((e) => e.name === 'Song/song.xml')) throw new Error(`Template "${src.name}" (${src.data}) has no Song/song.xml, so it is not a song`);
  const meta = entries.find((e) => e.name === 'metainfo.xml');
  const metaXml = retitle(meta ? Buffer.from(meta.data).toString('utf8') : '', title);
  if (meta) meta.data = new Uint8Array(Buffer.from(metaXml, 'utf8'));
  else entries.unshift({ name: 'metainfo.xml', data: new Uint8Array(Buffer.from(metaXml, 'utf8')), method: 8 });
  const file = join(dir, `${title}.song`);
  mkdirSync(join(dir, 'Media'), { recursive: true });
  try {
    writeFileSync(file, writeArchive(entries), { flag: 'wx' });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { file, template: src.name, templateFile: src.data };
}

// ---- open / switch / new / close ----------------------------------------------------

// Open a song file in Studio One, or bring it forward when it is already open,
// and wait until the bridge answers with it.
export async function openSong(call, path, { reopen = reopenSong, wait = sleep, openTimeoutMs = 90000 } = {}) {
  if (!existsSync(path)) throw new Error(`No song file at ${path}`);
  const before = await activeSong(call);
  if (before && samePath(before.file, path)) return { song: path, title: before.title, active: true, alreadyActive: true };
  await reopen(path);
  const opened = await waitForSong(call, null, { wait, openTimeoutMs, match: (s) => samePath(urlPath(s.fileUrl), path) });
  const now = opened ? await activeSong(call) : null;
  return {
    song: path,
    ...(now ? { title: now.title } : {}),
    active: !!opened,
    ...(before ? { previous: before.title } : {}),
    ...(opened ? {} : { note: `Studio One has not shown ${path} yet (a dialog may be open, or it is still loading). live_song will say when it has.` }),
  };
}

export async function newSong(call, { title, template, open = true, folder }, opts = {}) {
  const made = createSongFile(title, template, { folder });
  if (!open) return { created: made.file, template: made.template, opened: false };
  const r = await openSong(call, made.file, opts);
  return { created: made.file, template: made.template, opened: r.active, ...(r.previous ? { previous: r.previous } : {}), ...(r.note ? { note: r.note } : {}) };
}

// Close the active song safely: stop, save when asked, then the bridge's
// deferred File/Close. A song with unsaved changes is never closed with
// save: false, since Studio One would stop on its "Save changes?" dialog.
export async function closeActiveSong(call, { save = true, wait = sleep, status = bridgeStatus, closeTimeoutMs = 20000 } = {}) {
  const song = await call('song');
  const t = song.transport || {};
  if (t.recording) throw new Error('Studio One is recording; stop first');
  const canSave = await call('command', { category: 'File', name: 'Save', checkOnly: true });
  const dirty = !!(canSave && canSave.enabled);
  if (dirty && !song.fileUrl) throw new Error(`"${song.title}" has never been saved, so closing it would stop on Studio One's Save dialog. Save it once (File/Save As) or close it by hand.`);
  if (dirty && !save) throw new Error(`"${song.title}" has unsaved changes and save is false; Studio One would stop on its "Save changes?" dialog. Pass save: true, or close it by hand to discard them.`);
  if (t.playing) await call('command', { category: 'Transport', name: 'Stop' });
  if (dirty) await call('save', { newVersion: false });
  const closed = await closeSong(call, song, { wait, status, closeTimeoutMs });
  if (!closed) throw new Error(`Studio One did not close "${song.title}" (a dialog may be open)${dirty ? '; it was saved first' : ''}`);
  const now = await activeSong(call);
  return { closed: song.title, file: urlPath(song.fileUrl), saved: dirty, ...(now ? { active: now.title } : {}) };
}
