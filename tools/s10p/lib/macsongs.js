// The Mac's saved .song files, reached from either machine: list them, fetch one, or
// pick one entry out of it. The command is tools/s10p/bin/s10p-songs; what it is for,
// and what went wrong before it existed, is in tools/s10p/README.md (### s10p-songs).
//
// Everything that runs on the Mac is a fixed POSIX sh script sent on ssh's stdin. Paths
// travel only as positional arguments, each single-quoted by shq(), so a song folder
// called `2026-12-14 it's "ccprobe"` is one argument on the far side with nothing
// expanded. That is the quoting trouble scp and hand-written `ssh mbp 'cat "..."'`
// commands kept running into.
import { spawn } from 'node:child_process';
import { platform } from 'node:os';
import { basename } from 'node:path';

// Where Studio One saves songs by default (Studio One 5/6, then Studio Pro 7+), and the
// folder this project's probes were saved in. `~` is expanded on the Mac, not here.
export const DEFAULT_ROOTS = Object.freeze([
  '~/Documents/Studio One/Songs',
  '~/Documents/Studio Pro/Songs',
  '~/Documents/studio-one-mcp-probe',
]);

// Songs/<song>/<song>.song is depth 2; one more allows a folder of song folders.
export const MAX_DEPTH = 3;

// Exit code for "the Mac could not be reached", so a caller can tell host trouble from
// a song that is not there.
export const UNREACHABLE = 3;

export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// The ssh host the Mac answers to. `local` runs the scripts on this machine, which is
// the default on a Mac so the same command works on both ends.
export function macHost(env = process.env) {
  if (env.S10P_MAC) return env.S10P_MAC;
  return platform() === 'darwin' ? 'local' : 'mbp';
}

// --root wins, then S10P_SONG_ROOTS (colon-separated), then the defaults. `explicit` is
// true when the caller named the roots, so a missing one is worth saying out loud.
export function songRoots(given = [], env = process.env) {
  if (given.length) return { roots: given, explicit: true };
  const fromEnv = (env.S10P_SONG_ROOTS || '').split(':').filter(Boolean);
  if (fromEnv.length) return { roots: fromEnv, explicit: true };
  return { roots: [...DEFAULT_ROOTS], explicit: false };
}

// args: maxdepth root...   Prints one line per song (F mtime size path), and one per
// root that is a dangling link (D) or absent (A). History/ holds Studio One's autosaves.
const EXPAND = `expand() { case $1 in "~") p=$HOME ;; "~/"*) p=$HOME/\${1#"~/"} ;; *) p=$1 ;; esac; }`;

export const LIST_SCRIPT = `${EXPAND}
depth=$1; shift
for r in "$@"; do
  expand "$r"
  if [ ! -e "$p" ]; then
    if [ -L "$p" ]; then printf 'D\\t%s\\t%s\\n' "$r" "$(readlink "$p")"; else printf 'A\\t%s\\n' "$r"; fi
    continue
  fi
  if [ "$(uname)" = Darwin ]; then
    find -H "$p" -maxdepth "$depth" -type f -name '*.song' ! -path '*/History/*' -exec stat -f 'F %m %z %N' {} +
  else
    find -H "$p" -maxdepth "$depth" -type f -name '*.song' ! -path '*/History/*' -exec stat -c 'F %Y %s %n' {} +
  fi
done
`;

// args: path   The file's bytes on stdout; exit 1 with a reason when it is not there.
export const CAT_SCRIPT = `${EXPAND}
expand "$1"
if [ ! -f "$p" ]; then printf 'no such file on the Mac: %s\\n' "$p" >&2; exit 1; fi
exec cat -- "$p"
`;

export class Unreachable extends Error {}

// Run `script` with `args` on the Mac. Resolves { code, stdout (Buffer), stderr }.
// Throws Unreachable when ssh itself failed (exit 255) or could not be started.
export function runOnMac(script, args, env = process.env) {
  const host = macHost(env);
  const [cmd, argv] =
    host === 'local'
      ? ['sh', ['-s', '--', ...args]]
      : [
          env.S10P_SSH || 'ssh',
          ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${env.S10P_CONNECT_TIMEOUT || 10}`, host, `sh -s -- ${args.map(shq).join(' ')}`],
        ];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => err.push(b));
    child.stdin.on('error', () => {}); // ssh gone before reading the script: reported below
    child.on('error', (e) => reject(new Unreachable(`cannot run ${cmd}: ${e.message}`)));
    child.on('close', (code) => {
      const stderr = Buffer.concat(err).toString('utf8');
      if (host !== 'local' && code === 255) {
        const why = stderr.trim().split('\n').pop() || 'ssh exited 255';
        reject(new Unreachable(`cannot reach the Mac (${host}): ${why}`));
        return;
      }
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr });
    });
    child.stdin.end(script);
  });
}

export function parseListing(text) {
  const byPath = new Map();
  const dangling = [];
  const absent = [];
  for (const line of String(text).split('\n')) {
    let m;
    if ((m = /^F (\d+) (\d+) (.+)$/.exec(line))) byPath.set(m[3], { mtime: Number(m[1]) * 1000, size: Number(m[2]), path: m[3] });
    else if ((m = /^D\t([^\t]*)\t(.*)$/.exec(line))) dangling.push({ root: m[1], target: m[2] });
    else if ((m = /^A\t(.*)$/.exec(line))) absent.push(m[1]);
  }
  const songs = [...byPath.values()].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  return { songs, dangling, absent };
}

export async function listSongs(roots, env = process.env) {
  const r = await runOnMac(LIST_SCRIPT, [String(MAX_DEPTH), ...roots], env);
  // find exits non-zero over one unreadable directory and still lists the rest.
  return { ...parseListing(r.stdout.toString('utf8')), stderr: r.stderr };
}

export async function fetchSong(path, env = process.env) {
  const r = await runOnMac(CAT_SCRIPT, [path], env);
  if (r.code !== 0) return { error: r.stderr.trim() || `cat exited ${r.code}` };
  return { bytes: r.stdout };
}

const songName = (p) => basename(p).toLowerCase().replace(/\.song$/, '');

// A song by name: the exact file name first (newest wins if there are copies), then a
// unique part of the name, then a unique part of the path. `songs` is newest first.
export function pickSong(songs, query) {
  const q = String(query).toLowerCase().replace(/\.song$/, '');
  const exact = songs.filter((s) => songName(s.path) === q);
  if (exact.length) return { song: exact[0], others: exact.slice(1) };
  for (const hits of [songs.filter((s) => songName(s.path).includes(q)), songs.filter((s) => s.path.toLowerCase().includes(q))]) {
    if (hits.length === 1) return { song: hits[0], others: [] };
    if (hits.length > 1) return { ambiguous: hits };
  }
  return { none: true };
}

// An entry by its path in the archive: exact, then ignoring case, then a unique trailing
// part (`audioiomanager.xml` finds `Devices/audioiomanager.xml`).
export function pickEntry(names, want) {
  if (names.includes(want)) return { name: want };
  const w = String(want).toLowerCase().replace(/^\/+/, '');
  for (const hits of [names.filter((n) => n.toLowerCase() === w), names.filter((n) => n.toLowerCase().endsWith(`/${w}`))]) {
    if (hits.length === 1) return { name: hits[0] };
    if (hits.length > 1) return { ambiguous: hits };
  }
  const leaf = w.split('/').pop();
  return { none: true, near: names.filter((n) => n.toLowerCase().includes(leaf.replace(/\.[^.]*$/, ''))) };
}

// --since: YYYY-MM-DD (local midnight), any date Date.parse reads, or Nd / Nh ago.
export function parseSince(s, now = Date.now()) {
  const rel = /^(\d+)([dh])$/.exec(s);
  if (rel) return now - Number(rel[1]) * (rel[2] === 'd' ? 86400000 : 3600000);
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime();
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

export function formatTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatSize(n) {
  if (n < 1024) return `${n}B`;
  const units = ['K', 'M', 'G'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)}${units[i]}`;
}
