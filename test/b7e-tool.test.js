import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { main, load } from '../scripts/b7e-tool.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = (argv, dir = root) => {
  const out = [];
  const err = [];
  const code = main(argv, { cwd: dir, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
};

test('with no argument it lists exactly the tools the server returns from listTools', async () => {
  const home = mkdtempSync(join(tmpdir(), 'b7et-'));
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(root, 'src/server.js')],
      env: { ...process.env, STUDIO_ONE_SONGS: home, STUDIO_ONE_MCP_HOME: home },
    }),
  );
  try {
    const served = (await client.listTools()).tools.map((t) => t.name).sort();
    const r = run(['--json']);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.out).map((e) => e.name).sort(), served);
    const plain = run([]);
    const listed = plain.out.split('\n').filter((l) => /^src\/server\.js:\d+  /.test(l)).map((l) => l.split('  ')[1]);
    assert.deepEqual(listed.sort(), served);
  } finally {
    await client.close();
  }
});

test('live_save: block, bridge case, test-list entry and README row, each as file:line', () => {
  const r = run(['live_save']);
  assert.equal(r.code, 0);
  assert.match(r.out, /definition  src\/server\.js:\d+-\d+/);
  assert.match(r.out, /server\.tool\(/);
  assert.match(r.out, /bridge op   save  called at src\/server\.js:\d+  ->  case device\/StudioOneMCP\/BridgeCore\.js:\d+/);
  assert.match(r.out, /test list   test\/server\.test\.js:\d+/);
  assert.match(r.out, /README      README\.md:\d+/);
});

test('--op names the tools that reach it, and marks unresolved calls', () => {
  const r = run(['--op', 'trackTask']);
  assert.equal(r.code, 0);
  assert.match(r.out, /live_track_edit .*\n\s+bridge op, called at src\/tracks\.js:\d+/);
  assert.match(r.out, /UNRESOLVED: call\(op\)/);
  assert.match(run(['--op', 'markers']).out, /edit-task op device\/EditTasks\/package\/McpTrackOps\.js:\d+/);
  assert.equal(run(['--op', 'nosuchop']).code, 1);
});

test('globs, prefixes and several names; an unknown name exits 1 with suggestions', () => {
  const g = JSON.parse(run(['song_pattern*', '--json', '--brief']).out).map((e) => e.name);
  assert.deepEqual(g, ['song_patterns', 'song_pattern_edit']);
  assert.equal(JSON.parse(run(['live_save', 'live_undo', '--json']).out).length, 2);
  const bad = run(['live_svae']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /did you mean: .*live_save/);
});

test('a tool missing from the test list and the README is reported as missing from each', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b7et-co-'));
  cpSync(join(root, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(root, 'device'), join(dir, 'device'), { recursive: true });
  cpSync(join(root, 'test/server.test.js'), join(dir, 'test/server.test.js'), { recursive: true });
  cpSync(join(root, 'README.md'), join(dir, 'README.md'));
  const server = join(dir, 'src/server.js');
  writeFileSync(server, readFileSync(server, 'utf8') + "\nserver.tool(\n  'live_brand_new',\n  'New.',\n  {},\n  guard(() => call('save', {})),\n);\n");
  const r = run(['live_brand_new'], dir);
  assert.match(r.out, /test list   MISSING/);
  assert.match(r.out, /README      MISSING/);
  assert.match(run([], dir).out, /live_brand_new: missing from the test list and README/);
  assert.equal(load(dir).entries.length, load(root).entries.length + 1);
});

test('outside a studio-one-mcp checkout it says so and exits 2', () => {
  assert.equal(run([], tmpdir()).code, 2);
});
