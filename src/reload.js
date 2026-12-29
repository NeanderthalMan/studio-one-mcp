// The song-file edit pass for the song open in Studio One: stop, save, close,
// edit the saved .song, open it again and wait for the bridge.
//
// Closing goes through the bridge's closeSong op, which defers File/Close until
// the bridge call has returned. Run inline (live_command File/Close), the close
// tore down the script context it was called from and crashed Studio One 5.5.2
// (EXC_BAD_ACCESS in jsengine, mp-4st). A bridge too old to have closeSong is
// refused before anything is closed.
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { platform } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bridgeStatus } from './bridge.js';
import { studioOneApps } from './paths.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Commands that close the song; the same rule as closesSong in device/StudioOneMCP/BridgeCore.js.
export const closesSong = (category, name) => /^(file|application)$/i.test(String(category)) && /^(close|revert|quit|exit)\b/i.test(String(name));

export const OLD_BRIDGE =
  'The running MCP Bridge cannot close a song safely (it has no closeSong op), and File/Close through it crashed Studio One 5.5.2. Run `npm run install-device` in studio-one-mcp and restart Studio One, or close the song by hand.';

// "<song> before-<what>.song.bak", numbered so no earlier backup is overwritten.
export function backupPath(song, what = 'edit') {
  const base = song.replace(/\.song$/i, '');
  for (let n = 1; ; n++) {
    const p = `${base} before-${what}${n > 1 ? ` ${n}` : ''}.song.bak`;
    if (!existsSync(p)) return p;
  }
}

export function reopenSong(path) {
  return new Promise((resolve, reject) => {
    const done = (e) => (e ? reject(e) : resolve());
    if (platform() === 'darwin') {
      const app = studioOneApps()[0];
      const args = app ? ['-a', app.replace(/\/Contents$/, ''), path] : [path];
      execFile('open', args, done);
    } else if (platform() === 'win32') {
      execFile('cmd', ['/c', 'start', '""', path], done);
    } else reject(new Error('Reopening Studio One is only done on macOS and Windows'));
  });
}

// Close the open song through the bridge and wait until it is gone. Closed
// means: the bridge marked itself closed, or it answers with another song, or
// it has stopped answering for `quietTries` calls in a row (Studio One on the
// Start page does not answer). Anything else is "did not close".
export async function closeSong(call, song, { wait = sleep, status = bridgeStatus, closeTimeoutMs = 20000, quietTries = 3 } = {}) {
  try {
    await call('closeSong', {}, { timeoutMs: 5000 });
  } catch (e) {
    if (/unknown op: closeSong/.test(e.message)) throw new Error(OLD_BRIDGE);
    throw new Error(`Studio One did not close "${song.title}": ${e.message}`);
  }
  let quiet = 0;
  for (let tries = Math.max(1, Math.ceil(closeTimeoutMs / 1000)); tries > 0; tries--) {
    await wait(1000);
    if (status().closed) return true;
    try {
      const now = await call('song', {}, { timeoutMs: 2000 });
      quiet = 0;
      if (!now || now.fileUrl !== song.fileUrl) return true;
    } catch {
      if (++quiet >= quietTries) return true;
    }
  }
  return false;
}

// Wait until the bridge answers with the song at fileUrl (or one `match` accepts).
export async function waitForSong(call, fileUrl, { wait = sleep, openTimeoutMs = 90000, match = (s) => s.fileUrl === fileUrl } = {}) {
  const until = Date.now() + openTimeoutMs;
  while (Date.now() < until) {
    await wait(2000);
    try {
      const s = await call('song', {}, { timeoutMs: 3000 });
      if (s && match(s)) return true;
    } catch {
      // not open yet
    }
  }
  return false;
}

// edit(buffer) -> { buffer, ...report } is run on the saved file BEFORE the song
// is closed, so a bad request closes nothing. Without edit, the song is just
// closed and opened again (live_reload_song with nothing to change).
export async function liveEditSong(call, edit, { backupAs = 'edit', reopen = reopenSong, wait = sleep, status = bridgeStatus, openTimeoutMs = 90000, closeTimeoutMs = 20000 } = {}) {
  const song = await call('song');
  if (!song.fileUrl) throw new Error('The open song has never been saved; save it once (File/Save As) so it has a file');
  const file = fileURLToPath(song.fileUrl);
  const t = song.transport || {};
  if (t.recording) throw new Error('Studio One is recording; stop first');
  if (t.playing) await call('command', { category: 'Transport', name: 'Stop' });

  // File/Save is disabled while nothing has changed (mp-clj): then the file on
  // disk already is the song.
  const canSave = await call('command', { category: 'File', name: 'Save', checkOnly: true });
  const saved = canSave && canSave.enabled;
  if (saved) {
    await call('save', { newVersion: false });
    // A mixer change made just before is recorded a moment later, after the save,
    // and the close would then ask to save again: look, and save once more.
    for (let tries = 0; tries < 3; tries++) {
      await wait(1000);
      const again = await call('command', { category: 'File', name: 'Save', checkOnly: true });
      if (!again || !again.enabled) break;
      await call('save', { newVersion: false });
    }
  }

  let report = {};
  let buffer = null;
  let backup = null;
  if (edit) {
    ({ buffer, ...report } = edit(readFileSync(file)));
    backup = backupPath(file, backupAs);
    copyFileSync(file, backup);
  }

  const closed = await closeSong(call, song, { wait, status, closeTimeoutMs });
  if (!closed) throw new Error(`Studio One did not close "${song.title}" (a dialog may be open). Nothing was written${backup ? `; backup at ${backup}` : ''}`);
  if (buffer) writeFileSync(file, buffer);
  await reopen(file);
  const reopened = await waitForSong(call, song.fileUrl, { wait, openTimeoutMs });
  return {
    song: file,
    saved,
    ...(backup ? { backup } : {}),
    ...report,
    reopened,
    ...(reopened ? {} : { note: `Studio One has not reopened the song yet; open ${file} by hand.${buffer ? ' The file is written.' : ''}` }),
  };
}
