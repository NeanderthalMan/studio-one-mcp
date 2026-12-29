// A running Studio One for the save / close / edit / reopen pass (src/reload.js).
import { pathToFileURL } from 'node:url';

// Studio One as the bridge shows it: closeSong is deferred, and once the song
// has closed the bridge marks itself closed (status) and stops answering.
export function fakeStudioOne(path, { closes = true, dirty = true, bridge = 'new', marksClosed = true, lateChanges = 0 } = {}) {
  const log = [];
  let open = true;
  let closing = false;
  const call = async (op, args = {}) => {
    log.push(args.category ? `${op} ${args.category}/${args.name}${args.checkOnly ? '?' : ''}` : op);
    if (closing && closes) open = false; // the deferred close ran after the last call returned
    if (!open) throw new Error('Studio One did not answer');
    if (op === 'song') return { title: 'Tune', fileUrl: pathToFileURL(path).href, transport: { playing: true } };
    if (op === 'command' && args.category === 'File' && args.name === 'Save' && args.checkOnly) return { enabled: dirty };
    // lateChanges: how many mixer changes are only recorded after a save.
    if (op === 'save') dirty = lateChanges-- > 0;
    if (op === 'closeSong') {
      if (bridge === 'old') throw new Error('Studio One: unknown op: closeSong');
      closing = true;
      return { executed: true, deferred: true };
    }
    return {};
  };
  // Studio One on the Start page may leave status.json alone and just stop answering.
  const status = () => ({ closed: marksClosed && ((closing && closes) || !open) });
  const reopen = async (p) => {
    log.push(`reopen ${p === path}`);
    open = true;
    closing = false;
  };
  return { call, reopen, status, log, opts: { reopen, status, wait: async () => {} } };
}
