// tools/s10p/bin/s10p-songs against a made-up Mac: a throwaway home folder reached
// through a fake `ssh` that hands its command string to a real `sh -c`, the way the
// Mac's login shell would. So the quoting is exercised for real — the song folder below
// has a space, an apostrophe and double quotes in its name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, symlinkSync, utimesSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openSongArchive } from '../src/song.js';
import { shq, pickSong, pickEntry, parseListing, parseSince, songRoots, DEFAULT_ROOTS } from '../tools/s10p/lib/macsongs.js';

const tool = fileURLToPath(new URL('../tools/s10p/bin/s10p-songs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/ccprobe.song', import.meta.url));
const PROBE_DIR = `2026-12-14 it's "probe"`;

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 's10p-'));
  const home = join(root, 'mac home');
  const songs = join(home, 'Documents/Studio One/Songs');
  const probe = join(songs, PROBE_DIR, 'ccprobe.song');
  const other = join(songs, 'Other Song', 'Other Song.song');
  const autosave = join(songs, 'Other Song', 'History', 'Other Song (Autosaved).song');
  for (const f of [probe, other, autosave]) {
    mkdirSync(join(f, '..'), { recursive: true });
    copyFileSync(fixture, f);
  }
  utimesSync(probe, new Date('2026-12-14T12:00:00Z'), new Date('2026-12-14T12:00:00Z'));
  utimesSync(other, new Date('2026-12-16T12:00:00Z'), new Date('2026-12-16T12:00:00Z'));
  // Studio Pro's folder is a link to a drive that is not mounted, as the real one was.
  mkdirSync(join(home, 'Documents/Studio Pro'), { recursive: true });
  symlinkSync(join(root, 'Volumes/Netac SSD/Songs'), join(home, 'Documents/Studio Pro/Songs'));

  const bin = join(root, 'bin');
  mkdirSync(bin);
  const ssh = join(bin, 'fake-ssh');
  writeFileSync(ssh, '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_SSH_LOG"\nfor a; do last=$a; done\nHOME="$FAKE_MAC_HOME" exec sh -c "$last"\n');
  const down = join(bin, 'down-ssh');
  writeFileSync(down, '#!/bin/sh\necho "ssh: connect to host testmac port 22: Connection refused" >&2\nexit 255\n');
  chmodSync(ssh, 0o755);
  chmodSync(down, 0o755);
  return { root, home, probe, other, ssh, down, log: join(root, 'ssh.log') };
}

function run(sb, args, extra = {}) {
  const env = { ...process.env, S10P_MAC: 'testmac', S10P_SSH: sb.ssh, FAKE_MAC_HOME: sb.home, FAKE_SSH_LOG: sb.log, ...extra };
  delete env.S10P_SONG_ROOTS;
  if (extra.S10P_SONG_ROOTS) env.S10P_SONG_ROOTS = extra.S10P_SONG_ROOTS;
  const r = spawnSync(process.execPath, [tool, ...args], { env, encoding: 'buffer' });
  return { code: r.status, out: r.stdout.toString('utf8'), raw: r.stdout, err: r.stderr.toString('utf8') };
}

test('list: newest first, full paths, autosaves left out, an unmounted root said out loud', () => {
  const sb = sandbox();
  const r = run(sb, ['list']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith(`  ${sb.other}`), lines[0]);
  assert.ok(lines[1].endsWith(`  ${sb.probe}`), lines[1]);
  assert.match(lines[1], /^\d{4}-\d\d-\d\d \d\d:\d\d +15K {2}/);
  assert.doesNotMatch(r.out, /Autosaved/);
  assert.match(r.err, /~\/Documents\/Studio Pro\/Songs links to .*Netac SSD.*not there/);
  // A missing default root (the probe folder here) is not worth a warning.
  assert.doesNotMatch(r.err, /studio-one-mcp-probe/);
  const argv = readFileSync(sb.log, 'utf8').split('\n');
  assert.ok(argv.includes('BatchMode=yes') && argv.includes('testmac'), argv.join(' '));
});

test('list --since and --json', () => {
  const sb = sandbox();
  const r = run(sb, ['list', '--since', '2026-12-15', '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.songs.map((s) => s.path), [sb.other]);
  assert.equal(j.songs[0].size, readFileSync(fixture).length);
  assert.equal(j.songs[0].mtime, '2026-12-16T12:00:00.000Z');
  assert.deepEqual(j.notMounted.map((d) => d.root), ['~/Documents/Studio Pro/Songs']);
  assert.equal(run(sb, ['list', '--since', 'last tuesday']).code, 2);
});

test('get <name> --entry prints the entry, byte for byte', () => {
  const sb = sandbox();
  const want = Buffer.from(openSongArchive(fixture).raw('Devices/audioiomanager.xml'));
  const r = run(sb, ['get', 'ccprobe', '--entry', 'Devices/audioiomanager.xml']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.raw.equals(want));
  assert.ok(r.err.includes(sb.probe), r.err);
  // A trailing part of the entry path is enough when it is unique.
  assert.ok(run(sb, ['get', 'ccprobe.song', '--entry', 'audioiomanager.xml']).raw.equals(want));
});

test('get <name> copies the song and prints where', () => {
  const sb = sandbox();
  const out = join(sb.root, 'local copies');
  const r = run(sb, ['get', 'other song', '--out', out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${join(out, 'Other Song.song')}\n`);
  assert.ok(readFileSync(join(out, 'Other Song.song')).equals(readFileSync(fixture)));
  // Without --out it lands in the temp directory.
  const t = run(sb, ['get', 'ccprobe'], { TMPDIR: sb.root });
  assert.equal(t.out, `${join(sb.root, 's10p-songs', 'ccprobe.song')}\n`);
});

test('get <path on the Mac> with spaces and quotes, absolute or ~/', () => {
  const sb = sandbox();
  const r = run(sb, ['get', sb.probe, '--entries']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.trim().split('\n'), openSongArchive(fixture).names);
  const tilde = run(sb, ['get', `~/Documents/Studio One/Songs/${PROBE_DIR}/ccprobe.song`, '--entry', 'Song/song.xml']);
  assert.equal(tilde.code, 0, tilde.err);
  // Raw bytes, as `unzip -p` gives them: the UTF-8 BOM Studio One writes is kept.
  assert.ok(tilde.raw.equals(Buffer.from(openSongArchive(fixture).raw('Song/song.xml'))));
  // History/ is only skipped when listing; a path straight to an autosave still works.
  assert.equal(run(sb, ['get', '~/Documents/Studio One/Songs/Other Song/History/Other Song (Autosaved).song', '--entries']).code, 0);
});

test('get: missing, ambiguous, and no such entry', () => {
  const sb = sandbox();
  const none = run(sb, ['get', 'nosuch']);
  assert.equal(none.code, 1);
  assert.match(none.err, /no song matching "nosuch"/);
  const two = run(sb, ['get', 'o']);
  assert.equal(two.code, 2);
  assert.ok(two.err.includes(sb.probe) && two.err.includes(sb.other), two.err);
  const entry = run(sb, ['get', 'ccprobe', '--entry', 'Devices/audioiomanger.xml']);
  assert.equal(entry.code, 1);
  assert.match(entry.err, /no entry .*--entries/);
  const gone = run(sb, ['get', '~/Documents/nope.song']);
  assert.equal(gone.code, 1);
  assert.match(gone.err, /no such file on the Mac/);
  assert.equal(run(sb, ['get']).code, 2);
  assert.equal(run(sb, ['frob']).code, 2);
});

test('--root and S10P_SONG_ROOTS replace the defaults; a missing named root is reported', () => {
  const sb = sandbox();
  const r = run(sb, ['list', '--root', `~/Documents/Studio One/Songs/${PROBE_DIR}`, '--root', '~/Elsewhere']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.trim().split('\n').map((l) => l.split('  ').pop()), [sb.probe]);
  assert.match(r.err, /~\/Elsewhere does not exist/);
  const e = run(sb, ['list'], { S10P_SONG_ROOTS: '~/Documents/Studio One/Songs/Other Song' });
  assert.deepEqual(e.out.trim().split('\n').map((l) => l.split('  ').pop()), [sb.other]);
});

test('an unreachable Mac exits 3 with one line saying why', () => {
  const sb = sandbox();
  const r = run(sb, ['list'], { S10P_SSH: sb.down });
  assert.equal(r.code, 3);
  assert.equal(r.err, 's10p-songs: cannot reach the Mac (testmac): ssh: connect to host testmac port 22: Connection refused\n');
  assert.equal(run(sb, ['get', 'ccprobe'], { S10P_SSH: join(sb.root, 'no-such-ssh') }).code, 3);
});

test('S10P_MAC=local runs the same scripts here, with no ssh', () => {
  const sb = sandbox();
  const r = run(sb, ['list'], { S10P_MAC: 'local', S10P_SSH: sb.down, HOME: sb.home });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim().split('\n').length, 2);
});

test('helpers: quoting, picking, parsing', () => {
  for (const s of [`it's "x" $HOME \`id\` \\ ;|&`, '', "''"]) {
    assert.equal(spawnSync('sh', ['-c', `printf %s ${shq(s)}`], { encoding: 'utf8' }).stdout, s);
  }
  const songs = [{ path: '/b/ccprobe.song', mtime: 2 }, { path: '/a/ccprobe.song', mtime: 1 }, { path: '/c/ccprobe two.song', mtime: 3 }];
  assert.deepEqual(pickSong(songs, 'CCPROBE').song.path, '/b/ccprobe.song');
  assert.equal(pickSong(songs, 'ccprobe').others.length, 1);
  assert.equal(pickSong(songs, 'two').song.path, '/c/ccprobe two.song');
  assert.equal(pickSong(songs, 'cc').ambiguous.length, 3);
  assert.equal(pickSong(songs, '/c/').song.path, '/c/ccprobe two.song');
  assert.ok(pickSong(songs, 'zzz').none);
  const names = ['Devices/audiomixer.xml', 'Song/song.xml', 'x/song.xml'];
  assert.equal(pickEntry(names, 'devices/AUDIOMIXER.xml').name, 'Devices/audiomixer.xml');
  assert.equal(pickEntry(names, 'audiomixer.xml').name, 'Devices/audiomixer.xml');
  assert.equal(pickEntry(names, 'song.xml').ambiguous.length, 2);
  assert.deepEqual(pickEntry(names, 'audiomix.xml').near, ['Devices/audiomixer.xml']);
  const l = parseListing('F 10 5 /x y/a.song\nF 20 6 /z.song\nF 20 6 /z.song\nD\t~/S\t/Volumes/X\nA\t~/T\njunk\n');
  assert.deepEqual(l.songs.map((s) => s.path), ['/z.song', '/x y/a.song']);
  assert.deepEqual(l.dangling, [{ root: '~/S', target: '/Volumes/X' }]);
  assert.deepEqual(l.absent, ['~/T']);
  assert.equal(parseSince('2d', 10 * 86400000), 8 * 86400000);
  assert.equal(parseSince('nonsense'), null);
  assert.deepEqual(songRoots([], {}).roots, [...DEFAULT_ROOTS]);
  assert.deepEqual(songRoots([], { S10P_SONG_ROOTS: '~/a:~/b' }), { roots: ['~/a', '~/b'], explicit: true });
});
