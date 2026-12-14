// Send pre/post and pan, input gain and polarity, track input, hardware input
// meters and track delay: the bridge ops (BridgeCore.js) against a fake console
// shaped like the 5.5.2 surveys (so-d4c.1, so-1jo.1), and the server side
// (src/channelsettings.js) against a fake bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/docbridge.js';
import { parsePan, mergeSends, liveSends, setSend, liveChannels, setChannel, inputMeters, trackInput, trackDelay, OLD_BRIDGE_SETTINGS } from '../src/channelsettings.js';
import { recordSetup } from '../src/record.js';
import { trackEdit } from '../src/tracks.js';

const plain = (v) => JSON.parse(JSON.stringify(v));
const URL = '://hostapp/DocumentManager/ActiveDocument/';

const param = (name, value, { min = 0, max = 1, display = (v) => String(v) } = {}) => ({
  name, value, min, max,
  get string() { return display(this.value); },
  setValue(v) { this.value = v; },
});
const node = (params, children = {}) => ({ params, findParameter: (n) => params[n] || null, find: (n) => children[n] || null });

// Send pan as 5.5.2 displayed it: 0.25 read "R50" (mirrored against a channel pan).
const mirrored = (v) => (v === 0.5 ? '<C>' : `${v < 0.5 ? 'R' : 'L'}${Math.round(Math.abs(v - 0.5) * 200)}`);
const straight = (v) => (v === 0.5 ? '<C>' : `${v < 0.5 ? 'L' : 'R'}${Math.round(Math.abs(v - 0.5) * 200)}`);

function inputFx(gain = 0) {
  return node({
    gain: param('gain', gain, { min: -24, max: 24, display: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB` }),
    invertPhaseL: param('invertPhaseL', 0), invertPhaseR: param('invertPhaseR', 0),
  });
}

function sendSlot({ pre = 0, pan = 0.5, panDisplay = mirrored } = {}) {
  return node({
    prefader: param('prefader', pre), pan: param('pan', pan, { display: panDisplay }),
    level: param('level', 1, { max: 3.1622, display: () => '0.0' }), bypass: param('bypass', 0),
  });
}

// Console channels: Vox (audio track, one send, input on "Main L/R"), FX (no
// sends), and hardware inputs Channel 1, Channel 2 and Main L/R.
function console_(doc, { panDisplay = mirrored, ports = true } = {}) {
  const portList = ['Channel 1', 'Channel 2', 'Main L/R'].map((label) => ({ label }));
  const recordPort = param('recordPort', -1);
  let input = 'Main L/R';
  Object.defineProperty(recordPort, 'string', { get: () => input });
  const selected = [];
  const vox = node({ recordPort }, { InputFX: inputFx(), Sends: node({}, { Send01: sendSlot({ panDisplay }) }) });
  Object.assign(vox, { label: 'Vox', recordUnit: { selectPort: (p) => { selected.push(p.label); input = p.label; return 1; } } });
  const fx = Object.assign(node({}, { InputFX: inputFx(), Sends: node({}) }), { label: 'FX' });
  const hw = ['Channel 1', 'Channel 2', 'Main L/R'].map((label, i) => Object.assign(
    node({ level1: param('level1', 0, { display: () => (i === 1 ? '-12.50' : '-60.00') }), level2: param('level2', 0, { display: () => '-60.00' }) }, { InputFX: inputFx(i === 1 ? 6 : 0) }),
    { label },
  ));
  const lists = { 0: hw, 1: [vox, fx] };
  doc.urls[`${URL}Environment/MixerConsole`] = { getChannelList: (k) => ({ numChannels: (lists[k] || []).length, getChannel: (i) => lists[k][i] }) };
  doc.urls[`${URL}Environment`] = ports ? { getPortList: (type, dir) => (type === 'Audio' && dir === 1 ? { count: portList.length, getPort: (i) => portList[i] } : null) } : {};
  return { vox, fx, hw, selected };
}

function withConsole(opts) {
  const s = setup();
  return { ...s, ...console_(s.doc, opts) };
}

test('channelInput: gain and polarity of song channels, or of hardware inputs', () => {
  const { ask } = withConsole();
  assert.deepEqual(plain(ask('channelInput', {}).result).map((c) => [c.channel, c.gainDb, c.gainText, c.invertL, c.invertR]), [
    ['Vox', 0, '0.0 dB', false, false], ['FX', 0, '0.0 dB', false, false],
  ]);
  assert.deepEqual(plain(ask('channelInput', { hardware: true }).result).map((c) => [c.channel, c.gainDb]), [['Channel 1', 0], ['Channel 2', 6], ['Main L/R', 0]]);
  assert.equal(ask('channelInput', { channel: 'Nope' }).error, 'no channel named Nope');
  assert.equal(ask('channelInput', { channel: 'Nope', hardware: true }).error, 'no input channel named Nope');
});

test('setChannelInput: sets gain and polarity, returns before/after, rejects out of range', () => {
  const { ask, vox, hw } = withConsole();
  const r = plain(ask('setChannelInput', { channel: 'Vox', gain: 3, invertL: true }).result);
  assert.deepEqual([r.before.gainDb, r.after.gainDb, r.after.gainText, r.after.invertL, r.after.invertR], [0, 3, '+3.0 dB', true, false]);
  assert.equal(vox.find('InputFX').params.invertPhaseL.value, 1);
  assert.match(ask('setChannelInput', { channel: 'Vox', gain: 30 }).error, /gain must be from -24 to 24/);
  ask('setChannelInput', { channel: 'Channel 2', hardware: true, invertR: true });
  assert.equal(hw[1].find('InputFX').params.invertPhaseR.value, 1);
});

test('sendSettings: pre/post fader and pan per send slot; channels without sends left out', () => {
  const { ask } = withConsole();
  const r = plain(ask('sendSettings', {}).result);
  assert.deepEqual(r, [{ channel: 'Vox', sends: [{ position: 0, key: 'Send01', prefader: false, pan: 0.5, panText: '<C>', panSide: 'C', levelText: '0.0', bypassed: false }] }]);
  assert.deepEqual(plain(ask('sendSettings', { channel: 'FX' }).result), [{ channel: 'FX', sends: [] }]);
});

test('setSendSettings: pan lands on the side asked for whichever way the display runs', () => {
  for (const panDisplay of [mirrored, straight]) {
    const { ask, vox } = withConsole({ panDisplay });
    const r = plain(ask('setSendSettings', { channel: 'Vox', position: 0, prefader: true, pan: { side: 'L', amount: 50 } }).result);
    assert.deepEqual([r.before.prefader, r.after.prefader, r.after.panText, r.after.panSide], [false, true, 'L50', 'L']);
    assert.equal(vox.find('Sends').find('Send01').params.pan.value, panDisplay === mirrored ? 0.75 : 0.25);
    assert.equal(plain(ask('setSendSettings', { channel: 'Vox', position: 0, pan: { side: 'C', amount: 0 } }).result).after.panText, '<C>');
  }
  const { ask } = withConsole();
  assert.match(ask('setSendSettings', { channel: 'Vox', position: 1, prefader: true }).error, /no send 1 on Vox \(0\.\.0\)/);
  assert.match(ask('setSendSettings', { channel: 'Vox', position: 0, pan: { side: 'X', amount: 5 } }).error, /side L, R or C/);
});

test('trackInput: lists the inputs, sets one by name through recordUnit.selectPort', () => {
  const { ask, selected } = withConsole();
  assert.deepEqual(plain(ask('trackInput', { track: 'Vox' }).result), { track: 'Vox', channel: 'Vox', before: 'Main L/R', inputs: ['Channel 1', 'Channel 2', 'Main L/R'] });
  const r = plain(ask('trackInput', { track: 'Vox', input: 'channel 2' }).result);
  assert.deepEqual([r.before, r.after, selected], ['Main L/R', 'Channel 2', ['Channel 2']]);
  assert.match(ask('trackInput', { track: 'Vox', input: 'Channel 9' }).error, /no input named Channel 9 \(inputs: Channel 1, Channel 2, Main L\/R\)/);
  assert.match(ask('trackInput', { track: 'Keys', input: 'Channel 1' }).error, /not an audio track/);
  assert.equal(ask('trackInput', { track: 'Nope' }).error, 'no track named Nope');
});

test('trackInput without a port list fails cleanly', () => {
  const { ask } = withConsole({ ports: false });
  assert.equal(ask('trackInput', { track: 'Vox' }).error, "the song's audio inputs are not available");
});

test('inputMeters: dB from each hardware input meter display', () => {
  const { ask } = withConsole();
  assert.deepEqual(plain(ask('inputMeters').result), [
    { label: 'Channel 1', left: -60, right: -60 }, { label: 'Channel 2', left: -12.5, right: -60 }, { label: 'Main L/R', left: -60, right: -60 },
  ]);
});

test('trackDelay: reads track.delay, sets it through setTrackDelay on the root\'s AudioFunctions', () => {
  const { ask, doc } = withConsole();
  const vox = doc.objs[0];
  const calls = [];
  vox.delay = 0;
  vox.getRoot = () => ({ createFunctions: (n) => (n === 'AudioFunctions' ? { setTrackDelay: (t, ms) => { calls.push([t.name, ms]); t.delay = ms; } } : null) });
  assert.deepEqual(plain(ask('trackDelay', { track: 'Vox' }).result), { track: 'Vox', delay: 0 });
  assert.deepEqual(plain(ask('trackDelay', { track: 'Vox', ms: -12.5 }).result), { track: 'Vox', before: 0, after: -12.5 });
  assert.deepEqual(calls, [['Vox', -12.5]]);
  assert.equal(plain(ask('tracks', { name: 'Vox' }).result)[0].delay, -12.5, 'live_tracks shows it');
  assert.match(ask('trackDelay', { track: 'Bass', ms: 3 }).error, /Bass has no track delay/);
  assert.match(ask('trackDelay', { track: 'Vox', ms: 'x' }).error, /ms must be a number/);
});

// ---- server side ----------------------------------------------------------------

test('parsePan: display text or -100..100 to a side and amount', () => {
  assert.deepEqual(parsePan('L50'), { side: 'L', amount: 50 });
  assert.deepEqual(parsePan('25r'), { side: 'R', amount: 25 });
  assert.deepEqual(parsePan('<C>'), { side: 'C', amount: 0 });
  assert.deepEqual(parsePan('centre'), { side: 'C', amount: 0 });
  assert.deepEqual(parsePan(-30), { side: 'L', amount: 30 });
  assert.deepEqual(parsePan('R0'), { side: 'C', amount: 0 });
  assert.throws(() => parsePan('left'), /like "L50"/);
  assert.throws(() => parsePan(150), /-100/);
  assert.throws(() => parsePan('L150'), /0\.\.100/);
});

test('mergeSends: host settings added in slot order; a count mismatch is reported, not guessed', () => {
  const surface = [{ channel: 'Vox', sends: [{ index: 1, to: 'Delay' }, { index: 0, to: 'Verb' }] }, { channel: 'Gtr', sends: [{ index: 0, to: 'Verb' }] }];
  const host = [
    { channel: 'Vox', sends: [{ prefader: true, panText: 'L50', panSide: 'L' }, { prefader: false, panText: '<C>', panSide: 'C', bypassed: true }] },
    { channel: 'Gtr', sends: [] },
  ];
  const [vox, gtr] = mergeSends(surface, host);
  assert.deepEqual(vox.sends, [
    { index: 0, to: 'Verb', prefader: true, pan: 'L50', panSide: 'L' },
    { index: 1, to: 'Delay', prefader: false, pan: '<C>', panSide: 'C', bypassed: true },
  ]);
  assert.match(gtr.warning, /1 send\(s\) on the surface/);
});

function fakeBridge({ old = false } = {}) {
  const calls = [];
  const sends = { Vox: [{ index: 0, to: 'Verb', level: 0.5, muted: false }] };
  const host = { prefader: false, panText: '<C>', panSide: 'C', bypassed: false };
  const call = async (op, args = {}) => {
    calls.push([op, args]);
    if (old && /^(channelInput|setChannelInput|sendSettings|setSendSettings|trackInput|inputMeters|trackDelay)$/.test(op)) throw new Error(`unknown op: ${op}`);
    switch (op) {
      case 'sends': return Object.entries(sends).filter(([c]) => !args.channel || c === args.channel).map(([channel, s]) => ({ channel, sends: s }));
      case 'setSend': return { channel: args.channel, index: args.index, send: { ...sends.Vox[0], level: args.level } };
      case 'sendSettings': return [{ channel: 'Vox', sends: [{ position: 0, key: 'Send01', ...host }] }];
      case 'setSendSettings': {
        const before = { ...host };
        if (args.prefader !== undefined) host.prefader = args.prefader;
        if (args.pan) Object.assign(host, { panSide: args.pan.side, panText: args.pan.side === 'C' ? '<C>' : `${args.pan.side}${args.pan.amount}` });
        return { before, after: { ...host } };
      }
      case 'channels': return [{ label: 'Vox', volume: 0.7 }, { label: 'Main', volume: 1 }];
      case 'channelInput': return args.hardware ? [{ channel: 'Channel 1', gainDb: 0, gainText: '0.0 dB', invertL: false, invertR: false }] : [{ channel: 'Vox', gainDb: 3, gainText: '+3.0 dB', invertL: true, invertR: false }];
      case 'setChannel': return { channel: args.channel, field: args.field, before: 0, after: args.value };
      case 'setChannelInput': return { before: { gainDb: 0, gainText: '0.0 dB', invertL: false, invertR: false }, after: { gainDb: args.gain ?? 0, gainText: 'x', invertL: !!args.invertL, invertR: false } };
      case 'inputMeters': return [{ label: 'Channel 1', left: -60, right: -60 }, { label: 'Channel 24', left: -20, right: -60 }];
      case 'trackInput': return { track: args.track, channel: args.track, before: 'Main L/R', inputs: ['Channel 24', 'Main L/R'], ...(args.input ? { after: args.input } : {}) };
      case 'trackDelay': return args.ms === undefined ? { track: args.track, delay: 0 } : { track: args.track, before: 0, after: args.ms };
      case 'tracks': return [{ name: 'Vox', channel: 'Vox' }];
      case 'metronome': return { click: true };
      case 'song': return { transport: { autopunch: { punchIn: false, any: false } } };
      default: throw new Error(`unexpected ${op}`);
    }
  };
  return { call, calls, host };
}

test('live_sends adds pre/post and pan; an older bridge still lists sends', async () => {
  const [vox] = await liveSends(fakeBridge().call, {});
  assert.deepEqual(vox.sends[0], { index: 0, to: 'Verb', level: 0.5, muted: false, prefader: false, pan: '<C>', panSide: 'C' });
  assert.deepEqual(await liveSends(fakeBridge({ old: true }).call, {}), [{ channel: 'Vox', sends: [{ index: 0, to: 'Verb', level: 0.5, muted: false }] }]);
});

test('live_set_send: level through the surface, prefader and pan through the host by slot position', async () => {
  const b = fakeBridge();
  const r = await setSend(b.call, { channel: 'Vox', index: 0, level: 0.3, prefader: true, pan: 'R25' });
  assert.equal(r.send.level, 0.3);
  assert.deepEqual([r.before.prefader, r.after.prefader, r.after.pan], [false, true, 'R25']);
  assert.deepEqual(b.calls.find(([op]) => op === 'setSendSettings')[1], { channel: 'Vox', position: 0, prefader: true, pan: { side: 'R', amount: 25 } });
  await assert.rejects(setSend(b.call, { channel: 'Vox', index: 3, prefader: true }), /no send 3 on Vox/);
  await assert.rejects(setSend(b.call, { channel: 'Vox', index: 0 }), /give level/);
  await assert.rejects(setSend(fakeBridge({ old: true }).call, { channel: 'Vox', index: 0, pan: 'C' }), (e) => e.message === OLD_BRIDGE_SETTINGS);
});

test('live_channels: input gain and polarity merged in; hardware inputs on request', async () => {
  const r = await liveChannels(fakeBridge().call, {});
  assert.deepEqual(r[0], { label: 'Vox', volume: 0.7, inputGainDb: 3, inputGain: '+3.0 dB', invertL: true, invertR: false });
  assert.deepEqual(r[1], { label: 'Main', volume: 1 });
  const hw = await liveChannels(fakeBridge().call, { hardware: true });
  assert.deepEqual(hw.hardwareInputs, [{ label: 'Channel 1', inputGainDb: 0, inputGain: '0.0 dB', invertL: false, invertR: false }]);
  assert.deepEqual(await liveChannels(fakeBridge({ old: true }).call, {}), [{ label: 'Vox', volume: 0.7 }, { label: 'Main', volume: 1 }]);
  await assert.rejects(liveChannels(fakeBridge({ old: true }).call, { hardware: true }), /predates/);
});

test('live_set_channel: input fields go to the input controls, the rest to the surface', async () => {
  const b = fakeBridge();
  assert.equal((await setChannel(b.call, { channel: 'Vox', field: 'volume', value: 0.5 })).after, 0.5);
  const r = await setChannel(b.call, { channel: 'Channel 24', field: 'invertL', value: 1, hardware: true });
  assert.deepEqual(b.calls.at(-1), ['setChannelInput', { channel: 'Channel 24', hardware: true, invertL: true }]);
  assert.deepEqual([r.before.invertL, r.after.invertL], [false, true]);
  await setChannel(b.call, { channel: 'Vox', field: 'inputGain', value: -6 });
  assert.deepEqual(b.calls.at(-1), ['setChannelInput', { channel: 'Vox', gain: -6 }]);
  await assert.rejects(setChannel(b.call, { channel: 'Vox', field: 'invertR', value: 0.5 }), /0 \(normal\) or 1/);
  await assert.rejects(setChannel(b.call, { channel: 'Vox', field: 'mute', value: 1, hardware: true }), /hardware is only for/);
});

test('live_meters inputs: one reading, or peaks over a duration with the inputs that carried signal', async () => {
  const b = fakeBridge();
  assert.equal((await inputMeters(b.call)).inputs.length, 2);
  let t = 0;
  const r = await inputMeters(b.call, 300, { now: () => t, sleep: async () => { t += 100; } });
  assert.deepEqual(r.withSignal, ['Channel 24']);
  assert.equal(r.floorDb, -60);
});

test('track input through live_record_setup: read, set, and input without track refused', async () => {
  const b = fakeBridge();
  const read = await recordSetup(b.call, { track: 'Vox' });
  assert.deepEqual(read.trackInput.inputs, ['Channel 24', 'Main L/R']);
  const set = await recordSetup(b.call, { track: 'Vox', input: 'Channel 24' });
  assert.deepEqual([set.trackInput.before, set.trackInput.after], ['Main L/R', 'Channel 24']);
  assert.match(set.trackInput.note, /Main L\/R/);
  await assert.rejects(recordSetup(b.call, { input: 'Channel 24' }), /input needs track/);
  const r = await trackInput(b.call, { track: 'Vox', input: 'Channel 24' });
  assert.equal(r.warning, undefined);
});

test('track delay through live_track_edit', async () => {
  const b = fakeBridge();
  assert.deepEqual(await trackEdit(b.call, { track: 'Vox', action: 'delay' }), { track: 'Vox', delay: 0 });
  const r = await trackEdit(b.call, { track: 'Vox', action: 'delay', ms: 10 });
  assert.deepEqual([r.before, r.after, r.warning], [0, 10, undefined]);
  assert.match((await trackDelay(fakeBridge({ old: true }).call, { track: 'Vox', ms: 1 }).catch((e) => e)).message, /predates/);
});
