// live_instrument_params / live_set_instrument_param: the parameters of the
// instrument a track plays (Presence glide, Mai Tai filter...), by track name.
//
// Studio One gives a control-surface script only the instrument of the track in
// focus (the surface's FocusInstrument bank), so this selects the track, then
// asks the bridge in a following call: the focus moves after the selection call
// has returned, and is retried briefly. The track is left selected.
//
// Names: the instrument's own parameter titles as the strip lists them, plus
// any the installed presets and remote map know for that plug-in (as for
// live_plugin_params); `params` replaces both.
import { pluginParamNames } from './plugins.js';

export const OLD_BRIDGE_INSTRUMENTS =
  'the Studio One bridge is too old for instrument parameters: run `npm run install-device` in studio-one-mcp, then restart Studio One';

const NO_FOCUS = /no instrument in focus/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function onTrack(call, track, op, args, { tries = 4, waitMs = 150 } = {}) {
  await call('selectTrack', { name: track });
  for (let i = 1; ; i++) {
    try {
      return await call(op, args);
    } catch (e) {
      if (/unknown op/.test(e.message)) throw new Error(OLD_BRIDGE_INSTRUMENTS);
      if (NO_FOCUS.test(e.message) && i < tries) {
        await sleep(waitMs);
        continue;
      }
      if (NO_FOCUS.test(e.message)) throw new Error(`track ${track} plays no instrument (or Studio One did not move the focus to it)`);
      throw e;
    }
  }
}

const shape = (track, r, params) => ({
  track,
  instrument: r.instrument,
  channel: r.channel,
  params,
  ...(r.reachable && !r.reachable.device ? { note: 'only raw values: the instrument component did not answer, so text, range and normalised values are missing' } : {}),
});

export async function instrumentParams(call, { track, filter, params }, { discover = pluginParamNames, ...opts } = {}) {
  const match = (n) => !filter || n.toLowerCase().includes(filter.toLowerCase());
  if (params?.length) {
    const r = await onTrack(call, track, 'instrumentParams', { names: params }, opts);
    return { ...shape(track, r, r.params), missing: r.missing };
  }
  // The strip's own titles first; then names from presets it did not list.
  const r = await onTrack(call, track, 'instrumentParams', {}, opts);
  const seen = new Set(r.params.map((p) => p.name));
  const extra = r.instrument ? discover(r.instrument).names.filter((n) => !seen.has(n)) : [];
  let all = r.params;
  if (extra.length) {
    const more = await call('instrumentParams', { names: extra });
    all = all.concat(more.params);
  }
  const out = shape(track, r, all.filter((p) => match(p.name)));
  if (!out.params.length) {
    out.note = all.length
      ? `no parameter name contains "${filter}"`
      : `Studio One listed no parameters for ${r.instrument || 'this instrument'}; pass the names in params`;
  }
  return out;
}

export async function setInstrumentParam(call, { track, param, text, normalized, value }, opts = {}) {
  const given = { text, normalized, value };
  const keys = Object.keys(given).filter((k) => given[k] !== undefined);
  if (keys.length !== 1) throw new Error('give exactly one of text, normalized or value');
  const r = await onTrack(call, track, 'setInstrumentParam', { param, [keys[0]]: given[keys[0]] }, opts);
  return { track, ...r };
}
