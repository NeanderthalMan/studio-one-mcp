// live_edit_notes op preparation (src/noteops.js) and the bridge's songKey read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pitchClass, scalePitchClasses, keyFromTransport, prepareNoteOps, SCALES } from '../src/noteops.js';
import { setup } from './helpers/docbridge.js';

// The transport's KeySignature parameters as so-97c.1 read them on 5.5.2.
const key = (name, scaleText, { scale = scaleText === 'Major' ? 1 : scaleText === 'Minor' ? 2 : 0, list = 2 } = {}) => ({
  root: { value: 4, text: name }, scale: { value: scale, text: scaleText }, list: { value: list, text: name }, name: { value: 0, text: name },
});

test('pitch classes from note names, sharps and flats in either spelling', () => {
  assert.equal(pitchClass('C'), 0);
  assert.equal(pitchClass('f#'), 6);
  assert.equal(pitchClass('Bb'), 10);
  assert.equal(pitchClass('A♭'), 8);
  assert.equal(pitchClass('C♯'), 1);
  assert.equal(pitchClass('Cb'), 11);
  assert.equal(pitchClass(7), 7);
  for (const bad of ['H', '', null, 12, -1, 1.5]) assert.equal(pitchClass(bad), null);
});

test('scales from a root and type', () => {
  assert.deepEqual(scalePitchClasses('C'), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(scalePitchClasses('A', 'minor'), [0, 2, 4, 5, 7, 9, 11], 'A minor is C major\'s notes');
  assert.deepEqual(scalePitchClasses('D', 'dorian'), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(scalePitchClasses('E', 'minorPentatonic'), [2, 4, 7, 9, 11]);
  assert.ok(Object.values(SCALES).every((s) => s[0] === 0 && s.every((x) => x >= 0 && x < 12)));
  assert.throws(() => scalePitchClasses('X'), /scale root must be/);
  assert.throws(() => scalePitchClasses('C', 'klingon'), /scaleType must be one of/);
});

test('the song key from the transport KeySignature; "-" or no scale is no key', () => {
  assert.deepEqual(keyFromTransport(key('A♭', 'Major')), { root: 8, scaleType: 'major' });
  assert.deepEqual(keyFromTransport(key('F#', 'Minor')), { root: 6, scaleType: 'minor' });
  assert.deepEqual(keyFromTransport(key('Em', '', { scale: 2 })), { root: 4, scaleType: 'minor' }, 'falls back to the scale value');
  assert.equal(keyFromTransport(key('-', 'Major', { list: 26 })), null);
  assert.equal(keyFromTransport(key('C', 'None')), null);
  assert.equal(keyFromTransport(null), null);
});

test('prepareNoteOps: grids to beats, scale keys given, from the song, or left to the editor', async () => {
  let reads = 0;
  const readKey = async () => (reads++, key('D', 'Minor'));
  const { ops, keys } = await prepareNoteOps([
    { op: 'quantize', grid: '1/16' },
    { op: 'fixedLength', length: '1/8' },
    { op: 'humanize', timing: '1/64', velocity: 10, length: 0.1 },
    { op: 'legato', overlap: '-1/32' },
    { op: 'scale', root: 'G', direction: 'up' },
    { op: 'scale', root: 'E', scaleType: 'minor' },
    { op: 'scale' },
    { op: 'scale', smart: true },
    { op: 'scale', pitchClasses: [0, 7] },
  ], readKey);
  assert.equal(ops[0].grid, 0.25);
  assert.equal(ops[1].length, 0.5);
  assert.deepEqual([ops[2].timing, ops[2].velocity, ops[2].length], [0.0625, 10, 0.1]);
  assert.equal(ops[3].overlap, -0.125);
  assert.deepEqual(ops[4], { op: 'scale', direction: 'up', pitchClasses: [0, 2, 4, 6, 7, 9, 11] });
  assert.deepEqual(ops[5].pitchClasses, [0, 2, 4, 6, 7, 9, 11], 'E minor');
  assert.deepEqual(ops[6].pitchClasses, [0, 2, 4, 5, 7, 9, 10], 'the song key, D minor');
  assert.deepEqual(ops[8], { op: 'scale', pitchClasses: [0, 7] }, 'pitch classes pass through');
  assert.equal(reads, 1, 'the song key is read once per call');
  assert.deepEqual(keys.map((k) => [k.source, k.key]), [['given', 'G major'], ['given', 'E minor'], ['song', 'D minor'], ['song', 'D minor']]);
});

test('prepareNoteOps: no song key (or an old bridge) leaves the scale to the editor; bad input is refused', async () => {
  const noKey = await prepareNoteOps([{ op: 'scale' }], async () => key('-', 'None', { list: 26 }));
  assert.equal(noKey.ops[0].pitchClasses, undefined);
  assert.equal(noKey.keys[0].source, 'editor');
  const oldBridge = await prepareNoteOps([{ op: 'scale' }], async () => { throw new Error('unknown op songKey'); });
  assert.equal(oldBridge.keys[0].source, 'editor');
  await assert.rejects(prepareNoteOps([{ op: 'scale', scaleType: 'minor' }], readNever), /give root with scaleType/);
  await assert.rejects(prepareNoteOps([{ op: 'fixedLength' }], readNever), /fixedLength needs length/);
  await assert.rejects(prepareNoteOps([{ op: 'fixedLength', length: 'long' }], readNever), /grid must look like/);
  await assert.rejects(prepareNoteOps([{ op: 'scale', root: 'H' }], readNever), /scale root must be/);
});

const readNever = async () => assert.fail('the song key should not be read');

test('bridge songKey reads the transport KeySignature parameters', () => {
  const { ask, doc } = setup();
  const tp = doc.urls['://hostapp/DocumentManager/ActiveDocument/Environment/TransportPanel'];
  assert.match(ask('songKey', {}).error, /no key signature/, 'a transport without one');
  const params = { root: { value: 4, string: 'A♭' }, scale: { value: 1, string: 'Major' }, list: { value: 2, string: 'A♭' }, name: { value: 0, string: 'A♭' } };
  tp.find = (n) => (n === 'KeySignature' ? { findParameter: (p) => params[p] || null } : null);
  const r = ask('songKey', {}).result;
  assert.deepEqual(r, { root: { value: 4, text: 'A♭' }, scale: { value: 1, text: 'Major' }, list: { value: 2, text: 'A♭' }, name: { value: 0, text: 'A♭' } });
  assert.deepEqual(keyFromTransport(r), { root: 8, scaleType: 'major' });
});
