// live_key (src/key.js) over a fake bridge, and the bridge's setSongKey op.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseKey, keyAtIndex, describeKey, liveKey, NO_KEY } from '../src/key.js';
import { setup } from './helpers/docbridge.js';

const FLAT = (s) => s.replace(/b/g, '♭').replace(/#/g, '♯');

// The transport KeySignature as Studio One would show list entry i, for a list
// order given as i -> "Ab major" (default: the order src/key.js assumes).
function transportKey(i, order = keyAtIndex) {
  const k = order(i);
  if (!k) return { root: { value: 0, text: '-' }, scale: { value: 0, text: 'None' }, list: { value: NO_KEY, text: '-' }, name: { value: 0, text: '-' } };
  const [tonic, mode] = k.split(' ');
  const name = FLAT(tonic) + (mode === 'minor' ? 'm' : '');
  return { root: { value: 0, text: FLAT(tonic) }, scale: { value: mode === 'minor' ? 2 : 1, text: mode === 'minor' ? 'Minor' : 'Major' }, list: { value: i, text: name }, name: { value: 0, text: name } };
}

function bridge({ list = NO_KEY, order, old = false } = {}) {
  const sets = [];
  const call = async (op, args) => {
    if (op === 'songKey') return transportKey(list, order);
    if (op === 'setSongKey') {
      if (old) throw new Error('unknown op setSongKey');
      sets.push(args.list);
      const before = transportKey(list, order);
      list = args.list;
      return { before, after: transportKey(list, order) };
    }
    throw new Error(`unexpected ${op}`);
  };
  return { call, sets, list: () => list };
}

test('key names to list entries: majors Gb..F#, then minors Eb..D#, 26 none', () => {
  assert.equal(parseKey('Ab').index, 2, 'A-flat major is entry 2 (so-97c.1)');
  assert.equal(parseKey('A♭ major').index, 2);
  assert.equal(parseKey('Gb').index, 0);
  assert.equal(parseKey('C').index, 6);
  assert.equal(parseKey('F#').index, 12);
  assert.equal(parseKey('Eb minor').index, 13);
  assert.equal(parseKey('A minor').index, 19);
  assert.equal(parseKey('am').index, 19);
  assert.equal(parseKey('Bbm').index, 14);
  assert.equal(parseKey('d# min').index, 25);
  assert.equal(parseKey('E MAJOR').index, 10);
  assert.equal(parseKey('EM').index, 10, 'capital M is major');
  assert.equal(parseKey('none').index, NO_KEY);
  assert.equal(parseKey('-').none, true);
  for (let i = 0; i < NO_KEY; i++) assert.equal(parseKey(keyAtIndex(i)).index, i, `entry ${i} round-trips`);
  assert.equal(keyAtIndex(NO_KEY), null);
});

test('keys outside the 13 per mode are respelled enharmonically', () => {
  assert.deepEqual([parseKey('C#').key, parseKey('C#').respelled], ['Db major', 'C# major is in the list as Db major']);
  assert.equal(parseKey('Cb').key, 'B major');
  assert.equal(parseKey('Ab minor').key, 'G# minor');
  assert.equal(parseKey('A# minor').key, 'Bb minor');
  assert.equal(parseKey('Bb major').respelled, undefined);
  for (const bad of ['H', 'C dorian', '', 'X minor']) assert.throws(() => parseKey(bad), /key must be a key like/);
});

test('describeKey: the transport key as text, null for none', () => {
  assert.equal(describeKey(transportKey(2)).key, 'A♭ major');
  assert.equal(describeKey(transportKey(19)).key, 'A minor');
  assert.equal(describeKey(transportKey(NO_KEY)).key, null);
});

test('get reads the key and points chords elsewhere', async () => {
  const r = await liveKey(bridge({ list: 14 }).call, {});
  assert.equal(r.key, 'B♭ minor');
  assert.equal(r.index, 14);
  assert.match(r.chords, /song_chord_edit/);
});

test('set by name: one setValue, before and after', async () => {
  const b = bridge();
  const r = await liveKey(b.call, { action: 'set', key: 'A minor' });
  assert.deepEqual(b.sets, [19]);
  assert.equal(r.before.key, null);
  assert.equal(r.after.key, 'A minor');
  assert.match(r.note, /live_undo/);
  const again = await liveKey(b.call, { action: 'set', key: 'Am' });
  assert.equal(again.unchanged.key, 'A minor');
  assert.deepEqual(b.sets, [19], 'nothing set when it is already the key');
  const none = await liveKey(b.call, { action: 'set', key: 'none' });
  assert.equal(none.after.key, null);
  const sharp = await liveKey(b.call, { action: 'set', key: 'C#' });
  assert.equal(sharp.after.key, 'D♭ major');
  assert.match(sharp.respelled, /C# major/);
});

test('set puts the old key back when the list is in another order', async () => {
  const chromatic = (i) => (i === NO_KEY ? null : `${['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B', 'F#'][i % 13]} ${i < 13 ? 'major' : 'minor'}`);
  const c = bridge({ list: 5, order: chromatic });
  await assert.rejects(liveKey(c.call, { action: 'set', key: 'C' }), /entry 6 is G♭ major \("G♭"\), not C major: the list is not in the order.*set back to F major/);
  assert.deepEqual(c.sets, [6, 5]);
  assert.equal(c.list(), 5);
});

test('set by index needs no name and says what the entry should be', async () => {
  const b = bridge();
  const r = await liveKey(b.call, { action: 'set', index: 2 });
  assert.equal(r.after.key, 'A♭ major');
  assert.equal(r.assumedKey, 'Ab major');
  await assert.rejects(liveKey(b.call, { action: 'set', index: 27 }), /index must be/);
  await assert.rejects(liveKey(b.call, { action: 'set' }), /set needs key/);
  await assert.rejects(liveKey(b.call, { action: 'set', key: 'C', index: 6 }), /set needs key/);
});

test('an old bridge without setSongKey says to reinstall the device', async () => {
  await assert.rejects(liveKey(bridge({ old: true }).call, { action: 'set', key: 'C' }), /npm run install-device/);
});

test('bridge setSongKey sets the list parameter and reads the key back', () => {
  const { ask, doc } = setup();
  const tp = doc.urls['://hostapp/DocumentManager/ActiveDocument/Environment/TransportPanel'];
  assert.match(ask('setSongKey', { list: 2 }).error, /no key signature/);
  const names = { 2: 'A♭', 26: '-' };
  const params = {
    root: { value: 0, string: '-' }, scale: { value: 0, string: 'None' }, name: { value: 0, string: '-' },
    list: { value: 26, string: '-', min: 0, max: 26, setValue(v, notify) { assert.equal(notify, true); this.value = v; this.string = names[v]; params.name.string = names[v]; } },
  };
  tp.find = (n) => (n === 'KeySignature' ? { findParameter: (p) => params[p] || null } : null);
  const r = ask('setSongKey', { list: 2 }).result;
  assert.equal(r.before.list.value, 26);
  assert.deepEqual(r.after.list, { value: 2, text: 'A♭' });
  assert.equal(r.after.name.text, 'A♭');
  for (const bad of [27, -1, 1.5, '2', undefined]) assert.match(ask('setSongKey', { list: bad }).error, /list must be a whole number from 0 to 26/);
});
