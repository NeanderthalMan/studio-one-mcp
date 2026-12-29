#!/usr/bin/env node
// b7e-tool: everywhere an MCP tool of this server lives, from the files alone.
//
//   b7e-tool                  every tool, with its line in src/server.js
//   b7e-tool live_save        the tool block, the src/ functions it calls, the bridge ops
//                             it reaches, its test-list entry and its README row
//   b7e-tool 'song_*' a b     globs, prefixes and several names
//   b7e-tool --op trackTask   the tools that reach a bridge op (or an edit-task op)
//   --brief  locations only    --json  the same data as JSON    --dir <path>  another checkout
//
// It only reads files: no Studio One, no bridge, no Mac.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = 'src/server.js';
const BRIDGE = 'device/StudioOneMCP/BridgeCore.js';
const TASK_OPS = 'device/EditTasks/package/McpTrackOps.js';
const TEST_LIST = 'test/server.test.js';
const README = 'README.md';

const lines = (text) => text.split('\n');
const read = (root, rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null);

// ---- server.js: the tool blocks and the imports -----------------------------------

export function parseTools(src) {
  const ls = lines(src);
  const tools = [];
  for (let i = 0; i < ls.length; i++) {
    if (!/^server\.tool\(\s*$/.test(ls[i]) && !/^server\.tool\(/.test(ls[i])) continue;
    let end = i;
    while (end < ls.length && !/^\);\s*$/.test(ls[end])) end++;
    const block = ls.slice(i, end + 1).join('\n');
    const m = block.match(/server\.tool\(\s*(['"])([\w.-]+)\1/);
    if (m) tools.push({ name: m[2], line: i + 1, endLine: end + 1, block });
    i = end;
  }
  return tools;
}

export function parseImports(src) {
  const map = new Map(); // identifier -> module file (relative to src/)
  for (const m of src.matchAll(/^import\s+\{([^}]*)\}\s+from\s+'(\.\/[^']+)'/gm)) {
    for (const part of m[1].split(',')) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if (orig) map.set(alias || orig, { file: m[2].replace(/^\.\//, ''), name: orig });
    }
  }
  return map;
}

// ---- src modules: where a function is declared and what ops its body calls -------

const DECL = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*(\w+)|^(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\(|function|\w+\s*=>)/;

export function declarations(text) {
  const ls = lines(text);
  const out = new Map();
  const starts = [];
  ls.forEach((l, i) => {
    const m = l.match(DECL);
    if (m) starts.push({ name: m[1] || m[2], i, exported: /^export\s/.test(l) });
    else if (/^(?:export\s+)?(?:class|const|let)\s/.test(l) || /^export\s/.test(l)) starts.push({ name: null, i });
  });
  starts.forEach((s, k) => {
    if (!s.name || out.has(s.name)) return;
    const next = starts[k + 1] ? starts[k + 1].i : ls.length;
    out.set(s.name, { line: s.i + 1, exported: s.exported, body: ls.slice(s.i, next).join('\n'), startIndex: s.i });
  });
  return out;
}

// Code with its quoted strings and comments blanked, so a word in a description is not a call.
const bare = (t) => t.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*/g, "''");

const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

// Ops a piece of code asks the bridge for. `base` is the line of text[0] in its file.
export function opsIn(text, base = 1) {
  const ops = [];
  const unresolved = [];
  for (const m of text.matchAll(/\bcall\(\s*(?:(['"])([\w.-]+)\1|([^,)\s][^,)]*))/g)) {
    const line = base + lineOf(text, m.index) - 1;
    if (m[2]) ops.push({ op: m[2], line });
    else unresolved.push({ expr: m[3].trim(), line });
  }
  const sub = [];
  for (const m of text.matchAll(/\btrackTask\(\s*\w+\s*,\s*\{\s*op:\s*(['"])([\w.-]+)\1/g)) {
    sub.push({ op: m[2], line: base + lineOf(text, m.index) - 1 });
  }
  return { ops, unresolved, sub };
}

function moduleCache(root) {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file)) {
      const text = read(root, join('src', file));
      cache.set(file, text == null ? null : { text, decls: declarations(text), imports: parseImports(text) });
    }
    return cache.get(file);
  };
}

// The src/ functions a tool block reaches (to depth 2) and the bridge calls inside them.
export function trace(root, tool, serverImports) {
  const mod = moduleCache(root);
  const functions = [];
  const seen = new Set();
  const ops = [];
  const unresolved = [];
  const sub = [];

  const visit = (file, name, depth) => {
    const key = `${file}:${name}`;
    if (seen.has(key) || depth > 2 || file === 'bridge.js') return; // bridge.js is the mailbox client, not a tool's own logic
    seen.add(key);
    const m = mod(file);
    const d = m?.decls.get(name);
    if (!d) return;
    functions.push({ name, file: `src/${file}`, line: d.line, exported: d.exported });
    const found = opsIn(d.body, d.line);
    for (const o of found.ops) ops.push({ ...o, file: `src/${file}`, via: name });
    for (const o of found.unresolved) unresolved.push({ ...o, file: `src/${file}`, via: name });
    for (const o of found.sub) sub.push({ ...o, file: `src/${file}`, via: name });
    for (const id of new Set(bare(d.body).match(/(?<![.\w])[A-Za-z_]\w*(?=\()/g) || [])) {
      if (id === name || id === 'call') continue; // call() is the bridge client itself, not a tool's own logic
      if (m.decls.has(id)) visit(file, id, depth + 1);
      else if (m.imports.has(id)) visit(m.imports.get(id).file, m.imports.get(id).name, depth + 1);
    }
  };

  const direct = opsIn(tool.block, tool.line);
  for (const o of direct.ops) ops.push({ ...o, file: SERVER, via: tool.name });
  for (const o of direct.unresolved) unresolved.push({ ...o, file: SERVER, via: tool.name });
  for (const o of direct.sub) sub.push({ ...o, file: SERVER, via: tool.name });
  for (const [id, ref] of serverImports) {
    if (new RegExp(`\\b${id}\\b`).test(bare(tool.block))) visit(ref.file, ref.name, 1);
  }
  const uniq = (xs, k) => [...new Map(xs.map((x) => [k(x), x])).values()];
  return {
    functions,
    ops: uniq(ops, (o) => `${o.op}@${o.file}:${o.line}`),
    unresolved: uniq(unresolved, (o) => `${o.file}:${o.line}`),
    sub: uniq(sub, (o) => `${o.op}@${o.file}:${o.line}`),
  };
}

// ---- the other ends: bridge cases, edit-task ops, test list, README --------------

export function bridgeCases(text) {
  const out = new Map();
  if (text) lines(text).forEach((l, i) => { const m = l.match(/^\s*case\s+["']([\w.-]+)["']\s*:/); if (m && !out.has(m[1])) out.set(m[1], i + 1); });
  return out;
}

export function taskOps(text) {
  const out = new Map();
  if (text) lines(text).forEach((l, i) => { const m = l.match(/^mtoOps\.(\w+)\s*=/); if (m && !out.has(m[1])) out.set(m[1], i + 1); });
  return out;
}

// Names inside the hard-coded expected list of the test that checks listTools.
export function testList(text) {
  const out = new Map();
  if (!text) return out;
  const ls = lines(text);
  const start = ls.findIndex((l) => /\bnames\b.*listTools\(\)|listTools\(\)/.test(l));
  if (start < 0) return out;
  let end = start;
  while (end < ls.length && !/\]\.sort\(\)\)|^\s*\]\)?;?\s*$/.test(ls[end])) end++;
  for (let i = start; i <= end; i++) for (const m of ls[i].matchAll(/'([\w]+)'/g)) if (!out.has(m[1])) out.set(m[1], i + 1);
  return out;
}

export function readmeRows(text, name) {
  if (!text) return [];
  const re = new RegExp('`' + name + '`');
  return lines(text).flatMap((l, i) => (l.startsWith('|') && re.test(l) ? [i + 1] : []));
}

function otherTests(root, name) {
  const dir = join(root, 'test');
  if (!existsSync(dir)) return [];
  const hits = [];
  const re = new RegExp(`\\b${name}\\b`);
  for (const f of readdirSync(dir).filter((x) => /\.test\.(js|mjs)$/.test(x)).sort()) {
    const ls = lines(readFileSync(join(dir, f), 'utf8'));
    const at = ls.findIndex((l) => re.test(l) && !/^\s*'[\w]+',/.test(l));
    if (at >= 0) hits.push({ file: `test/${f}`, line: at + 1 });
  }
  return hits;
}

// ---- assembling -----------------------------------------------------------------

export function load(root) {
  const src = read(root, SERVER);
  if (src == null) throw new Error(`no ${SERVER} under ${root}: run it in a studio-one-mcp checkout or pass --dir`);
  const imports = parseImports(src);
  const tools = parseTools(src);
  const cases = bridgeCases(read(root, BRIDGE));
  const tasks = taskOps(read(root, TASK_OPS));
  const list = testList(read(root, TEST_LIST));
  const readme = read(root, README);
  const entries = tools.map((t) => {
    const tr = trace(root, t, imports);
    return {
      name: t.name,
      server: { file: SERVER, line: t.line, endLine: t.endLine },
      block: t.block,
      functions: tr.functions,
      bridgeOps: tr.ops.map((o) => ({ op: o.op, call: `${o.file}:${o.line}`, case: cases.has(o.op) ? `${BRIDGE}:${cases.get(o.op)}` : null })),
      taskOps: tr.sub.map((o) => ({ op: o.op, call: `${o.file}:${o.line}`, case: tasks.has(o.op) ? `${TASK_OPS}:${tasks.get(o.op)}` : null })),
      unresolved: tr.unresolved.map((o) => ({ expr: o.expr, call: `${o.file}:${o.line}` })),
      testList: list.has(t.name) ? { file: TEST_LIST, line: list.get(t.name) } : null,
      otherTests: otherTests(root, t.name),
      readme: readmeRows(readme, t.name).map((line) => ({ file: README, line })),
    };
  });
  return { entries, cases, tasks };
}

export function select(entries, patterns) {
  const picked = [];
  const unknown = [];
  for (const p of patterns) {
    let hit = entries.filter((e) => e.name === p);
    if (!hit.length && /[*?]/.test(p)) {
      const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      hit = entries.filter((e) => re.test(e.name));
    }
    if (!hit.length) hit = entries.filter((e) => e.name.startsWith(p));
    if (!hit.length) unknown.push(p);
    for (const e of hit) if (!picked.includes(e)) picked.push(e);
  }
  return { picked, unknown };
}

const distance = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};

export function suggest(entries, word) {
  const w = word.replace(/\*/g, '');
  const scored = entries.map((e) => ({ name: e.name, score: e.name.includes(w) ? 0 : distance(e.name, w) }));
  return scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).slice(0, 5).map((s) => s.name);
}

export function opSearch(entries, cases, tasks, op) {
  const reaches = [];
  const maybe = [];
  for (const e of entries) {
    const via = [];
    for (const o of e.bridgeOps) if (o.op === op) via.push({ kind: 'bridge op', ...o });
    for (const o of e.taskOps) if (o.op === op) via.push({ kind: 'edit-task op (through trackTask)', ...o });
    if (via.length) reaches.push({ name: e.name, line: e.server.line, via });
    else if (e.unresolved.length) maybe.push({ name: e.name, line: e.server.line, unresolved: e.unresolved });
  }
  return {
    op,
    bridgeCase: cases.has(op) ? `${BRIDGE}:${cases.get(op)}` : null,
    taskCase: tasks.has(op) ? `${TASK_OPS}:${tasks.get(op)}` : null,
    reaches,
    unresolved: maybe,
  };
}

// ---- output ----------------------------------------------------------------------

const loc = (x) => (x ? `${x.file}:${x.line}` : null);

function printTool(e, brief, out) {
  out(`${e.name}`);
  out(`  definition  ${e.server.file}:${e.server.line}-${e.server.endLine}`);
  if (!brief) {
    e.block.split('\n').forEach((l, i) => out(`    ${String(e.server.line + i).padStart(5)}  ${l}`));
  }
  for (const f of e.functions) out(`  function    ${f.file}:${f.line}  ${f.name}${f.exported ? ' (exported)' : ''}`);
  for (const o of e.bridgeOps) out(`  bridge op   ${o.op}  called at ${o.call}  ->  ${o.case ? `case ${o.case}` : 'NO case in ' + BRIDGE}`);
  for (const o of e.taskOps) out(`  task op     ${o.op}  called at ${o.call}  ->  ${o.case ? o.case : 'NO op in ' + TASK_OPS}`);
  for (const o of e.unresolved) out(`  unresolved  call(${o.expr}) at ${o.call}: the op is not a literal`);
  if (!e.bridgeOps.length && !e.taskOps.length && !e.unresolved.length) out('  bridge op   none (reads or writes the song file)');
  out(`  test list   ${e.testList ? loc(e.testList) : `MISSING from the list in ${TEST_LIST}`}`);
  for (const t of e.otherTests) out(`  tests       ${loc(t)}`);
  out(`  README      ${e.readme.length ? e.readme.map(loc).join(', ') : `MISSING from ${README}`}`);
}

export function main(argv, { cwd = process.cwd(), out = (s) => console.log(s), err = (s) => console.error(s) } = {}) {
  const args = [];
  let brief = false;
  let json = false;
  let dir = cwd;
  let op = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--brief') brief = true;
    else if (a === '--json') json = true;
    else if (a === '--dir') dir = argv[++i];
    else if (a === '--op') op = argv[++i];
    else if (a === '-h' || a === '--help') { out(lines(readFileSync(fileURLToPath(import.meta.url), 'utf8')).slice(1, 11).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); return 0; }
    else if (a.startsWith('--')) { err(`b7e-tool: unknown option ${a}`); return 2; }
    else args.push(a);
  }
  let data;
  try {
    data = load(dir);
  } catch (e) {
    err(`b7e-tool: ${e.message}`);
    return 2;
  }
  const { entries, cases, tasks } = data;

  if (op) {
    const r = opSearch(entries, cases, tasks, op);
    if (!r.bridgeCase && !r.taskCase && !r.reaches.length) {
      err(`b7e-tool: no op named ${op} in ${BRIDGE} or ${TASK_OPS}`);
      const known = [...cases.keys(), ...tasks.keys()];
      err(`  did you mean: ${known.map((k) => ({ k, s: k.includes(op) ? 0 : distance(k, op) })).sort((a, b) => a.s - b.s).slice(0, 5).map((x) => x.k).join(', ')}`);
      return 1;
    }
    if (json) { out(JSON.stringify(r, null, 2)); return 0; }
    out(`op ${op}`);
    if (r.bridgeCase) out(`  bridge case ${r.bridgeCase}`);
    if (r.taskCase) out(`  edit-task op ${r.taskCase}`);
    if (!r.reaches.length) out('  no tool reaches it by a literal call');
    for (const t of r.reaches) {
      out(`  ${t.name}  ${SERVER}:${t.line}`);
      for (const v of t.via) out(`    ${v.kind}, called at ${v.call}`);
    }
    for (const t of r.unresolved) out(`  ${t.name}  ${SERVER}:${t.line}  UNRESOLVED: ${t.unresolved.map((u) => `call(${u.expr}) at ${u.call}`).join('; ')}`);
    return 0;
  }

  if (!args.length) {
    if (json) { out(JSON.stringify(entries.map(({ block, ...e }) => e), null, 2)); return 0; }
    for (const e of entries) out(`${e.server.file}:${e.server.line}  ${e.name}`);
    const gaps = entries.filter((e) => !e.testList || !e.readme.length);
    out(`${entries.length} tools`);
    for (const e of gaps) out(`  ${e.name}: missing from ${[!e.testList && 'the test list', !e.readme.length && 'README'].filter(Boolean).join(' and ')}`);
    return 0;
  }

  const { picked, unknown } = select(entries, args);
  if (unknown.length) {
    for (const u of unknown) err(`b7e-tool: no tool named ${u}\n  did you mean: ${suggest(entries, u).join(', ')}`);
    return 1;
  }
  if (json) { out(JSON.stringify(picked.map(({ block, ...e }) => (brief ? e : { ...e, block })), null, 2)); return 0; }
  picked.forEach((e, i) => { if (i) out(''); printTool(e, brief, out); });
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
