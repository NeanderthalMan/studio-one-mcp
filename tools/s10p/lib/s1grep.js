// Searching Studio One's app bundle on the Mac, from either machine. The command is
// tools/s10p/bin/s10p-s1-grep; what it is for, and what went wrong before it existed, is
// in tools/s10p/README.md (### s10p-s1-grep). The search itself is s1grep-remote.cjs,
// which runs on the Mac so that only the hits cross ssh.
import { readFileSync } from 'node:fs';
import { runOnMac } from './macsongs.js';

export const SCOPES = Object.freeze(['scripts', 'sdk', 'templates', 'binaries', 'other', 'all']);

// What a bare `s10p-s1-grep <pattern>` searches: everything a person reads. The compiled
// code in MacOS/, Frameworks/ and PlugIns/ is 350 MB of strings that bury the answer, so
// it is asked for by name (`--in binaries`) or with `--in all`.
export const DEFAULT_SCOPES = Object.freeze(['scripts', 'sdk', 'templates', 'other']);

// Exit code for "the bundle is not on the Mac".
export const NO_BUNDLE = 4;

const REMOTE = readFileSync(new URL('./s1grep-remote.cjs', import.meta.url), 'utf8');
const EOF_LINE = 'S10P_S1GREP_EOF';
if (REMOTE.split('\n').includes(EOF_LINE)) throw new Error('s1grep-remote.cjs contains its own heredoc terminator');

// The script runs under the Mac's `sh -s`; node is at /opt/homebrew/bin there, which a
// non-interactive ssh shell does not have on its PATH.
export function remoteScript(env = process.env) {
  const node = env.S10P_MAC_NODE || 'node';
  return `PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
exec ${node === 'node' ? 'node' : `'${node.replace(/'/g, `'\\''`)}'`} --input-type=commonjs - "$1" <<'${EOF_LINE}'
${REMOTE}
${EOF_LINE}
`;
}

// scopes: validated names. Returns the list to send, or { bad } naming the first unknown.
export function parseScopes(spec) {
  if (spec === undefined) return { scopes: [...DEFAULT_SCOPES] };
  const names = String(spec).split(',').map((s) => s.trim()).filter(Boolean);
  const bad = names.find((n) => !SCOPES.includes(n));
  if (bad || !names.length) return { bad: bad ?? String(spec) };
  return { scopes: names };
}

// params: { pattern, ignoreCase, scopes, context, max, width, bundle } or { extract, bundle }.
// Resolves { code, stdout (Buffer), stderr } like runOnMac; throws Unreachable.
export function runRemote(params, env = process.env) {
  return runOnMac(remoteScript(env), [JSON.stringify(params)], env);
}
