// Opening, creating, switching and closing songs (so-ciz.2), against a fake
// bridge: no Studio One needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { writeSong } from './helpers/fixtures.js';
import { readSong } from '../src/song.js';
import { openSong, closeActiveSong, createSongFile, retitle, templateData, resolveTemplate, newSong } from '../src/songfiles.js';

const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const now = async () => {};

// A fake bridge holding a stack of open songs; the last is active.
function fakeStudio(open = [], { dirty = false, playing = false, recording = false } = {}) {
  const log = [];
  const state = { open: [...open], dirty, closedFlag: false };
  const call = async (op, args = {}) => {
    log.push(args.category ? `${op} ${args.category}/${args.name}${args.checkOnly ? '?' : ''}` : op);
    const active = state.open[state.open.length - 1];
    if (op === 'song') {
      if (!active) throw new Error('no song open');
      return { title: active.title, fileUrl: active.file ? pathToFileURL(active.file).href : null, transport: { playing, recording } };
    }
    if (op === 'command' && args.checkOnly) return { enabled: state.dirty };
    if (op === 'command') return { executed: true };
    if (op === 'save') { state.dirty = false; return { saved: true }; }
    if (op === 'closeSong') { state.open.pop(); return { executed: true, deferred: true }; }
    throw new Error(`unexpected op ${op}`);
  };
  // What the OS `open` does: bring an open song forward, or open it.
  const reopen = async (file) => {
    log.push(`open ${file}`);
    const i = state.open.findIndex((s) => s.file === file);
    const song = i >= 0 ? state.open.splice(i, 1)[0] : { title: readSong(file).title, file };
    state.open.push(song);
  };
  return { call, reopen, log, state, status: () => ({ closed: false }) };
}

test('openSong opens a song that is not open and names the one before', async () => {
  const a = writeSong(join(tmp('s1o-'), 'A', 'A.song'), { title: 'A' });
  const b = writeSong(join(tmp('s1o-'), 'B', 'B.song'), { title: 'B' });
  const s = fakeStudio([{ title: 'A', file: a }]);
  const r = await openSong(s.call, b, { reopen: s.reopen, wait: now, openTimeoutMs: 1000 });
  assert.deepEqual(r, { song: b, title: 'B', active: true, previous: 'A' });
  assert.deepEqual(s.state.open.map((x) => x.title), ['A', 'B']);
});

test('switching: opening a song already open brings it forward; the active one is left alone', async () => {
  const a = writeSong(join(tmp('s1o-'), 'A', 'A.song'), { title: 'A' });
  const b = writeSong(join(tmp('s1o-'), 'B', 'B.song'), { title: 'B' });
  const s = fakeStudio([{ title: 'A', file: a }, { title: 'B', file: b }]);
  const r = await openSong(s.call, a, { reopen: s.reopen, wait: now, openTimeoutMs: 1000 });
  assert.equal(r.active, true);
  assert.equal(r.previous, 'B');
  assert.deepEqual(s.state.open.map((x) => x.title), ['B', 'A']);
  const again = await openSong(s.call, a, { reopen: s.reopen, wait: now, openTimeoutMs: 1000 });
  assert.equal(again.alreadyActive, true);
  assert.equal(s.log.filter((l) => l.startsWith('open ')).length, 1, 'no second OS open');
});

test('openSong with Studio One not running still opens, and a missing file is refused', async () => {
  const a = writeSong(join(tmp('s1o-'), 'A', 'A.song'), { title: 'A' });
  const s = fakeStudio([]);
  const r = await openSong(s.call, a, { reopen: s.reopen, wait: now, openTimeoutMs: 1000 });
  assert.equal(r.active, true);
  assert.equal(r.previous, undefined);
  await assert.rejects(openSong(s.call, join(tmp('s1o-'), 'nope.song'), { reopen: s.reopen }), /No song file/);
});

test('openSong that never shows up says so instead of failing', async () => {
  const a = writeSong(join(tmp('s1o-'), 'A', 'A.song'), { title: 'A' });
  const s = fakeStudio([]);
  const r = await openSong(s.call, a, { reopen: async () => {}, wait: now, openTimeoutMs: 20 });
  assert.equal(r.active, false);
  assert.match(r.note, /has not shown/);
});

test('closeActiveSong saves a changed song, closes it, and reports the song left active', async () => {
  const a = writeSong(join(tmp('s1c-'), 'A', 'A.song'), { title: 'A' });
  const b = writeSong(join(tmp('s1c-'), 'B', 'B.song'), { title: 'B' });
  const s = fakeStudio([{ title: 'A', file: a }, { title: 'B', file: b }], { dirty: true, playing: true });
  const r = await closeActiveSong(s.call, { wait: now, status: s.status });
  assert.deepEqual(r, { closed: 'B', file: b, saved: true, active: 'A' });
  assert.deepEqual(s.log.filter((l) => /save|Stop|closeSong/i.test(l)), ['command File/Save?', 'command Transport/Stop', 'save', 'closeSong']);
});

test('closeActiveSong refuses: unsaved with save false, never saved, recording; nothing is closed', async () => {
  const a = writeSong(join(tmp('s1c-'), 'A', 'A.song'), { title: 'A' });
  let s = fakeStudio([{ title: 'A', file: a }], { dirty: true });
  await assert.rejects(closeActiveSong(s.call, { save: false, wait: now, status: s.status }), /unsaved changes/);
  assert.equal(s.state.open.length, 1);
  s = fakeStudio([{ title: 'Untitled', file: null }], { dirty: true });
  await assert.rejects(closeActiveSong(s.call, { wait: now, status: s.status }), /never been saved/);
  s = fakeStudio([{ title: 'A', file: a }], { recording: true });
  await assert.rejects(closeActiveSong(s.call, { wait: now, status: s.status }), /recording/);
  assert.ok(!s.log.includes('closeSong'));
});

test('closeActiveSong with nothing to save closes without saving; the last song leaves nothing active', async () => {
  const a = writeSong(join(tmp('s1c-'), 'A', 'A.song'), { title: 'A' });
  const s = fakeStudio([{ title: 'A', file: a }]);
  const r = await closeActiveSong(s.call, { save: false, wait: now, status: s.status });
  assert.deepEqual(r, { closed: 'A', file: a, saved: false });
  assert.ok(!s.log.includes('save'));
});

test('retitle sets, adds or creates Document:Title, escaped', () => {
  assert.match(retitle('<MetaInformation>\n  <Attribute id="Document:Title" value="Old"/>\n</MetaInformation>', 'New & "Q"'), /value="New &amp; &quot;Q&quot;"/);
  assert.match(retitle('<MetaInformation>\n</MetaInformation>', 'X'), /<Attribute id="Document:Title" value="X"\/>\n<\/MetaInformation>/);
  assert.match(retitle('', 'X'), /<MetaInformation>[\s\S]*value="X"/);
});

// A template folder laid out as Studio One keeps one: a .songtemplate beside the
// .data (a zipped song) it names.
function templates() {
  const dir = tmp('s1t-');
  const data = writeSong(join(dir, 'Songs', 'Band Tracking.data'), { title: 'Band Tracking' });
  writeFileSync(join(dir, 'Songs', 'Band Tracking.songtemplate'), '<?xml version="1.0"?>\n<SongTemplate title="Band Tracking" dataFile="Band Tracking.data"/>');
  writeSong(join(dir, 'Songs', 'Empty.data'), { title: 'Empty' });
  writeFileSync(join(dir, 'Songs', 'Empty.songtemplate'), '<SongTemplate/>');
  writeFileSync(join(dir, 'Songs', 'Broken.songtemplate'), '<SongTemplate/>');
  return { dir, data };
}

test('templateData: the .data a template names, else the one beside it, else null', () => {
  const { dir, data } = templates();
  assert.equal(templateData(join(dir, 'Songs', 'Band Tracking.songtemplate')), data);
  assert.equal(templateData(join(dir, 'Songs', 'Empty.songtemplate')), join(dir, 'Songs', 'Empty.data'));
  assert.equal(templateData(join(dir, 'Songs', 'Broken.songtemplate')), null);
});

test('createSongFile copies a template under the new title, and never overwrites', () => {
  const { dir } = templates();
  const prev = process.env.STUDIO_ONE_TEMPLATES;
  process.env.STUDIO_ONE_TEMPLATES = dir;
  try {
    assert.equal(resolveTemplate('band').name, 'Band Tracking');
    assert.throws(() => resolveTemplate('Broken'), /names no \.data/);
    assert.throws(() => resolveTemplate('zzz'), /No song template matching "zzz"\. Templates: /);
    const songs = tmp('s1n-');
    const made = createSongFile('Night Drive', 'Band Tracking', { folder: songs });
    assert.equal(made.file, join(songs, 'Night Drive', 'Night Drive.song'));
    assert.ok(existsSync(join(songs, 'Night Drive', 'Media')));
    const s = readSong(made.file);
    assert.equal(s.title, 'Night Drive');
    assert.equal(s.tracks.find((t) => t.name === 'Vox').name, 'Vox', 'the template song came with it');
    assert.throws(() => createSongFile('Night Drive', 'Band Tracking', { folder: songs }), /already exists/);
    assert.throws(() => createSongFile('a/b', 'Band Tracking', { folder: songs }), /cannot be a file name/);
    assert.throws(() => createSongFile('  ', 'Band Tracking', { folder: songs }), /needs a title/);
  } finally {
    if (prev === undefined) delete process.env.STUDIO_ONE_TEMPLATES;
    else process.env.STUDIO_ONE_TEMPLATES = prev;
  }
});

test('createSongFile from a .song path, and a file that is not a song is refused with no folder left', () => {
  const src = writeSong(join(tmp('s1n-'), 'Old', 'Old.song'), { title: 'Old' });
  const songs = tmp('s1n-');
  assert.equal(readSong(createSongFile('Copy', src, { folder: songs }).file).title, 'Copy');
  const junk = join(tmp('s1n-'), 'junk.data');
  writeFileSync(junk, 'not a zip');
  assert.throws(() => createSongFile('Junk', junk, { folder: songs }), /not a zipped song/);
  assert.ok(!existsSync(join(songs, 'Junk')));
});

test('newSong writes the song and opens it', async () => {
  const src = writeSong(join(tmp('s1n-'), 'T', 'T.song'), { title: 'T' });
  const songs = tmp('s1n-');
  const s = fakeStudio([]);
  const r = await newSong(s.call, { title: 'Fresh', template: src, folder: songs }, { reopen: s.reopen, wait: now, openTimeoutMs: 1000 });
  assert.deepEqual(r, { created: join(songs, 'Fresh', 'Fresh.song'), template: 'T', opened: true });
  assert.equal(s.state.open[0].title, 'Fresh');
  const quiet = await newSong(s.call, { title: 'Quiet', template: src, folder: songs, open: false });
  assert.equal(quiet.opened, false);
  assert.equal(s.state.open.length, 1);
});
