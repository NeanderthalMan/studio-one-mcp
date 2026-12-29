// tools/s10p/bin/s10p-tests against a throwaway git repo with a `main` and a branch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseTap, classify } from '../tools/s10p/lib/gatetests.js';

const tool = fileURLToPath(new URL('../tools/s10p/bin/s10p-tests', import.meta.url));
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
const spec = (name, ok) => `import { test } from 'node:test';\ntest(${JSON.stringify(name)}, () => { if (!${ok}) throw new Error('boom'); });\n`;

function repo(mainTests) {
  const dir = mkdtempSync(join(tmpdir(), 's10p-tests-'));
  git(dir, 'init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  for (const [f, src] of Object.entries(mainTests)) writeFileSync(join(dir, 'test', f), src);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-qb', 'work');
  return dir;
}
const run = (dir, ...extra) => spawnSync(process.execPath, [tool, '--dir', dir, '--json', ...extra], { encoding: 'utf8' });

test('parseTap reads totals and de-duplicates failing names, subtests included', () => {
  const tap = 'not ok 1 - outer\n    not ok 1 - inner\nnot ok 2 - outer\n# tests 5\n# pass 3\n# fail 2\n';
  assert.deepEqual(parseTap(tap), { pass: 3, fail: 2, tests: 5, failing: ['outer', 'inner'] });
});

test('classify: machine list and base failures are already failing, the rest are new', () => {
  const got = classify(['a port that does not exist gives setup instructions', 'old', 'fresh'], ['old']);
  assert.deepEqual(got.map((r) => r.status), ['already failing', 'already failing', 'new']);
});

test('a clean change exits 0', () => {
  const dir = repo({ 'a.test.js': spec('fine', true) });
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).new, 0);
});

test('a test broken on purpose exits 1 and is named as new', () => {
  const dir = repo({ 'a.test.js': spec('fine', true) });
  writeFileSync(join(dir, 'test', 'b.test.js'), spec('broken here', false));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'break');
  const r = run(dir);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).failing, [{ name: 'broken here', status: 'new', via: null }]);
});

test('a test that already fails at the merge base exits 0 and is not new', () => {
  const dir = repo({ 'a.test.js': spec('fine', true), 'b.test.js': spec('red on main', false) });
  writeFileSync(join(dir, 'test', 'c.test.js'), spec('added', true));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'more');
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.failing[0].status, 'already failing');
  assert.equal(out.failing[0].via, 'fails at the merge base');
});

test('a bad flag exits 2', () => {
  assert.equal(spawnSync(process.execPath, [tool, '--nope'], { encoding: 'utf8' }).status, 2);
});
