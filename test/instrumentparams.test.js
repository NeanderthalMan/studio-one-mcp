// Instrument parameters (mp-loy): the bridge's focus-instrument ops over the
// fake surface, and the server side that selects the track first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeHost, fakeMixer, loadComponent, MAILBOX } from './helpers/s1host.js';
import { instrumentParams, setInstrumentParam, OLD_BRIDGE_INSTRUMENTS } from '../src/instrumentparams.js';

const plain = (v) => JSON.parse(JSON.stringify(v));

function setup(instrument) {
  const host = fakeHost();
  const mixer = fakeMixer([{ label: 'Trumpet' }], { instrument });
  const { component, params } = loadComponent({ host, config: { mailbox: MAILBOX }, mixer });
  let n = 0;
  const ring = (op, args) => {
    host.client.write('request.json', { id: `i${++n}`, op, args });
    component.paramChanged(params[0]);
    return host.client.read('response.json');
  };
  return { ring, mixer };
}

const PRESENCE = {
  name: 'Presence', focusLabel: 'Trumpet',
  titles: ['Glide', 'Mono', 'LFO Pitch'],
  params: { Glide: { value: 0, min: 0, max: 1 }, Mono: { value: 0 }, 'LFO Pitch': { value: 0.25 } },
};

test('instrumentParams: the strip titles, read through the instrument component', () => {
  const { ring } = setup(PRESENCE);
  const r = plain(ring('instrumentParams', {}).result);
  assert.equal(r.instrument, 'Presence');
  assert.equal(r.channel, 'Trumpet');
  assert.deepEqual(r.titles, ['Glide', 'Mono', 'LFO Pitch']);
  assert.deepEqual(r.reachable, { device: true, titles: true });
  assert.deepEqual(r.params.map((p) => [p.name, p.value, p.text]), [['Glide', 0, '0'], ['Mono', 0, '0'], ['LFO Pitch', 0.25, '0.25']]);
  assert.deepEqual(r.missing, []);
  const named = plain(ring('instrumentParams', { names: ['Mono', 'nope'] }).result);
  assert.deepEqual(named.params.map((p) => p.name), ['Mono']);
  assert.deepEqual(named.missing, ['nope']);
});

test('setInstrumentParam: text, normalised or raw value, and a following read shows it', () => {
  const { ring, mixer } = setup(PRESENCE);
  const r = plain(ring('setInstrumentParam', { param: 'Mono', value: 1 }).result);
  assert.deepEqual([r.instrument, r.param, r.before.value, r.after.value], ['Presence', 'Mono', 0, 1]);
  assert.equal(plain(ring('instrumentParams', { names: ['Mono'] }).result).params[0].value, 1);
  ring('setInstrumentParam', { param: 'Glide', normalized: 0.5 });
  assert.equal(mixer.musicTrack.device.params.Glide.value, 0.5);
  ring('setInstrumentParam', { param: 'LFO Pitch', text: '0.75' });
  assert.equal(mixer.musicTrack.device.params['LFO Pitch'].value, 0.75);
  assert.match(ring('setInstrumentParam', { param: 'Glide', normalized: 2 }).error, /normalized must be 0..1/);
  assert.match(ring('setInstrumentParam', { param: 'gone', value: 1 }).error, /no parameter gone on Presence/);
  assert.match(ring('setInstrumentParam', { param: 'Glide' }).error, /give one of/);
});

test('a parameter only the strip answers to: raw value only, before/after', () => {
  const { ring, mixer } = setup({ name: 'Mai Tai', titles: ['Cutoff'], strip: { Cutoff: 0.4 } });
  const r = plain(ring('instrumentParams', {}).result);
  assert.deepEqual(r.reachable, { device: false, titles: true });
  assert.deepEqual(r.params, [{ name: 'Cutoff', value: 0.4, text: null, min: null, max: null, normalized: null }]);
  const s = plain(ring('setInstrumentParam', { param: 'Cutoff', value: 0.9 }).result);
  assert.deepEqual([s.before.value, s.after.value], [0.4, 0.9]);
  assert.equal(mixer.musicTrack.strip.Cutoff, 0.9);
  assert.match(ring('setInstrumentParam', { param: 'Cutoff', text: 'x' }).error, /takes only value here/);
});

test('no instrument in focus, and a surface without the mapping, are clean errors', () => {
  assert.match(setup({ ...PRESENCE, connected: false }).ring('instrumentParams', {}).error, /no instrument in focus/);
  assert.match(setup(undefined).ring('instrumentParams', {}).error, /reinstall the device/);
});

// ---- server side -----------------------------------------------------------

function bridge({ focusAfter = 0, instrument = 'Presence', known = {} } = {}) {
  const log = [];
  let reads = 0;
  const values = { Glide: 0, Mono: 0, 'LFO Pitch': 0.25, ...known };
  const info = (n) => ({ name: n, value: values[n], text: String(values[n]), min: 0, max: 1, normalized: values[n] });
  const call = async (op, args) => {
    log.push([op, args]);
    if (op === 'selectTrack') return { selected: [args.name] };
    if (op === 'instrumentParams' || op === 'setInstrumentParam') {
      if (reads++ < focusAfter) throw new Error('no instrument in focus (the selected track plays none)');
    }
    if (op === 'instrumentParams') {
      const names = args.names || ['Glide', 'Mono', 'LFO Pitch'];
      const have = names.filter((n) => n in values);
      return { instrument, channel: 'Trumpet', titles: ['Glide', 'Mono', 'LFO Pitch'], reachable: { device: true, titles: true }, params: have.map(info), missing: names.filter((n) => !(n in values)) };
    }
    if (op === 'setInstrumentParam') {
      const before = info(args.param);
      values[args.param] = args.value ?? args.normalized ?? Number(args.text);
      return { instrument, channel: 'Trumpet', param: args.param, before, after: info(args.param) };
    }
    throw new Error(`unknown op: ${op}`);
  };
  return { call, log, values };
}

test('live_instrument_params selects the track, then reads; filter and preset names', async () => {
  const b = bridge({ known: { 'lfo.rate': 0.1 } });
  const discover = (name) => ({ names: name === 'Presence' ? ['lfo.rate', 'Glide', 'unknown.one'] : [] });
  const r = await instrumentParams(b.call, { track: 'Trumpet', filter: 'lfo' }, { discover });
  assert.deepEqual(b.log[0], ['selectTrack', { name: 'Trumpet' }]);
  assert.equal(r.instrument, 'Presence');
  assert.deepEqual(r.params.map((p) => p.name), ['LFO Pitch', 'lfo.rate']);
  // Discovered names the instrument does not answer to are dropped, not reported.
  assert.equal(r.missing, undefined);
  const exact = await instrumentParams(b.call, { track: 'Trumpet', params: ['Mono', 'nope'] }, { discover });
  assert.deepEqual([exact.params.map((p) => p.name), exact.missing], [['Mono'], ['nope']]);
});

test('waits briefly for the focus to follow the selection; a track without an instrument says so', async () => {
  const b = bridge({ focusAfter: 2 });
  const r = await instrumentParams(b.call, { track: 'Trumpet' }, { discover: () => ({ names: [] }), waitMs: 1 });
  assert.equal(r.params.length, 3);
  const never = bridge({ focusAfter: 99 });
  await assert.rejects(instrumentParams(never.call, { track: 'Gtr' }, { discover: () => ({ names: [] }), waitMs: 1 }), /track Gtr plays no instrument/);
});

test('live_set_instrument_param: exactly one of text/normalized/value; a following read shows it', async () => {
  const b = bridge();
  await assert.rejects(setInstrumentParam(b.call, { track: 'Trumpet', param: 'Mono' }), /exactly one/);
  await assert.rejects(setInstrumentParam(b.call, { track: 'Trumpet', param: 'Mono', value: 1, text: 'On' }), /exactly one/);
  const r = await setInstrumentParam(b.call, { track: 'Trumpet', param: 'Mono', value: 1 });
  assert.deepEqual([r.track, r.before.value, r.after.value], ['Trumpet', 0, 1]);
  assert.deepEqual(b.log.at(-1), ['setInstrumentParam', { param: 'Mono', value: 1 }]);
  const read = await instrumentParams(b.call, { track: 'Trumpet', params: ['Mono'] });
  assert.equal(read.params[0].value, 1);
});

test('an old bridge without the ops gets a reinstall hint', async () => {
  const call = async (op) => (op === 'selectTrack' ? { selected: ['T'] } : Promise.reject(new Error(`unknown op: ${op}`)));
  await assert.rejects(instrumentParams(call, { track: 'T' }), (e) => e.message === OLD_BRIDGE_INSTRUMENTS);
});
