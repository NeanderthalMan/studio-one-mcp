// Note FX on instrument tracks (Arpeggiator, Chorder, Repeater, Input Filter),
// for the live_* plug-in tools with rack "notefx".
//
// Seen on Studio One 5.5.2 (so-97c.1, 2026-12-14): the plug-in picker's
// "MusicEffect" category lists the Note FX this install offers, and on the Mac
// checked that was Input Filter alone. Asked for Arpeggiator, Chorder or Repeater,
// addNoteFX returns null and changes nothing, although their bundle and presets
// are installed: an edition or licence limit. So a PreSonus Note FX the picker
// does not offer is refused here with that reason, before anything is tried.
import { NOTE_FX_PARAMS, pluginParamNames } from './plugins.js';
import { trackTask } from './tracks.js';

export const PRESONUS_NOTE_FX = Object.keys(NOTE_FX_PARAMS);

export const OLD_BRIDGE_NOTE_FX = 'the Studio One MCP device running in Studio One predates Note FX: run npm run install-device, then restart Studio One';
const OLD_OP = /unknown op:? (noteFx|setNoteFx|removeNoteFx|addNoteFx)/;

// The bridge call, with "unknown op" from a bridge older than the Note FX ops
// turned into what to do about it.
export function noteFxBridge(call) {
  return async (op, args, opts) => {
    try {
      return await call(op, args, opts);
    } catch (e) {
      if (OLD_OP.test(String(e.message))) throw new Error(OLD_BRIDGE_NOTE_FX);
      throw e;
    }
  };
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// What the picker offers. An older device answers kind "note" with the audio
// effects, so its ping is checked first.
async function offered(call) {
  const ping = await call('ping', {});
  if (!ping?.features?.includes('noteFx')) throw new Error(OLD_BRIDGE_NOTE_FX);
  const { plugins } = await call('plugins', { kind: 'note' }, { timeoutMs: 10000 });
  return plugins;
}

function notInEdition(name, plugins) {
  return `${name} is not available in this Studio One edition: Studio One offers ${plugins.length ? `only ${plugins.join(', ')}` : 'no Note FX'} here, and refuses to add the others (Arpeggiator, Chorder and Repeater need an edition that includes them)`;
}

// live_plugins with kind "note": what the picker offers, plus the PreSonus Note FX
// it does not (they cannot be added on this install).
export async function notePlugins(call, { filter } = {}) {
  const plugins = await offered(call);
  const f = filter ? filter.toLowerCase() : null;
  const keep = (n) => !f || n.toLowerCase().includes(f);
  const out = { plugins: plugins.filter(keep) };
  const unavailable = PRESONUS_NOTE_FX.filter((n) => !plugins.some((p) => same(p, n))).filter(keep);
  if (unavailable.length) {
    out.unavailable = unavailable;
    out.note = `Not available in this Studio One edition, so they cannot be added: ${unavailable.join(', ')}.`;
  }
  return out;
}

// A Note FX by name onto an instrument track, through the MCP Track Edit task
// (MusicPartFunctions.addNoteFX): one live_undo removes it.
export async function addNoteFx(call, { track, plugin }) {
  const plugins = await offered(call);
  const name = plugins.find((p) => p === plugin) || plugins.find((p) => same(p, plugin));
  if (!name) {
    const known = PRESONUS_NOTE_FX.find((n) => same(n, plugin));
    if (known) throw new Error(notInEdition(known, plugins));
    throw new Error(`no Note FX named ${plugin} (live_plugins with kind "note" lists them${plugins.length ? `: ${plugins.join(', ')}` : ''})`);
  }
  const r = await trackTask(call, { op: 'addNoteFx', track, plugin: name }).catch((e) => {
    throw OLD_OP.test(String(e.message)) ? new Error(OLD_BRIDGE_NOTE_FX) : e;
  });
  const [rack] = await call('noteFx', { track });
  return { track, added: r.added, inserts: rack ? rack.inserts : null, note: 'One live_undo removes it.' };
}

// The Note FX in one slot, or an error naming what is there.
async function slotOf(call, track, slot) {
  const [rack] = await call('noteFx', { track });
  const plug = rack && rack.inserts.find((i) => i.slot === slot);
  if (!plug) throw new Error(`no Note FX in slot ${slot} on ${track}`);
  return { plug, inserts: rack.inserts };
}

// live_plugin_params for a Note FX: names from NOTE_FX_PARAMS (and any presets),
// or the ones given.
export async function noteFxParams(call, { track, slot, filter, params }) {
  const { plug } = await slotOf(call, track, slot);
  const known = params?.length ? { names: params } : pluginParamNames(plug.name);
  const want = filter ? known.names.filter((n) => n.toLowerCase().includes(filter.toLowerCase())) : known.names;
  if (!want.length) {
    return { track, slot, plugin: plug.name, params: [], note: known.names.length ? `no parameter name contains "${filter}"` : `no parameter names known for ${plug.name}; pass them in params` };
  }
  const r = await call('noteFxParams', { track, slot, names: want });
  return params?.length ? r : { track: r.track, slot: r.slot, plugin: r.plugin, params: r.params };
}

// Remove the Note FX in one slot (its Device/Remove command), and check with a
// fresh listing that it went.
export async function removeNoteFx(call, { track, slot }) {
  const { inserts: before } = await slotOf(call, track, slot);
  const r = await call('removeNoteFx', { track, slot });
  const [rack] = await call('noteFx', { track });
  const after = rack ? rack.inserts : [];
  if (after.length !== before.length - 1) {
    throw new Error(`Studio One did not remove ${r.plugin} from slot ${slot} on ${track}${r.executed ? '' : ' (it refused Device/Remove)'}; live_undo right after adding one removes it`);
  }
  return { track, removed: r.plugin, inserts: after };
}
