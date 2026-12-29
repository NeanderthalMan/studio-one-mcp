// McpTrackOps.js over one channel ("Guitar") whose Inserts folder has the given
// slots ({ FX01: device name }).
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

export function fakeHost(slots) {
  const removed = [];
  const folder = {
    find: (n) => (slots[n] ? {
      findParameter: (p) => (p === 'deviceName' ? { string: slots[n] } : null),
      interpretCommand: (c, name, check) => { if (!check && c === 'Device' && name === 'Remove') removed.push(n); return 1; },
    } : null),
  };
  const channel = { label: 'Guitar', find: (n) => (n === 'Inserts' ? folder : null) };
  const con = { getChannelList: () => ({ numChannels: 1, getChannel: () => channel }) };
  return { context: { functions: { root: { environment: { find: (n) => (n === 'MixerConsole' ? con : null) } } } }, removed };
}

export function loadTrackEdit({ context, removed }) {
  const box = vm.createContext({ Host: {} });
  vm.runInContext(readFileSync(new URL('../../device/EditTasks/package/McpTrackOps.js', import.meta.url), 'utf8'), box);
  return { removed, run: (op) => box.mtoOps[op.op](context, op) };
}
