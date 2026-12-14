// Decoder for UBJSON (Universal Binary JSON), the format of a .song's
// Performances/*.musicx (instrument notes) and Envelopes/*.envelopex (automation).
// Big-endian numbers; object keys are length-prefixed strings without the 'S'.
export function decodeUbjson(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let i = 0;
  const int = (m) => {
    switch (m) {
      case 'i': return b.readInt8((i += 1) - 1);
      case 'U': return b.readUInt8((i += 1) - 1);
      case 'I': return b.readInt16BE((i += 2) - 2);
      case 'l': return b.readInt32BE((i += 4) - 4);
      case 'L': return Number(b.readBigInt64BE((i += 8) - 8));
      default: throw new Error(`ubjson: bad length marker ${m} at ${i - 1}`);
    }
  };
  const marker = () => String.fromCharCode(b[i++]);
  const str = () => { const n = int(marker()); const s = b.toString('utf8', i, i + n); i += n; return s; };
  const value = (m = marker()) => {
    switch (m) {
      case 'Z': return null;
      case 'T': return true;
      case 'F': return false;
      case 'i': case 'U': case 'I': case 'l': case 'L': return int(m);
      case 'd': return b.readFloatBE((i += 4) - 4);
      case 'D': return b.readDoubleBE((i += 8) - 8);
      case 'C': return String.fromCharCode(b[i++]);
      case 'S': case 'H': return str();
      case '[': { const a = []; while (b[i] !== 0x5d) { if (b[i] === 0x4e) { i++; continue; } a.push(value()); } i++; return a; }
      case '{': { const o = {}; while (b[i] !== 0x7d) { if (b[i] === 0x4e) { i++; continue; } const k = str(); o[k] = value(); } i++; return o; }
      case 'N': return value();
      default: throw new Error(`ubjson: unknown marker ${m} at ${i - 1}`);
    }
  };
  return value();
}

// Where each value sits in the bytes, so a writer can replace one value and keep
// every other byte as Studio One wrote it. For an object at `at`: its entries
// ({ key, keyStart, start, end }, end exclusive) and the offset of its closing
// '}'; for an array: its items ({ start, end }) and the offset of its ']'.
export function spansAt(buf, at = 0) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const lenAt = (i) => {
    const m = String.fromCharCode(b[i]);
    switch (m) {
      case 'i': return [b.readInt8(i + 1), i + 2];
      case 'U': return [b.readUInt8(i + 1), i + 2];
      case 'I': return [b.readInt16BE(i + 1), i + 3];
      case 'l': return [b.readInt32BE(i + 1), i + 5];
      case 'L': return [Number(b.readBigInt64BE(i + 1)), i + 9];
      default: throw new Error(`ubjson: bad length marker ${m} at ${i}`);
    }
  };
  const skipValue = (i) => {
    const m = String.fromCharCode(b[i]);
    const fixed = { Z: 1, T: 1, F: 1, i: 2, U: 2, I: 3, l: 5, L: 9, d: 5, D: 9, C: 2 }[m];
    if (fixed) return i + fixed;
    if (m === 'S' || m === 'H') { const [n, j] = lenAt(i + 1); return j + n; }
    if (m === '[' || m === '{') return spansAt(b, i).close + 1;
    if (m === 'N') return skipValue(i + 1);
    throw new Error(`ubjson: unknown marker ${m} at ${i}`);
  };
  const open = b[at];
  let i = at + 1;
  if (open === 0x7b) {
    const entries = [];
    while (b[i] !== 0x7d) {
      if (i >= b.length) throw new Error('ubjson: object runs past the end');
      if (b[i] === 0x4e) { i++; continue; }
      const keyStart = i;
      const [n, j] = lenAt(i);
      const key = b.toString('utf8', j, j + n);
      const start = j + n;
      const end = skipValue(start);
      entries.push({ key, keyStart, start, end });
      i = end;
    }
    return { kind: 'object', entries, close: i };
  }
  if (open === 0x5b) {
    const items = [];
    while (b[i] !== 0x5d) {
      if (i >= b.length) throw new Error('ubjson: array runs past the end');
      if (b[i] === 0x4e) { i++; continue; }
      const end = skipValue(i);
      items.push({ start: i, end });
      i = end;
    }
    return { kind: 'array', items, close: i };
  }
  throw new Error(`ubjson: no object or array at ${at}`);
}

// Encoder in Studio One's own style: object keys as int8-length strings, strings
// as 'S' + int8 length, integers in the smallest marker (i, then U for 128..255,
// as Studio One writes stepcount 128, then I, l), other numbers float64 ('D').
// Numbers under a key in `floatKeys` are always float64, even whole ones, as
// Studio One writes start, length, velocity and value (start 1 is D 1.0).
// A Buffer/Uint8Array value is taken as already-encoded bytes and kept as is.
export function encodeUbjson(v, { floatKeys = new Set() } = {}) {
  const parts = [];
  const push = (...bytes) => parts.push(Buffer.from(bytes));
  const len = (n) => {
    if (n <= 127) return push(0x69, n);
    if (n <= 255) return push(0x55, n);
    if (n <= 32767) { const x = Buffer.alloc(3); x[0] = 0x49; x.writeInt16BE(n, 1); return parts.push(x); }
    const x = Buffer.alloc(5); x[0] = 0x6c; x.writeInt32BE(n, 1); return parts.push(x);
  };
  const text = (s) => { const t = Buffer.from(s, 'utf8'); len(t.length); parts.push(t); };
  const float = (x) => { const d = Buffer.alloc(9); d[0] = 0x44; d.writeDoubleBE(x, 1); parts.push(d); };
  const val = (x, asFloat = false) => {
    if (x === null || x === undefined) return push(0x5a);
    if (typeof x === 'boolean') return push(x ? 0x54 : 0x46);
    if (typeof x === 'number') {
      if (asFloat || !Number.isInteger(x)) return float(x);
      if (x >= -128 && x <= 127) return push(0x69, x & 0xff);
      if (x >= 0 && x <= 255) return push(0x55, x);
      if (x >= -32768 && x <= 32767) { const d = Buffer.alloc(3); d[0] = 0x49; d.writeInt16BE(x, 1); return parts.push(d); }
      if (x >= -(2 ** 31) && x < 2 ** 31) { const d = Buffer.alloc(5); d[0] = 0x6c; d.writeInt32BE(x, 1); return parts.push(d); }
      return float(x);
    }
    if (typeof x === 'string') { push(0x53); return text(x); }
    if (x instanceof Uint8Array) return parts.push(Buffer.from(x));
    if (Array.isArray(x)) { push(0x5b); x.forEach((y) => val(y)); return push(0x5d); }
    push(0x7b);
    for (const [k, y] of Object.entries(x)) {
      if (y === undefined) continue;
      text(k);
      val(y, floatKeys.has(k));
    }
    return push(0x7d);
  };
  val(v);
  return Buffer.concat(parts);
}
