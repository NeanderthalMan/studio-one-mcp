// Channel settings the surface bank does not carry, read and set through the
// mixer console's own channel objects (BridgeCore.js, "channelSettings" ops):
// a send's pre/post fader switch and pan, a channel's input gain and polarity
// (Input Controls; hardware input channels have them too), a track's audio
// input, hardware input meters, and a track's delay.
//
// Seen on Studio One 5.5.2 (so-d4c.1 and so-1jo.1 surveys, 2026-12-14). A
// bridge older than these ops answers "unknown op"; the tools that only add
// detail to an older reading (live_sends, live_channels) leave the detail out
// and say why, the ones that set something fail with what to do.

export const OLD_BRIDGE_SETTINGS = 'the Studio One MCP device running in Studio One predates send pre/post and pan, input gain and polarity, track input and track delay: run npm run install-device, then restart Studio One';
const OLD_OP = /unknown op:? (channelInput|setChannelInput|sendSettings|setSendSettings|trackInput|inputMeters|trackDelay)\b/;

export function settingsBridge(call) {
  return async (op, args, opts) => {
    try {
      return await call(op, args, opts);
    } catch (e) {
      if (OLD_OP.test(String(e.message))) throw new Error(OLD_BRIDGE_SETTINGS);
      throw e;
    }
  };
}

// A pan as Studio One displays it: "L50", "50L", "R25", "C", "<C>", "center",
// or a number from -100 (hard left) to 100 (hard right). -> { side, amount }.
export function parsePan(pan) {
  if (typeof pan === 'number') {
    if (!Number.isFinite(pan) || pan < -100 || pan > 100) throw new Error('pan as a number is -100 (hard left) to 100 (hard right)');
    return pan === 0 ? { side: 'C', amount: 0 } : { side: pan < 0 ? 'L' : 'R', amount: Math.abs(pan) };
  }
  const s = String(pan).trim().toUpperCase();
  if (/^<?\s*C\s*>?$|^CENT(ER|RE)$/.test(s)) return { side: 'C', amount: 0 };
  const m = /^([LR])\s*(\d+(?:\.\d+)?)$/.exec(s) || /^(\d+(?:\.\d+)?)\s*([LR])$/.exec(s);
  if (!m) throw new Error(`pan must be like "L50", "R25" or "C" (or -100..100), not ${JSON.stringify(pan)}`);
  const [side, amount] = /[LR]/.test(m[1]) ? [m[1], Number(m[2])] : [m[2], Number(m[1])];
  if (amount > 100) throw new Error('pan amount is 0..100');
  return amount === 0 ? { side: 'C', amount: 0 } : { side, amount };
}

// The host's settings of one send, as the tools show them.
const sendExtras = (h) => ({ prefader: h.prefader, pan: h.panText, panSide: h.panSide, ...(h.bypassed ? { bypassed: true } : {}) });

// The surface's sends (destination, level, mute) with the host's (pre/post
// fader, pan) added, matched by order: the surface bank lists a channel's
// sends in the same order as its Send01, Send02… slots.
export function mergeSends(surface, host) {
  const byChannel = new Map(host.map((c) => [c.channel, c.sends]));
  return surface.map((c) => {
    const h = byChannel.get(c.channel);
    if (!h) return c;
    const sends = [...c.sends].sort((a, b) => a.index - b.index);
    if (h.length !== sends.length) return { ...c, warning: `Studio One shows ${h.length} send slot(s) but ${sends.length} send(s) on the surface; pre/post and pan left out` };
    return { ...c, sends: sends.map((s, i) => ({ ...s, ...sendExtras(h[i]) })) };
  });
}

export async function liveSends(call, { channel } = {}) {
  const surface = await call('sends', channel === undefined ? {} : { channel });
  let host;
  try {
    host = await call('sendSettings', channel === undefined ? {} : { channel });
  } catch (e) {
    if (!/unknown op/.test(String(e.message))) throw e;
    return surface; // an older bridge: no pre/post or pan to add
  }
  return mergeSends(surface, host);
}

// level / muted through the surface (as before), prefader / pan through the host.
export async function setSend(call, { channel, index, level, muted, prefader, pan }) {
  if ([level, muted, prefader, pan].every((v) => v === undefined)) throw new Error('give level, muted, prefader and/or pan');
  const want = pan === undefined ? undefined : parsePan(pan);
  const out = { channel, index };
  if (level !== undefined || muted !== undefined) {
    const r = await call('setSend', { channel, index, ...(level !== undefined ? { level } : {}), ...(muted !== undefined ? { muted } : {}) });
    out.send = r.send;
  }
  if (prefader !== undefined || want !== undefined) {
    const [c] = await call('sends', { channel });
    const position = [...(c?.sends || [])].sort((a, b) => a.index - b.index).findIndex((s) => s.index === index);
    if (position < 0) throw new Error(`no send ${index} on ${channel}`);
    const r = await settingsBridge(call)('setSendSettings', { channel, position, ...(prefader !== undefined ? { prefader } : {}), ...(want ? { pan: want } : {}) });
    out.before = sendExtras(r.before);
    out.after = sendExtras(r.after);
    if (want && r.after.panSide !== want.side) out.warning = `asked for pan ${want.side}${want.side === 'C' ? '' : want.amount}, Studio One shows ${r.after.panText}`;
    out.note = 'Set back with the "before" values; a mixer parameter change may be recorded late on the undo stack (README, Undo).';
  }
  return out;
}

const inputFields = (v) => ({ inputGainDb: v.gainDb, inputGain: v.gainText, invertL: v.invertL, invertR: v.invertR });

// live_channels: the surface's channels with each one's input gain and polarity;
// with hardware, also the hardware input channels' (Song Setup inputs).
export async function liveChannels(call, { hardware } = {}) {
  const channels = await call('channels');
  let inputs;
  try {
    inputs = await call('channelInput', {});
  } catch (e) {
    if (!/unknown op/.test(String(e.message))) throw e;
    if (hardware) throw new Error(OLD_BRIDGE_SETTINGS);
    return channels;
  }
  const byLabel = new Map(inputs.map((v) => [v.channel, v]));
  const out = channels.map((c) => (byLabel.has(c.label) ? { ...c, ...inputFields(byLabel.get(c.label)) } : c));
  if (!hardware) return out;
  const hw = await call('channelInput', { hardware: true });
  return { channels: out, hardwareInputs: hw.map((v) => ({ label: v.channel, ...inputFields(v) })) };
}

export const INPUT_FIELDS = { inputGain: 'gain', invertL: 'invertL', invertR: 'invertR' };

// live_set_channel: input gain / polarity go to the host channel's Input
// Controls (hardware: a Song Setup input channel); the rest to the surface.
export async function setChannel(call, { channel, field, value, hardware }) {
  if (!(field in INPUT_FIELDS)) {
    if (hardware) throw new Error('hardware is only for inputGain, invertL and invertR');
    return call('setChannel', { channel, field, value });
  }
  if (field !== 'inputGain' && value !== 0 && value !== 1) throw new Error(`${field} is 0 (normal) or 1 (inverted)`);
  const r = await settingsBridge(call)('setChannelInput', { channel, ...(hardware ? { hardware: true } : {}), [INPUT_FIELDS[field]]: field === 'inputGain' ? value : value === 1 });
  return { channel, field, before: inputFields(r.before), after: inputFields(r.after), note: 'Set back with the "before" value.' };
}

// Peak meters sampled over duration_ms: op "meters" (mixer channels, -144 is
// silence) or "inputMeters" (hardware inputs, -60 is the floor).
export async function sampleMeters(call, op, duration_ms, { floor = -144, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const first = await call(op);
  if (!duration_ms) return first;
  const peak = new Map(first.map((m) => [m.label, Math.max(m.left ?? floor, m.right ?? floor)]));
  const until = now() + Math.min(duration_ms, 60000);
  while (now() < until) {
    for (const m of await call(op)) peak.set(m.label, Math.max(peak.get(m.label) ?? floor, m.left ?? floor, m.right ?? floor));
    await sleep(100);
  }
  const channels = [...peak].map(([label, db]) => ({ label, peakDb: Math.round(db * 10) / 10 }));
  return { durationMs: duration_ms, channels, clipped: channels.filter((c) => c.peakDb > -0.1).map((c) => c.label) };
}

export async function inputMeters(call, duration_ms, opts) {
  const r = await sampleMeters(settingsBridge(call), 'inputMeters', duration_ms, { floor: -60, ...opts });
  if (!duration_ms) return { inputs: r, floorDb: -60 };
  return { ...r, floorDb: -60, withSignal: r.channels.filter((c) => c.peakDb > -60).map((c) => c.label) };
}

// A track's audio input: read it (and the inputs to choose from), or set it.
export async function trackInput(call, { track, input }) {
  const r = await settingsBridge(call)('trackInput', { track, ...(input !== undefined ? { input } : {}) });
  if (input === undefined) return r;
  const out = { track: r.track, channel: r.channel, before: r.before, after: r.after, note: `Set it back with input "${r.before}".` };
  if (r.after !== null && r.after !== undefined && r.after.toLowerCase() !== String(input).toLowerCase()) out.warning = `asked for ${input}, Studio One shows ${r.after}`;
  return out;
}

// A track's delay in ms: read it, or set it (one undo step).
export async function trackDelay(call, { track, ms }) {
  const r = await settingsBridge(call)('trackDelay', { track, ...(ms !== undefined ? { ms } : {}) });
  if (ms === undefined) return r;
  return { ...r, ...(r.after !== ms ? { warning: `asked for ${ms} ms, the track's delay is ${r.after} ms` } : {}), note: 'One live_undo puts it back.' };
}
