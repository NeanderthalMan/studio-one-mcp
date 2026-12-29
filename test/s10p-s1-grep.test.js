// tools/s10p/bin/s10p-s1-grep against a made-up Studio One bundle: a throwaway folder
// reached through a fake `ssh` that hands its command to a real `sh -c`, as the Mac's
// login shell would, so the search script really is sent over stdin and run by node.
// The .package files are written here in the format the real ones have (PACKAGEF, zlib
// streams end to end, a table of contents); the real ones are PreSonus's and not kept.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';
import { parseScopes, DEFAULT_SCOPES } from '../tools/s10p/lib/s1grep.js';

const tool = fileURLToPath(new URL('../tools/s10p/bin/s10p-s1-grep', import.meta.url));

const utf16z = (s) => Buffer.concat([Buffer.from(s, 'utf16le'), Buffer.alloc(2)]);
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

// files: [{ name: 'a.js' | 'skin/skin.xml', text }]  — one level of folder is enough.
function makePackage(files) {
  const parts = [Buffer.from('PACKAGEF')];
  let at = 8;
  const recs = files.map((f) => {
    const raw = Buffer.from(f.text);
    const z = deflateSync(raw);
    parts.push(z);
    const r = { ...f, offset: at, size: z.length, length: raw.length };
    at += z.length;
    return r;
  });
  const file = (r, leaf) =>
    Buffer.concat([Buffer.from('File'), u32(2), utf16z(leaf), Buffer.from([0xe6, 7, 4, 1, 15, 57, 32, 0, 0]), u64(r.offset), u64(r.size), u64(r.length)]);
  const top = [];
  const folders = new Map();
  for (const r of recs) {
    const slash = r.name.indexOf('/');
    if (slash < 0) top.push(file(r, r.name));
    else {
      const dir = r.name.slice(0, slash);
      if (!folders.has(dir)) folders.set(dir, []);
      folders.get(dir).push(file(r, r.name.slice(slash + 1)));
    }
  }
  const tree = [...top];
  for (const [dir, kids] of folders) tree.push(Buffer.concat([Buffer.from('Fold'), u32(0), utf16z(dir), u32(kids.length), ...kids]));
  parts.push(Buffer.from('Root'), u32(1), u32(tree.length), ...tree, Buffer.alloc(40), Buffer.from('PACKAGEF'));
  return Buffer.concat(parts);
}

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 's10p-s1g-'));
  const bundle = join(root, 'Applications', 'Studio One 9.app');
  const c = join(bundle, 'Contents');
  const put = (rel, data) => {
    const p = join(c, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, data);
  };
  put('Info.plist', '<plist/>');
  put(
    'scripts/audioedit.package',
    makePackage([
      { name: 'classfactory.xml', text: '<ClassFactory/>\n' },
      { name: 'Insert FX.js', text: 'function f ()\n{\n\tlet a = 1;\n\tpartFunctions.addNoteFX (track, false);\n\tlet b = 2;\n}\n' },
      { name: 'skin/skin.xml', text: '<Skin>\n\t<Resources/>\n</Skin>\n' },
    ]),
  );
  put('Extensions/macros/scripts/macros.package', zipSync({ 'ccapp.js': strToU8('Host.addNoteFX_in_zip();\n') }));
  put('PlugIns/musicdevices.bundle/Contents/Resources/sdk/controlsurfacecomponent.js', 'class HostUtils {\n  static focusWorkspaceFrame(name) {}\n}\nconst kZone = 1;\n');
  put(
    'templates/House Techno.data',
    zipSync({ 'Song/song.xml': strToU8('<Song>\n<PatternStep pitch="60"/>\n</Song>\n'), 'metainfo.xml': strToU8('<meta/>') }),
  );
  put('templates/House Techno.songtemplate', '<template name="House Techno"/>\n');
  put('MacOS/studioapp', Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]), Buffer.from('\0\0junk\0PacketEditFunctions\0\0')]));
  put('Frameworks/lib.dylib', Buffer.concat([Buffer.alloc(16), Buffer.from('ab\0focusWorkspaceFrame_symbol\0')]));
  put('Resources/weird.bin', Buffer.concat([Buffer.alloc(16), Buffer.from('focusWorkspaceFrame in Resources')]));

  const bin = join(root, 'bin');
  mkdirSync(bin);
  const ssh = join(bin, 'fake-ssh');
  writeFileSync(ssh, '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_SSH_LOG"\nfor a; do last=$a; done\nexec sh -c "$last"\n');
  const down = join(bin, 'down-ssh');
  writeFileSync(down, '#!/bin/sh\necho "ssh: connect to host testmac port 22: Connection refused" >&2\nexit 255\n');
  chmodSync(ssh, 0o755);
  chmodSync(down, 0o755);
  return { root, bundle, ssh, down, log: join(root, 'ssh.log') };
}

function run(sb, args, extra = {}) {
  const env = {
    ...process.env,
    S10P_MAC: 'testmac',
    S10P_SSH: sb.ssh,
    S10P_MAC_NODE: process.execPath,
    S10P_BUNDLE: sb.bundle,
    FAKE_SSH_LOG: sb.log,
    ...extra,
  };
  const r = spawnSync(process.execPath, [tool, ...args], { env, encoding: 'buffer' });
  return { code: r.status, out: r.stdout.toString('utf8'), err: r.stderr.toString('utf8') };
}

test('a name in the SDK is found with its line, in one call', () => {
  const sb = sandbox();
  const r = run(sb, ['focusWorkspaceFrame']);
  assert.equal(r.code, 0, r.err);
  // Resources/weird.bin and Frameworks/lib.dylib mention it too; neither is text, and the
  // dylib is a binary, so a plain search does not show them.
  assert.equal(r.out, 'PlugIns/musicdevices.bundle/Contents/Resources/sdk/controlsurfacecomponent.js:2:   static focusWorkspaceFrame(name) {}\n');
  assert.match(r.err, /1 hit in/);
});

test('a name inside a .package is found as <path>!<entry>, whatever the entry is inside', () => {
  const sb = sandbox();
  const r = run(sb, ['addNoteFX', '--in', 'scripts']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n').sort();
  assert.deepEqual(lines, [
    'Extensions/macros/scripts/macros.package!ccapp.js:1: Host.addNoteFX_in_zip();',
    'scripts/audioedit.package!Insert FX.js:4: \tpartFunctions.addNoteFX (track, false);',
  ]);
});

test('a folder inside a .package keeps its path', () => {
  const sb = sandbox();
  const r = run(sb, ['Resources', '--in', 'scripts']);
  assert.equal(r.out, 'scripts/audioedit.package!skin/skin.xml:2: \t<Resources/>\n');
});

test('--in templates reaches the entries of a .data archive, and the loose files beside it', () => {
  const sb = sandbox();
  const r = run(sb, ['PatternStep|House Techno', '--in', 'templates']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.trim().split('\n').sort(), [
    'templates/House Techno.data!Song/song.xml:2: <PatternStep pitch="60"/>',
    'templates/House Techno.songtemplate:1: <template name="House Techno"/>',
  ]);
});

test('--context N prints neighbours with a dash, and a rule between groups', () => {
  const sb = sandbox();
  const r = run(sb, ['addNoteFX \\(', '--in', 'scripts', '--context', '1']);
  const p = 'scripts/audioedit.package!Insert FX.js';
  assert.equal(r.out, `${p}:3- \tlet a = 1;\n${p}:4: \tpartFunctions.addNoteFX (track, false);\n${p}:5- \tlet b = 2;\n--\n`);
});

test('binaries are searched by name, and report the string at its offset', () => {
  const sb = sandbox();
  const none = run(sb, ['PacketEditFunctions']);
  assert.equal(none.code, 1);
  assert.equal(none.out, '');
  const r = run(sb, ['Functions$', '--in', 'binaries']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^MacOS\/studioapp:@0x[0-9a-f]+: PacketEditFunctions\n$/);
  const all = run(sb, ['focusWorkspaceFrame', '--in', 'all']);
  assert.match(all.out, /^Frameworks\/lib\.dylib:@0x[0-9a-f]+: focusWorkspaceFrame_symbol$/m);
});

test('-i, --max and no hits', () => {
  const sb = sandbox();
  assert.equal(run(sb, ['HOSTUTILS', '--in', 'sdk']).code, 1);
  assert.equal(run(sb, ['HOSTUTILS', '--in', 'sdk', '-i']).code, 0);
  const capped = run(sb, ['.', '--in', 'templates', '--max', '1']);
  assert.equal(capped.out.trim().split('\n').length, 1);
  assert.match(capped.err, /more not shown/);
});

test('--extract writes one entry of a .package, or a loose file, and prints where', () => {
  const sb = sandbox();
  const out = join(sb.root, 'got');
  const r = run(sb, ['--extract', 'scripts/audioedit.package!Insert FX.js', '--out', out]);
  assert.equal(r.code, 0, r.err);
  const file = r.out.trim();
  assert.equal(file, join(out, 'scripts__audioedit.package__Insert FX.js'));
  assert.match(readFileSync(file, 'utf8'), /partFunctions\.addNoteFX/);
  const loose = run(sb, ['--extract', 'templates/House Techno.data!Song/song.xml', '--out', out]);
  assert.match(readFileSync(loose.out.trim(), 'utf8'), /PatternStep/);
  const tail = run(sb, ['--extract', 'scripts/audioedit.package!skin.xml', '--out', out]);
  assert.equal(tail.code, 0, tail.err);
});

test('--extract of something that is not there says what is, and exits 1', () => {
  const sb = sandbox();
  const out = join(sb.root, 'got');
  const r = run(sb, ['--extract', 'scripts/audioedit.package!nope.js', '--out', out]);
  assert.equal(r.code, 1);
  assert.match(r.err, /no entry "nope\.js"[\s\S]*Insert FX\.js[\s\S]*skin\/skin\.xml/);
  assert.equal(existsSync(out), false);
  const gone = run(sb, ['--extract', 'scripts/missing.package', '--out', out]);
  assert.equal(gone.code, 1);
  const up = run(sb, ['--extract', '../../etc/passwd', '--out', out]);
  assert.equal(up.code, 2);
  assert.match(up.err, /outside the bundle/);
});

test('usage mistakes exit 2; a Mac that cannot be reached exits 3; no bundle exits 4', () => {
  const sb = sandbox();
  assert.equal(run(sb, []).code, 2);
  assert.equal(run(sb, ['a', 'b']).code, 2);
  assert.equal(run(sb, ['x', '--in', 'sdks']).code, 2);
  assert.match(run(sb, ['x', '--in', 'sdks']).err, /want scripts, sdk/);
  assert.equal(run(sb, ['(']).code, 2);
  assert.equal(run(sb, ['x', '--context', 'two']).code, 2);
  const down = run(sb, ['x'], { S10P_SSH: sb.down });
  assert.equal(down.code, 3);
  assert.match(down.err, /cannot reach the Mac \(testmac\)/);
  const nobundle = run(sb, ['x'], { S10P_BUNDLE: join(sb.root, 'nowhere.app') });
  assert.equal(nobundle.code, 4);
  assert.match(nobundle.err, /no Studio One bundle at/);
});

test('the bundle path and pattern cross ssh as one quoted argument, not through a shell', () => {
  const sb = sandbox();
  run(sb, ["it's $(touch pwned) `x`"], { S10P_BUNDLE: sb.bundle });
  const sent = readFileSync(sb.log, 'utf8');
  assert.match(sent, /sh -s -- '/);
  assert.equal(existsSync(join(sb.root, 'pwned')), false);
});

test('parseScopes: default is everything a person reads, binaries only by name', () => {
  assert.deepEqual(parseScopes(undefined).scopes, [...DEFAULT_SCOPES]);
  assert.ok(!DEFAULT_SCOPES.includes('binaries'));
  assert.deepEqual(parseScopes('sdk, scripts').scopes, ['sdk', 'scripts']);
  assert.equal(parseScopes('sdk,bogus').bad, 'bogus');
  assert.ok(parseScopes('').bad !== undefined);
});
