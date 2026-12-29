// Pitch names / drum maps (so-97c.6): the track's <Music.PitchNameList
// x:id="pitchNameFallbacks"> in Song/song.xml, in the shape the factory "House
// Techno" templates of Studio One 5.5.2 have it; .pitchlist sets; names to
// pitches; and the bridge's live read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Archive } from '../src/instruments.js';
import { readSong } from '../src/song.js';
import {
  parseNoteName, noteName, parsePitchList, writePitchList, listPitchSets, findPitchSet, resolvePitch,
  readPitchNames, pitchNameEdit, pitchNameEdits, resolveNoteEdit, resolvePatternEdit, GM_DRUMS,
} from '../src/pitchnames.js';
import { setup } from './helpers/docbridge.js';

const PROBE = new URL('./fixtures/ccprobe.song', import.meta.url).pathname;
const TRACK = 'ccprobe CH1';
const probe = () => readFileSync(PROBE);
const songXml = (buf) => new Archive(buf).text('Song/song.xml');
const withXml = (buf, fn) => {
  const zip = new Archive(buf);
  zip.set('Song/song.xml', fn(zip.text('Song/song.xml')));
  return zip.toBuffer();
};
const plain = (v) => JSON.parse(JSON.stringify(v));

// ccprobe's track given the head a template track has: x:id="attributes" with a
// two-name list (triggerMode as the template has it), and a pattern part whose
// own x:id="attributes" must not be taken for the track's.
const TEMPLATE_HEAD =
  '<Attributes x:id="attributes" drumMode="0" pitchScaleCenter="60" pitchScaleZoom="8" height="34">\n' +
  '\t<Music.PitchNameList x:id="pitchNameFallbacks" triggerMode="1">\n' +
  '\t\t<Music.PitchName pitch="60" name="Kicks 1" color="FF018CF4"/>\n' +
  '\t\t<Music.PitchName pitch="67" name="Closed Hihats 2" color="FFF39646"/>\n' +
  '\t</Music.PitchNameList>\n' +
  '</Attributes>\n';
const templated = () =>
  withXml(probe(), (x) =>
    x
      .replace(/(<Attributes x:id="AutomationRegionList"[^>]*>\s*<\/Attributes>\s*)/, `$1${TEMPLATE_HEAD}`)
      .replace('<List x:id="Events">', '<List x:id="Events"><MusicPatternPart velocity="0" clipID="{X}" length="4" name="P"><Attributes x:id="attributes" trackID="{T}"/></MusicPatternPart>'),
  );

test('note names: Studio One octaves (60 = C3)', () => {
  assert.equal(noteName(60), 'C3');
  assert.equal(noteName(36), 'C1');
  assert.equal(noteName(42), 'F#1');
  assert.equal(parseNoteName('C3'), 60);
  assert.equal(parseNoteName('f#1'), 42);
  assert.equal(parseNoteName('Bb-1'), 22);
  assert.equal(parseNoteName('C-2'), 0);
  assert.equal(parseNoteName('Kick'), null);
  assert.equal(parseNoteName('G9'), null, '139 is past 127');
});

test('.pitchlist: parse and write, as the factory GM Drums file is', () => {
  const text = '<?xml version="1.0" encoding="UTF-8"?>\n<Music.PitchNameList>\n\t<Music.PitchName pitch="36" name="Bass Drum"/>\n\t<Music.PitchName pitch="35" name="Acoustic Bass Drum"/>\n\t<Music.PitchName pitch="38" name="R&amp;B Snare" color="FFE04040"/>\n</Music.PitchNameList>\n';
  const names = parsePitchList(text);
  assert.deepEqual(names, [{ pitch: 35, name: 'Acoustic Bass Drum' }, { pitch: 36, name: 'Bass Drum' }, { pitch: 38, name: 'R&B Snare', color: 'FFE04040' }]);
  assert.deepEqual(parsePitchList(writePitchList(names)), names);
  assert.throws(() => parsePitchList('<PatternBank/>'), /not a pitch-name list/);
  assert.equal(GM_DRUMS.length, 47);
  assert.deepEqual([GM_DRUMS[0], GM_DRUMS[1], GM_DRUMS.at(-1)], [{ pitch: 35, name: 'Acoustic Bass Drum' }, { pitch: 36, name: 'Bass Drum' }, { pitch: 81, name: 'Open Triangle' }]);
});

test('pitch-name sets: files found, built-in GM Drums unless a file has that name', () => {
  const d = mkdtempSync(join(tmpdir(), 's1pitch-'));
  writeFileSync(join(d, 'Toms.pitchlist'), writePitchList([{ pitch: 45, name: 'Low Tom' }]));
  writeFileSync(join(d, 'Broken.pitchlist'), 'not xml');
  writeFileSync(join(d, 'notes.txt'), 'x');
  assert.deepEqual(listPitchSets({ dirs: [d] }).map((s) => [s.name, s.names.length, !!s.file]), [['Toms', 1, true], ['GM Drums', 47, false]]);
  writeFileSync(join(d, 'GM Drums.pitchlist'), writePitchList([{ pitch: 36, name: 'Bass Drum' }]));
  assert.deepEqual(listPitchSets({ dirs: [d] }).map((s) => [s.name, s.names.length]), [['GM Drums', 1], ['Toms', 1]]);
  assert.equal(findPitchSet('toms', { dirs: [d] }).names[0].name, 'Low Tom');
  assert.equal(findPitchSet('gm', { dirs: [d] }).name, 'GM Drums');
  assert.equal(findPitchSet(join(d, 'Toms.pitchlist')).name, 'Toms');
  assert.throws(() => findPitchSet('Nope', { dirs: [d] }), /no pitch-name set "Nope"; there are "GM Drums", "Toms"/);
  assert.throws(() => findPitchSet(join(d, 'Gone.pitchlist')), /no pitch-name file/);
});

test('resolvePitch: numbers, note names, names, drummer aliases', () => {
  assert.equal(resolvePitch(36), 36);
  assert.equal(resolvePitch('38'), 38);
  assert.equal(resolvePitch('D1'), 38);
  assert.equal(resolvePitch('Bass Drum', GM_DRUMS), 36);
  assert.equal(resolvePitch('closed hihat', GM_DRUMS), 42);
  assert.equal(resolvePitch('Closed Hi-Hat', GM_DRUMS), 42, 'punctuation and spaces do not matter');
  assert.equal(resolvePitch('Kick', GM_DRUMS), 36, 'kick is the GM bass drum');
  assert.equal(resolvePitch('Snare', GM_DRUMS), 38);
  assert.equal(resolvePitch('hat', GM_DRUMS), 42);
  assert.equal(resolvePitch('open hat', GM_DRUMS), 46);
  assert.equal(resolvePitch('crash', GM_DRUMS), 49);
  assert.equal(resolvePitch('cowbell', GM_DRUMS), 56);
  assert.equal(resolvePitch('Kick', [{ pitch: 60, name: 'Kicks 1' }, { pitch: 67, name: 'Closed Hihats 2' }]), 60, 'a unique part of a name');
  assert.throws(() => resolvePitch('Conga', GM_DRUMS), /"Conga" matches more than one pitch name: 62 "Mute High Conga", 63 "Open High Conga", 64 "Low Conga"/);
  assert.throws(() => resolvePitch('Gong', GM_DRUMS), /no pitch name matches "Gong"/);
  assert.throws(() => resolvePitch('Kick', []), /the track has no pitch names/);
  assert.throws(() => resolvePitch(128), /0-127/);
});

test('reading: a track with no attributes element has no names; a template-shaped one has its list', () => {
  assert.deepEqual(readPitchNames(probe()), [{ track: TRACK, drumMode: false, names: [] }]);
  assert.deepEqual(readPitchNames(templated(), { track: TRACK })[0].names, [
    { pitch: 60, name: 'Kicks 1', color: 'FF018CF4', note: 'C3' },
    { pitch: 67, name: 'Closed Hihats 2', color: 'FFF39646', note: 'G3' },
  ]);
  assert.throws(() => readPitchNames(probe(), { track: 'Nope' }), /no instrument track named Nope; there are "ccprobe CH1"/);
});

test('applying a set to a track that has no attributes element adds one before its events', () => {
  // The built-in GM Drums, also on a machine that has Studio One's own file.
  const env = process.env.STUDIO_ONE_PITCH_NAMES;
  process.env.STUDIO_ONE_PITCH_NAMES = '/no/such/folder';
  let r;
  try {
    r = pitchNameEdit(probe(), { track: TRACK, set: 'GM Drums', drum_mode: true });
  } finally {
    if (env === undefined) delete process.env.STUDIO_ONE_PITCH_NAMES;
    else process.env.STUDIO_ONE_PITCH_NAMES = env;
  }
  assert.equal(r.before, 0);
  assert.equal(r.names.length, 47);
  assert.equal(r.drumMode, true);
  assert.deepEqual(r.from, { set: 'GM Drums', file: null });
  const x = songXml(r.buffer);
  assert.match(x, /<Attributes x:id="AutomationRegionList" visible="0">\s*<\/Attributes>\s*<Attributes x:id="attributes" drumMode="1"><Music\.PitchNameList x:id="pitchNameFallbacks"><Music\.PitchName pitch="35" name="Acoustic Bass Drum"\/>/);
  assert.ok(x.indexOf('x:id="pitchNameFallbacks"') < x.indexOf('<List x:id="Events">'));
  assert.equal(readSong('x.song', { buffer: r.buffer }).tracks.length, readSong('x.song', { buffer: probe() }).tracks.length, 'the song still reads');
  // Every other entry of the song is untouched.
  const a = new Archive(probe());
  const b = new Archive(r.buffer);
  for (const n of a.names()) if (n !== 'Song/song.xml') assert.deepEqual(b.raw(n), a.raw(n), n);
});

test('editing a template-shaped list: merge names, keep triggerMode and the other attributes, leave event attributes alone', () => {
  const r = pitchNameEdit(templated(), { track: TRACK, names: [{ pitch: 'C3', name: 'Big Kick' }, { pitch: 'Closed Hihats', name: '' }, { pitch: 38, name: 'Snare', color: '#e04040' }], drum_mode: true });
  assert.equal(r.before, 2);
  assert.deepEqual(r.names.map((n) => [n.pitch, n.name, n.color]), [[38, 'Snare', 'FFE04040'], [60, 'Big Kick', 'FF018CF4']]);
  const x = songXml(r.buffer);
  assert.match(x, /<Attributes x:id="attributes" drumMode="1" pitchScaleCenter="60" pitchScaleZoom="8" height="34">/);
  assert.match(x, /<Music\.PitchNameList x:id="pitchNameFallbacks" triggerMode="1"><Music\.PitchName pitch="38"/);
  assert.match(x, /<MusicPatternPart velocity="0" clipID="\{X\}" length="4" name="P"><Attributes x:id="attributes" trackID="\{T\}"\/><\/MusicPatternPart>/);
  assert.equal((x.match(/pitchNameFallbacks/g) || []).length, 1);
});

test('clear empties the list (self-closing, as Studio One writes an empty one); a self-closing attributes element is opened', () => {
  const r = pitchNameEdit(templated(), { track: TRACK, clear: true });
  assert.deepEqual(r.names, []);
  assert.match(songXml(r.buffer), /<Music\.PitchNameList x:id="pitchNameFallbacks" triggerMode="1"\/>\s*<\/Attributes>/);
  const selfClosed = withXml(probe(), (x) => x.replace(/(<Attributes x:id="AutomationRegionList"[^>]*>\s*<\/Attributes>)/, '$1<Attributes x:id="attributes" drumMode="0"/>'));
  const s = pitchNameEdit(selfClosed, { track: TRACK, names: [{ pitch: 36, name: 'Kick' }] });
  assert.match(songXml(s.buffer), /<Attributes x:id="attributes" drumMode="0"><Music\.PitchNameList x:id="pitchNameFallbacks"><Music\.PitchName pitch="36" name="Kick"\/><\/Music\.PitchNameList><\/Attributes>/);
});

test('refusals: nothing to do, set with clear, bad names', () => {
  assert.throws(() => pitchNameEdit(probe(), { track: TRACK }), /give set, names, clear or drum_mode/);
  assert.throws(() => pitchNameEdit(probe(), { track: TRACK, set: 'GM Drums', clear: true }), /not both/);
  assert.throws(() => pitchNameEdit(probe(), { track: TRACK, names: [{ pitch: 200, name: 'x' }] }), /names\[0\]: a MIDI note number is 0-127/);
  assert.throws(() => pitchNameEdit(probe(), { track: TRACK, names: [{ pitch: 36, name: 'x', color: 'red' }] }), /color is hex/);
  assert.throws(() => pitchNameEdit(probe(), { track: TRACK, names: [{ pitch: 36 }] }), /name is text/);
});

test('note and pattern edits with pitches by name are resolved against the track, after a pitch-name edit', () => {
  const { buffer } = pitchNameEdits(probe(), [{ track: TRACK, set: 'GM Drums' }]);
  const n = resolveNoteEdit(buffer, { track: TRACK, add: [{ at: '1.1', pitch: 'Kick', length: 1 }, { at: '1.2', pitch: 40, length: 1 }], update: [{ id: 1, pitch: 'Snare' }, { id: 2, velocity: 3 }] });
  assert.deepEqual(n.add.map((x) => x.pitch), [36, 40]);
  assert.deepEqual(n.update.map((x) => x.pitch), [38, undefined]);
  const untouched = { track: TRACK, add: [{ at: 1, pitch: 60, length: 1 }] };
  assert.equal(resolveNoteEdit(probe(), untouched), untouched);
  const p = resolvePatternEdit(buffer, { track: TRACK, variations: [{}, { notes: [{ step: 1, pitch: 'kick' }, { step: 2, pitch: 'Open HiHat' }] }] });
  assert.deepEqual(p.variations[1].notes.map((x) => x.pitch), [36, 46]);
  assert.throws(() => resolveNoteEdit(probe(), { track: TRACK, add: [{ at: 1, pitch: 'Kick', length: 1 }] }), /ccprobe CH1 add\[0\]: "Kick" is not a note name, and the track has no pitch names/);
});

// ---- the bridge's live read ---------------------------------------------------------

test('bridge pitchNames: every named pitch from MusicPartFunctions.createPitchNameList(track)', () => {
  const { ask, doc } = setup();
  const keys = doc.objs.find((t) => t.name === 'Keys');
  const asked = [];
  keys.getRoot = () => ({
    createFunctions: (n) => (n === 'MusicPartFunctions' ? { createPitchNameList: (t) => (asked.push(t.name), { getPitchName: (p) => ({ 36: 'Bass Drum', 38: 'Acoustic Snare' })[p] ?? '' }) } : null),
  });
  assert.deepEqual(plain(ask('pitchNames', { track: 'Keys' }).result), { track: 'Keys', names: [{ pitch: 36, name: 'Bass Drum' }, { pitch: 38, name: 'Acoustic Snare' }] });
  assert.deepEqual(asked, ['Keys']);
  assert.match(ask('pitchNames', { track: 'Nope' }).error, /no track named Nope/);
  assert.match(ask('pitchNames', { track: 'Vox' }).error, /cannot read pitch names from a script/);
});
