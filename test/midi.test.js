// src/midi.js port selection, and src/midifile.js (.mid import and export, so-ooa.3).
// The port cases run in a child process each because the module keeps its opened
// port for the life of the process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { parseMidi, writeMidi, importGroups, importMidi, exportMidi, NOTE_CHUNK } from '../src/midifile.js';
import { readSong } from '../src/song.js';
import { fixture } from './helpers/fixtures.js';

const midiUrl = new URL('../src/midi.js', import.meta.url).href;
const probe = (port) =>
  execFileSync(process.execPath, ['--input-type=module', '-e', `import { nudge, midiPort } from ${JSON.stringify(midiUrl)}; try { nudge(); console.log('ok ' + midiPort()); } catch (e) { console.log('err ' + e.message); }`], {
    env: { ...process.env, STUDIO_ONE_MCP_MIDI_PORT: port },
    encoding: 'utf8',
  }).trim();

test('a port that does not exist gives setup instructions', () => {
  const out = probe('no-such-port-xyz');
  assert.match(out, /^err No MIDI output matching "no-such-port-xyz"/);
  assert.match(out, /IAC Driver/);
});

// ---- MIDI files ----------------------------------------------------------------------

test('parses the .mid Studio One 5.5.2 was fed for ccprobe (type 0, running status, note-off)', () => {
  const m = parseMidi(readFileSync(new URL('./fixtures/ccprobe.mid', import.meta.url)));
  assert.equal(m.format, 0);
  assert.equal(m.ppq, 480);
  assert.equal(m.tracks.length, 1);
  assert.deepEqual(m.tracks[0].notes, [{ pitch: 60, velocity: 100, channel: 0, beat: 0, length: 4 }]);
  assert.equal(m.lengthBeats, 4);
});

test('writeMidi and parseMidi round-trip notes, names, tempos and time signatures', () => {
  const buf = writeMidi({
    name: 'Song',
    ppq: 960,
    tempos: [{ beat: 0, bpm: 120 }, { beat: 8, bpm: 90 }],
    timeSignatures: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 8, numerator: 6, denominator: 8 }],
    tracks: [
      { name: 'Bass', notes: [{ pitch: 36, beat: 0, length: 1, velocity: 90 }, { pitch: 36, beat: 1, length: 0.5, velocity: 0 }] },
      { name: 'Keys', notes: [{ pitch: 60, beat: 0.5, length: 2 }, { pitch: 64, beat: 0.5, length: 2, velocity: 127 }] },
    ],
  });
  const m = parseMidi(buf);
  assert.equal(m.format, 1);
  assert.equal(m.ppq, 960);
  assert.deepEqual(m.tracks.map((t) => t.name), ['Song', 'Bass', 'Keys']);
  // Back-to-back notes of one pitch stay two notes (offs are written before ons); velocity 0 becomes 1.
  assert.deepEqual(m.tracks[1].notes.map((n) => [n.pitch, n.beat, n.length, n.velocity]), [[36, 0, 1, 90], [36, 1, 0.5, 1]]);
  assert.deepEqual(m.tracks[2].notes.map((n) => [n.pitch, n.beat, n.length, n.velocity]), [[60, 0.5, 2, 100], [64, 0.5, 2, 127]]);
  assert.deepEqual(m.tempos, [{ beat: 0, bpm: 120 }, { beat: 8, bpm: 90 }]);
  assert.deepEqual(m.timeSignatures, [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 8, numerator: 6, denominator: 8 }]);
});

test('parseMidi: note-on with velocity 0 ends a note, overlapping ons pair first in first out, sysex is skipped', () => {
  const trk = [
    0x00, 0xf0, 0x03, 0x7e, 0x09, 0xf7, // sysex
    0x00, 0x91, 0x40, 0x50, // on, channel 2
    0x60, 0x40, 0x60, // running status: a second on of the same pitch
    0x60, 0x40, 0x00, // on with velocity 0 = off (the first)
    0x60, 0x81, 0x40, 0x00, // off (the second)
    0x00, 0xff, 0x2f, 0x00,
  ];
  const head = Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96]);
  const chunk = Buffer.concat([Buffer.from('MTrk', 'latin1'), Buffer.from([0, 0, 0, trk.length]), Buffer.from(trk)]);
  const m = parseMidi(Buffer.concat([head, chunk]));
  assert.deepEqual(m.tracks[0].notes, [
    { pitch: 64, velocity: 80, channel: 1, beat: 0, length: 2 },
    { pitch: 64, velocity: 96, channel: 1, beat: 1, length: 2 },
  ]);
  assert.throws(() => parseMidi(Buffer.from('RIFF00000000000000')), /not a Standard MIDI File/);
});

test('importGroups: one group per track; type 0 splits by channel; into merges; duplicate names are numbered', () => {
  const t = (index, name, notes) => ({ index, name, channels: [...new Set(notes.map((n) => n.channel))], notes });
  const n = (channel, beat) => ({ pitch: 60, velocity: 100, channel, beat, length: 1 });
  const type1 = { format: 1, tracks: [t(0, 'Song', []), t(1, 'Piano', [n(0, 0)]), t(2, 'Piano', [n(1, 2)]), t(3, null, [n(2, 1)])] };
  assert.deepEqual(importGroups(type1, { fileName: 'tune' }).map((g) => g.track), ['Piano 1', 'Piano 2', 'tune 4']);
  const merged = importGroups(type1, { into: 'Keys' });
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].notes.map((x) => x.beat), [0, 1, 2]);
  const type0 = { format: 0, tracks: [t(0, 'Groove', [n(0, 0), n(9, 0)])] };
  assert.deepEqual(importGroups(type0).map((g) => [g.track, g.notes.length]), [['Groove ch1', 1], ['Groove ch10', 1]]);
  assert.throws(() => importGroups({ format: 1, tracks: [t(0, 'x', [])] }), /no notes/);
});

// A Studio One for the import: the tracks it has, and every Track Edit op it was sent.
function fakeStudio(tracks) {
  const log = [];
  const parts = new Map(); // the bridge numbers parts per track
  const call = async (op, args = {}) => {
    if (op === 'song') return { transport: { playing: false } };
    if (op === 'tracks') return tracks;
    if (op === 'trackTask') {
      const o = args.ops[0];
      log.push(o);
      if (o.op === 'addInstrumentTrack') {
        tracks.push({ name: o.name, mediaType: 'Music' });
        return { results: [{ track: o.name, instrument: o.instrument }] };
      }
      if (o.op === 'createPart') parts.set(o.track, (parts.get(o.track) || 0) + 1);
      if (o.op === 'createPart') return { results: [{ part: { number: parts.get(o.track), start: o.start, end: o.end }, added: o.notes.length, errors: [] }] };
      if (o.op === 'addNotes') return { results: [{ part: { number: o.part }, added: o.notes.length, errors: [] }] };
    }
    throw new Error(`unexpected op ${op}`);
  };
  return { call, log };
}

test('importMidi puts each MIDI track on its track as one part at the position, adding missing tracks', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 's1midi-')), 'tune.mid');
  const many = Array.from({ length: NOTE_CHUNK + 5 }, (_, i) => ({ pitch: 60 + (i % 12), beat: i / 4, length: 0.25 }));
  writeFileSync(file, writeMidi({ tempos: [{ beat: 0, bpm: 100 }], tracks: [{ name: 'Keys', notes: [{ pitch: 60, beat: 1, length: 2 }] }, { name: 'Lead', notes: many }] }));
  const timeline = readSong(fixture())._t; // 120 bpm until beat 32, 4/4

  // No instrument for the missing "Lead": refused before anything is sent.
  const bare = fakeStudio([{ name: 'Keys', mediaType: 'Music' }]);
  await assert.rejects(importMidi(bare.call, { file, timeline }), /no instrument track named "Lead".*pass instrument/);
  assert.deepEqual(bare.log, []);

  const s = fakeStudio([{ name: 'Keys', mediaType: 'Music' }, { name: 'Vox', mediaType: 'Audio' }]);
  const r = await importMidi(s.call, { file, position: '2', instrument: 'Mai Tai', timeline });
  assert.deepEqual(s.log.map((o) => [o.op, o.track ?? o.name]), [['createPart', 'Keys'], ['addInstrumentTrack', 'Lead'], ['createPart', 'Lead'], ['addNotes', 'Lead']]);
  // Bar 2 is beat 4 = 2 s at 120 bpm. Keys ends inside the file's first bar (4 beats);
  // Lead's 205 sixteenths end in its 13th bar (52 beats), so song beat 56: the song's
  // tempo map (120 bpm to beat 32, then 60) makes that 16 + 24 = 40 s.
  assert.deepEqual([s.log[0].start, s.log[0].end], [2, 4]);
  assert.deepEqual(s.log[0].notes, [{ pitch: 60, velocity: 100, beat: 1, length: 2 }]);
  assert.equal(s.log[2].end, 40);
  assert.equal(s.log[2].notes.length, NOTE_CHUNK);
  assert.deepEqual([s.log[3].part, s.log[3].notes.length], [1, 5]);
  assert.deepEqual(r.imported.map((x) => [x.track, x.notes, x.added, x.createdWith]), [['Keys', 1, 1, undefined], ['Lead', NOTE_CHUNK + 5, NOTE_CHUNK + 5, 'Mai Tai']]);
  assert.deepEqual(r.fileTempos, [{ beat: 0, bpm: 100 }]);
  assert.equal(r.position.bar, 2);

  // Into an audio track is refused.
  const audio = fakeStudio([{ name: 'Vox', mediaType: 'Audio' }]);
  await assert.rejects(importMidi(audio.call, { file, into: 'Vox', timeline }), /not an instrument track/);
});

test("exportMidi writes the saved song's instrument notes with its tempo map, whole or from a range", () => {
  const song = fixture({ extras: true });
  const out = join(mkdtempSync(join(tmpdir(), 's1midi-')), 'whole.mid');
  const r = exportMidi(song, { out });
  assert.deepEqual(r.tracks, [{ name: 'Keys', notes: 2 }]);
  const m = parseMidi(readFileSync(out));
  assert.equal(m.format, 1);
  assert.deepEqual(m.tracks.map((t) => t.name), ['Fixture Song', 'Keys']);
  // The third saved note lies past the part's end, so it is not heard and not exported.
  assert.deepEqual(m.tracks[1].notes.map((n) => [n.pitch, n.beat, n.length, n.velocity]), [[60, 4.5, 0.5, 102], [64, 6, 1, 127]]);
  assert.deepEqual(m.tempos, [{ beat: 0, bpm: 120 }, { beat: 32, bpm: 60 }]);
  assert.deepEqual(m.timeSignatures.map((s) => [s.beat, s.numerator, s.denominator]), [[0, 4, 4], [32, 3, 4]]);
  assert.throws(() => exportMidi(song, { out }), /already exists/);

  // From bar 2 (beat 4) to bar 2 beat 2 (beat 5): only the first note, shifted to the file start.
  const part = join(dirname(out), 'part.mid');
  exportMidi(song, { out: part, from: '2', to: '2.2' });
  const p = parseMidi(readFileSync(part));
  assert.deepEqual(p.tracks[1].notes.map((n) => [n.pitch, n.beat]), [[60, 0.5]]);
  assert.deepEqual(p.tempos, [{ beat: 0, bpm: 120 }]);
  assert.throws(() => exportMidi(song, { out: join(dirname(out), 'x.mid'), tracks: ['Nope'] }), /no instrument track named "Nope"/);
  assert.throws(() => exportMidi(fixture(), { out: join(dirname(out), 'y.mid') }), /no notes to export/);
});
