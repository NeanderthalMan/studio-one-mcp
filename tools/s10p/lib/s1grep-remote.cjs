// The half of s10p-s1-grep that runs ON THE MAC, next to Studio One's app bundle.
// tools/s10p/lib/s1grep.js reads this file and sends it to `node -` (over ssh, or locally
// on a Mac) with one argument, a JSON object. Only the hits come back, so a 300 MB bundle
// is searched where it is and nothing is copied until --extract asks for one file.
//
// It must stay one self-contained CommonJS file using nothing but node's own modules:
// the Mac has node but not this repository. It must also not contain a line that is only
// `S10P_S1GREP_EOF`, the heredoc terminator it is sent inside.
//
// stdout: the hits (search) or the raw bytes of the one file (extract). stderr: notes.
// Exit codes: 0 hits (or the file), 1 none, 2 bad request, 4 the bundle is not there.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const P = JSON.parse(process.argv[2]);

const out = (s) => process.stdout.write(s);
const note = (s) => process.stderr.write(`${s}\n`);
const die = (code, s) => {
  note(s);
  process.exit(code);
};

// ---- the bundle ----------------------------------------------------------------------

function findContents() {
  if (P.bundle) {
    for (const c of [path.join(P.bundle, 'Contents'), P.bundle]) if (fs.existsSync(path.join(c, 'Info.plist'))) return c;
    die(4, `no Studio One bundle at ${P.bundle} on the Mac (no Contents/Info.plist)`);
  }
  let apps = [];
  try {
    apps = fs.readdirSync('/Applications').filter((n) => /^Studio (One|Pro).*\.app$/.test(n));
  } catch {}
  apps.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!apps.length) die(4, 'no "Studio One*.app" or "Studio Pro*.app" in /Applications on the Mac (S10P_BUNDLE names another)');
  if (apps.length > 1) note(`s10p-s1-grep: several bundles (${apps.join(', ')}); using ${apps[apps.length - 1]}, name another with --bundle`);
  return path.join('/Applications', apps[apps.length - 1], 'Contents');
}

// ---- which part of the bundle a path belongs to --------------------------------------

function classOf(rel) {
  if (/(^|\/)sdk\//.test(rel)) return 'sdk';
  if (/^(MacOS|Frameworks|PlugIns)\//.test(rel)) return 'binaries';
  if (/^scripts\//.test(rel) || /^Extensions\/[^/]+\/scripts\//.test(rel)) return 'scripts';
  if (/^templates\//.test(rel)) return 'templates';
  return 'other';
}

// ---- archives ------------------------------------------------------------------------

const PACKAGE_MAGIC = Buffer.from('PACKAGEF');
const isPackage = (b) => b.length > 16 && b.subarray(0, 8).equals(PACKAGE_MAGIC);
const isZip = (b) => b.length > 22 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;

// A .package is the 8 bytes `PACKAGEF`, then each file as its own zlib stream laid end to
// end, then a table of contents and the same 8 bytes again. The table is a tree: `Root`,
// then `Fold` (a folder) and `File` records. A File record is `File`, a u32, its name in
// UTF-16LE ending in 00 00, nine bytes of date, then three u64s: where its stream starts,
// how long that stream is, and how long it is once inflated. A Fold is `Fold`, a u32, its
// name, then the u32 count of what is inside it.
function packageEntries(b) {
  const root = b.lastIndexOf(Buffer.concat([Buffer.from('Root'), Buffer.from([1, 0, 0, 0])]));
  if (root < 0) throw new Error('no table of contents');
  let p = root + 8;
  const u32 = () => {
    const v = b.readUInt32LE(p);
    p += 4;
    return v;
  };
  const u64 = () => {
    const v = Number(b.readBigUInt64LE(p));
    p += 8;
    return v;
  };
  const name = () => {
    let e = p;
    while (e + 1 < b.length && (b[e] !== 0 || b[e + 1] !== 0)) e += 2;
    const s = b.toString('utf16le', p, e);
    p = e + 2;
    return s;
  };
  const found = [];
  const walk = (dir, count) => {
    for (let i = 0; i < count; i++) {
      const tag = b.toString('latin1', p, p + 4);
      p += 4;
      u32();
      if (tag === 'File') {
        const n = name();
        p += 9;
        const offset = u64();
        const size = u64();
        const length = u64();
        found.push({ name: dir + n, offset, size, length });
      } else if (tag === 'Fold') {
        const n = name();
        walk(`${dir}${n}/`, u32());
      } else {
        throw new Error(`unknown record ${JSON.stringify(tag)} at ${p - 8}`);
      }
    }
  };
  walk('', u32());
  return found.map((e) => ({ name: e.name, get: () => zlib.inflateSync(b.subarray(e.offset, e.offset + e.size)) }));
}

function zipEntries(b) {
  let e = b.length - 22;
  while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('no end-of-central-directory record');
  const count = b.readUInt16LE(e + 10);
  let p = b.readUInt32LE(e + 16);
  const list = [];
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged central directory');
    const method = b.readUInt16LE(p + 10);
    const size = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    list.push({
      name,
      get: () => {
        const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
        const raw = b.subarray(start, start + size);
        return method === 0 ? raw : zlib.inflateRawSync(raw);
      },
    });
  }
  return list;
}

function entriesOf(b) {
  if (isPackage(b)) return packageEntries(b);
  if (isZip(b)) return zipEntries(b);
  return null;
}

// ---- looking inside ------------------------------------------------------------------

const re = P.pattern === undefined ? null : new RegExp(P.pattern, P.ignoreCase ? 'i' : '');
const WIDTH = P.width || 240;
const MAX = P.max || 200;
const stats = { files: 0, entries: 0, hits: 0, shown: 0, unreadable: 0 };

const clean = (s) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '.');
function shorten(line, at) {
  line = clean(line.replace(/\r$/, ''));
  if (line.length <= WIDTH) return line;
  // A minified line is one long string: keep the part around the match.
  const m = re && re.exec(line);
  const mid = m ? m.index : at || 0;
  const from = Math.max(0, Math.min(mid - Math.floor(WIDTH / 3), line.length - WIDTH));
  return `${from ? '…' : ''}${line.slice(from, from + WIDTH)}${from + WIDTH < line.length ? '…' : ''}`;
}

const looksText = (b) => !b.subarray(0, 8192).includes(0);

function emit(label, lineNo, sep, text) {
  out(`${label}:${lineNo}${sep} ${text}\n`);
}

function searchText(label, buf) {
  const text = buf.toString('utf8').replace(/^﻿/, '');
  const lines = text.split('\n');
  const hitLines = [];
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) hitLines.push(i);
  if (!hitLines.length) return;
  stats.hits += hitLines.length;
  const ctx = P.context || 0;
  let last = -1;
  const room = () => stats.shown < MAX;
  for (const h of hitLines) {
    if (!room()) break;
    const from = Math.max(h - ctx, last + 1);
    if (ctx && last >= 0 && from > last + 1) out('--\n');
    for (let i = from; i < h; i++) emit(label, i + 1, '-', shorten(lines[i]));
    emit(label, h + 1, ':', shorten(lines[h]));
    stats.shown++;
    for (let i = h + 1; i <= Math.min(h + ctx, lines.length - 1); i++) {
      if (hitLines.includes(i)) break;
      emit(label, i + 1, '-', shorten(lines[i]));
      last = i;
    }
    last = Math.max(last, h);
  }
  if (ctx) out('--\n');
}

// Printable runs of four or more characters, as `strings` finds them.
function searchBinary(label, buf) {
  const s = buf.toString('latin1');
  const run = /[\x20-\x7e\t]{4,}/g;
  let m;
  while ((m = run.exec(s))) {
    if (!re.test(m[0])) continue;
    stats.hits++;
    if (stats.shown >= MAX) continue;
    stats.shown++;
    // There are no lines in a binary: the offset is what a person can take to xxd.
    out(`${label}:@0x${m.index.toString(16)}: ${shorten(m[0], 0)}\n`);
  }
}

function scanBuffer(label, buf, cls, depth) {
  const kids = entriesOf(buf);
  if (kids) {
    for (const k of kids) {
      stats.entries++;
      let data;
      try {
        data = k.get();
      } catch (e) {
        stats.unreadable++;
        note(`s10p-s1-grep: ${label}!${k.name}: ${e.message}`);
        continue;
      }
      scanBuffer(`${label}!${k.name}`, data, cls, depth + 1);
    }
    return;
  }
  if (looksText(buf)) searchText(label, buf);
  else if (cls === 'binaries') searchBinary(label, buf);
}

function* walk(dir, base) {
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const n of names) {
    const full = path.join(dir, n);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) yield* walk(full, base);
    else if (st.isFile()) yield { full, rel: path.relative(base, full), size: st.size };
  }
}

// ---- the two requests ----------------------------------------------------------------

const contents = findContents();

function resolveUnder(rel) {
  const full = path.resolve(contents, rel);
  if (full !== contents && !full.startsWith(contents + path.sep)) die(2, `${rel}: outside the bundle`);
  return full;
}

function extract() {
  const [rel, ...inner] = P.extract.split('!');
  const full = resolveUnder(rel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) die(1, `${rel}: no such file in the bundle`);
  let data = fs.readFileSync(full);
  let where = rel;
  for (const want of inner) {
    const kids = entriesOf(data);
    if (!kids) die(1, `${where} is not a .package or zip archive`);
    const lower = want.toLowerCase();
    let hit = kids.filter((k) => k.name === want);
    if (!hit.length) hit = kids.filter((k) => k.name.toLowerCase() === lower);
    if (!hit.length) hit = kids.filter((k) => k.name.toLowerCase().endsWith(`/${lower}`));
    if (hit.length > 1) die(1, `${where}: "${want}" matches several entries:\n  ${hit.map((k) => k.name).join('\n  ')}`);
    if (!hit.length) {
      die(1, `${where}: no entry "${want}". It holds:\n  ${kids.map((k) => k.name).join('\n  ')}`);
    }
    data = hit[0].get();
    where += `!${hit[0].name}`;
  }
  note(`s10p-s1-grep: ${where}`);
  out(data);
}

function search() {
  const want = new Set(P.scopes);
  const files = [];
  for (const f of walk(contents, contents)) {
    if (f.rel === '.DS_Store' || f.rel.startsWith('_CodeSignature/')) continue;
    const cls = classOf(f.rel);
    if (want.has('all') || want.has(cls)) files.push({ ...f, cls });
  }
  for (const f of files) {
    stats.files++;
    let buf;
    try {
      buf = fs.readFileSync(f.full);
    } catch {
      stats.unreadable++;
      continue;
    }
    try {
      scanBuffer(f.rel, buf, f.cls, 0);
    } catch (e) {
      stats.unreadable++;
      note(`s10p-s1-grep: ${f.rel}: ${e.message}`);
    }
  }
  const more = stats.hits - stats.shown;
  note(
    `s10p-s1-grep: ${stats.hits} hit${stats.hits === 1 ? '' : 's'} in ${stats.files} files and ${stats.entries} archive entries (${P.scopes.join(',')}) under ${contents}` +
      (more > 0 ? `; ${more} more not shown — narrow with --in, or raise --max` : ''),
  );
  process.exitCode = stats.hits ? 0 : 1;
}

if (P.extract !== undefined) extract();
else if (re) search();
else die(2, 'nothing to do');
