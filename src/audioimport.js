// Put an audio file (or a WAV/AIFF loop from the Browser, Musicloops or a sound
// set) on an audio track at a song position (so-ooa.2).
//
// Studio One 5.5.2 gives scripts no way to do this (so-ooa.1): Song/Import File
// takes no arguments and always opens a dialog, and nothing in AudioFunctions or
// MusicPartFunctions takes a file. So this edits the saved song:
//  - Song/mediapool.xml gets an <AudioClip> in the "Audio" folder, with the file's
//    URL and its format (frameCount, sampleRate, numChannels, bitDepth), read from
//    the file's own header. A clip already in the pool for the same file is reused.
//    The URL is the plain path, not percent-encoded, and the clip's tempoMap is
//    empty, which is how Studio One saves a clip whose tempo it does not know.
//  - Song/song.xml gets an <AudioEvent clipID start length name> on the track (in
//    its active take when it has takes). start is in quarter-note beats. length is
//    the file's duration in seconds, which timeFormat="0" says. Studio One also
//    takes a length in beats for such a clip, but turns it into seconds at 120 bpm
//    whatever the song's tempo is: 4.1 s at 90 bpm came out as 3.075 s (so-ooa.6).
//    A clip already in the pool with a file tempo is the other case: its audio is
//    stretched, and its events are sized in the clip's own beats (timeFormat="2").
// For the open song the edit runs inside the live_reload_song pass (reload.js).
// A new track is made live through the bridge first (Track/Add Audio Track), since
// a track needs a mixer channel only Studio One makes, then saved with the song.
//
// .audioloop (a packed loop) and .musicloop (notes) are refused: the first would
// have to be unpacked into a WAV first, the second goes through live_add_notes.
import { openSync, readSync, closeSync, fstatSync, existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Archive } from './instruments.js';
import { backupPath, liveEditSong } from './reload.js';
import { readSong, songFileUrl } from './song.js';
import { trackEdit } from './tracks.js';

const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unesc(m[1]) : undefined;
};
const guid = () => `{${randomUUID().toUpperCase()}}`;

// ---- the file ---------------------------------------------------------------------

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  const n = readSync(fd, b, 0, len, pos);
  return b.subarray(0, n);
}

// IEEE 754 80-bit extended (AIFF's sample rate).
function extended80(b) {
  const exp = ((b[0] & 0x7f) << 8) | b[1];
  const hi = b.readUInt32BE(2);
  const lo = b.readUInt32BE(6);
  if (!exp && !hi && !lo) return 0;
  return (b[0] & 0x80 ? -1 : 1) * (hi * 2 ** (exp - 16383 - 31) + lo * 2 ** (exp - 16383 - 63));
}

// { frameCount, sampleRate, numChannels, bitDepth } from a WAV or AIFF header.
// Only the chunk headers are read, never the audio.
export function audioFileInfo(path) {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const head = readAt(fd, 0, 12);
    const id = head.toString('latin1', 0, 4);
    const form = head.toString('latin1', 8, 12);
    if (id === 'RIFF' && form === 'WAVE') {
      let fmt = null;
      for (let pos = 12; pos + 8 <= size; ) {
        const h = readAt(fd, pos, 8);
        const cid = h.toString('latin1', 0, 4);
        const len = h.readUInt32LE(4);
        if (cid === 'fmt ') {
          const f = readAt(fd, pos + 8, 16);
          fmt = { numChannels: f.readUInt16LE(2), sampleRate: f.readUInt32LE(4), blockAlign: f.readUInt16LE(12), bitDepth: f.readUInt16LE(14) };
        } else if (cid === 'data') {
          if (!fmt || !fmt.blockAlign) throw new Error(`${path}: WAV data before its fmt chunk`);
          // A data chunk the writer never closed says 0 or 0xFFFFFFFF: take the rest of the file.
          const bytes = len === 0 || len === 0xffffffff || pos + 8 + len > size ? size - pos - 8 : len;
          const { blockAlign, ...rest } = fmt;
          return { format: 'wav', frameCount: Math.floor(bytes / blockAlign), ...rest };
        }
        pos += 8 + len + (len & 1);
      }
      throw new Error(`${path}: no audio data in this WAV`);
    }
    if (id === 'FORM' && (form === 'AIFF' || form === 'AIFC')) {
      for (let pos = 12; pos + 8 <= size; ) {
        const h = readAt(fd, pos, 8);
        const len = h.readUInt32BE(4);
        if (h.toString('latin1', 0, 4) === 'COMM') {
          const c = readAt(fd, pos + 8, 18);
          return { format: form.toLowerCase(), numChannels: c.readUInt16BE(0), frameCount: c.readUInt32BE(2), bitDepth: c.readUInt16BE(6), sampleRate: Math.round(extended80(c.subarray(8, 18))) };
        }
        pos += 8 + len + (len & 1);
      }
      throw new Error(`${path}: no COMM chunk in this AIFF`);
    }
    if (id === 'RF64') throw new Error(`${path}: RF64 (WAV over 4 GB) is not supported`);
    throw new Error(`${path}: not a WAV or AIFF file`);
  } finally {
    closeSync(fd);
  }
}

// The file to import, as an absolute path that exists and that we can read.
export function resolveAudioFile(file) {
  if (!file || typeof file !== 'string') throw new Error('file: the path of a WAV or AIFF file');
  let p = file.startsWith('file:') ? fileURLToPath(file) : file;
  if (p === '~' || p.startsWith('~/')) p = homedir() + p.slice(1);
  if (!isAbsolute(p)) throw new Error(`file must be an absolute path, not ${JSON.stringify(file)}`);
  p = resolve(p);
  const ext = extname(p).toLowerCase();
  if (ext === '.audioloop') {
    throw new Error(`${basename(p)} is a packed Studio One audio loop; its audio has to be taken out of it as a WAV first (Studio One does that when you drag it in from the Browser). WAV and AIFF loops import as they are`);
  }
  if (ext === '.musicloop') throw new Error(`${basename(p)} is a Studio One music loop (notes and an instrument, not audio); put its notes on an instrument track with live_add_notes instead`);
  if (!existsSync(p)) throw new Error(`no such file: ${p}`);
  return { path: p, info: audioFileInfo(p) };
}

// ---- the song ---------------------------------------------------------------------

// Every <MediaTrack> in song.xml with where it is in the text.
export function mediaTracks(xml) {
  const out = [];
  const re = /<MediaTrack\b[^>]*?(\/?)>/g;
  for (let m; (m = re.exec(xml)); ) {
    const open = m[0];
    const end = m[1] ? re.lastIndex : xml.indexOf('</MediaTrack>', re.lastIndex) + '</MediaTrack>'.length;
    out.push({ start: m.index, openEnd: re.lastIndex, end, selfClosing: !!m[1], open, name: attr(open, 'name') ?? '', mediaType: attr(open, 'mediaType') });
  }
  return out;
}

export function pickTrack(tracks, name) {
  let hits = tracks.filter((t) => t.name === name);
  if (!hits.length) hits = tracks.filter((t) => t.name.toLowerCase() === String(name).toLowerCase());
  if (hits.length > 1) throw new Error(`track name is ambiguous: ${name}`);
  return hits[0] || null;
}

// Index just past the </List> that closes the <List …> opening at `from`.
function listEnd(xml, from) {
  const re = /<List\b[^>]*?(\/?)>|<\/List>/g;
  re.lastIndex = from;
  let depth = 0;
  for (let m; (m = re.exec(xml)); ) {
    if (m[0] === '</List>') {
      if (--depth === 0) return m.index;
    } else if (!m[1]) depth++;
    else if (depth === 0) return -1; // self-closing at the top
  }
  throw new Error('unbalanced <List> in Song/song.xml');
}

// Insert `event` into the track's events (its active take's when it has takes).
export function insertEvent(xml, track, event) {
  if (track.selfClosing) {
    const open = track.open.replace(/\s*\/>$/, '>');
    return xml.slice(0, track.start) + `${open}<List x:id="Events">${event}</List></MediaTrack>` + xml.slice(track.end);
  }
  const body = xml.slice(track.openEnd, track.end);
  let at = track.openEnd;
  const layers = /<List x:id="Layers"[^>]*>/.exec(body);
  if (layers) {
    const active = attr(track.open, 'activeLayer') ?? '0';
    const layer = new RegExp(`<Attributes\\b[^>]*\\sid="${active}"[^>]*>`).exec(body.slice(layers.index));
    if (!layer) throw new Error(`${track.name}: its active take (${active}) is not in the song`);
    at += layers.index + layer.index + layer[0].length;
  }
  const rest = xml.slice(at, track.end);
  const ev = /<List x:id="Events"\s*(\/?)>/.exec(rest);
  if (!ev) {
    // A track with no events yet: give it an Events list just before it closes.
    const close = track.end - '</MediaTrack>'.length;
    return xml.slice(0, close) + `<List x:id="Events">${event}</List>` + xml.slice(close);
  }
  const evStart = at + ev.index;
  if (ev[1]) return xml.slice(0, evStart) + `<List x:id="Events">${event}</List>` + xml.slice(evStart + ev[0].length);
  const close = listEnd(xml, evStart);
  return xml.slice(0, close) + event + xml.slice(close);
}

// Add the clip to the pool's "Audio" folder (made if missing), or reuse the one
// already there for the same file. Returns { xml, clipId, reused }.
function addClip(pool, url, info, name) {
  for (const m of pool.matchAll(/<AudioClip\b[^>]*>[\s\S]*?<\/AudioClip>/g)) {
    const u = /<Url x:id="path"[^>]*\surl="([^"]*)"/.exec(m[0]);
    if (!u) continue;
    if (unesc(u[1]) !== url) continue;
    const open = m[0].slice(0, m[0].indexOf('>') + 1);
    const uses = Number(attr(open, 'useCount') ?? 1) + 1;
    const newOpen = /\suseCount="/.test(open) ? open.replace(/\suseCount="[^"]*"/, ` useCount="${uses}"`) : open.replace(/>$/, ` useCount="${uses}">`);
    const tempos = [...m[0].matchAll(/<AudioTempoMapSegment\b[^>]*>/g)].map((x) => Number(attr(x[0], 'tempo')));
    return { xml: pool.slice(0, m.index) + newOpen + pool.slice(m.index + open.length), clipId: attr(open, 'mediaID'), reused: true, tempos };
  }
  const clipId = guid();
  const clip =
    `<AudioClip mediaID="${clipId}" name="${esc(name)}" useCount="1">` +
    `<Url x:id="path" type="1" url="${esc(url)}"/>` +
    '<AudioTempoMap x:id="tempoMap" tempoApproved="1"/>' +
    `<Attributes x:id="format" frameCount="${info.frameCount}" sampleRate="${info.sampleRate}" numChannels="${info.numChannels}" bitDepth="${info.bitDepth}"/>` +
    '</AudioClip>';
  const folder = /<MediaFolder\b[^>]*\sname="Audio"[^>]*>/.exec(pool);
  if (folder) {
    const at = folder.index + folder[0].length;
    return { xml: pool.slice(0, at) + clip + pool.slice(at), clipId, reused: false };
  }
  const root = /<Attributes x:id="rootFolder"[^>]*>/.exec(pool);
  if (!root) throw new Error('Song/mediapool.xml has no rootFolder');
  const at = root.index + root[0].length;
  return { xml: pool.slice(0, at) + `<MediaFolder name="Audio">${clip}</MediaFolder>` + pool.slice(at), clipId, reused: false };
}

const asText = (zip, name) => {
  const t = zip.text(name);
  if (t === null) throw new Error(`no ${name} in the song`);
  return t;
};

// The audio tracks of a saved song, by name.
export function audioTrackNames(buf) {
  return mediaTracks(asText(new Archive(buf), 'Song/song.xml')).filter((t) => t.mediaType === 'Audio').map((t) => t.name);
}

// buf: the .song. { file, track, position = 0, name } -> { buffer, ...report }.
// The result is read back before it is returned, so a song this cannot place the
// event in is refused, not written.
export function importAudio(buf, { file, track, position = 0, name } = {}, { path = 'song.song' } = {}) {
  if (!track) throw new Error('track: the name of an audio track');
  const audio = resolveAudioFile(file);
  const { info } = audio;
  if (!info.frameCount || !info.sampleRate) throw new Error(`${audio.path}: the file holds no audio`);
  const t = readSong(path, { buffer: buf })._t;
  const start = t.toBeats(position);
  const seconds = info.frameCount / info.sampleRate;

  const zip = new Archive(buf);
  const songXml = asText(zip, 'Song/song.xml');
  const tracks = mediaTracks(songXml);
  const tr = pickTrack(tracks, track);
  if (!tr) {
    const names = tracks.filter((x) => x.mediaType === 'Audio').map((x) => x.name);
    throw new Error(`no track named ${track}; audio tracks: ${names.join(', ') || 'none'} (create: true makes one, in the song open in Studio One)`);
  }
  if (tr.mediaType !== 'Audio') throw new Error(`${tr.name} is not an audio track (it is ${tr.mediaType || 'not a media track'}); audio goes on an audio track`);

  const url = songFileUrl(audio.path);
  const eventName = name || basename(audio.path, extname(audio.path));
  const pool = addClip(asText(zip, 'Song/mediapool.xml'), url, info, eventName);
  // A clip already in the pool may have a file tempo (seconds per beat). Studio One
  // stretches it to the song, and sizes its events in the clip's own beats.
  const [secPerBeat, ...moreTempos] = pool.tempos ?? [];
  if (moreTempos.length) throw new Error(`${basename(audio.path)} is already in the song with a tempo map of its own; copy its event in Studio One instead (live_events, action copy)`);
  const size = secPerBeat > 0 ? `timeFormat="2"${start ? ` start="${start}"` : ''} length="${seconds / secPerBeat}"` : `timeFormat="0"${start ? ` start="${start}"` : ''} length="${seconds}"`;
  const event = `<AudioEvent clipID="${pool.clipId}" ${size} name="${esc(eventName)}"/>`;
  zip.set('Song/song.xml', insertEvent(songXml, tr, event));
  zip.set('Song/mediapool.xml', pool.xml);
  const buffer = zip.toBuffer();

  // Read it back: the event has to be on the track, pointing at the file.
  const after = readSong(path, { buffer });
  const placed = after.tracks.find((x) => x.name === tr.name)?.events.find((e) => e.clipId === pool.clipId && Math.abs(e.start.beats - round(start)) < 1e-3);
  if (!placed || placed.file !== audio.path) throw new Error(`the event did not read back on ${tr.name}; nothing was written`);
  const overlaps = after.tracks
    .find((x) => x.name === tr.name)
    .events.filter((e) => e !== placed && e.start.beats < placed.start.beats + placed.lengthBeats && placed.start.beats < e.start.beats + e.lengthBeats)
    .map((e) => e.name);
  return {
    buffer,
    imported: {
      track: tr.name,
      file: audio.path,
      name: eventName,
      start: placed.start,
      lengthBeats: placed.lengthBeats,
      lengthSeconds: placed.lengthSeconds,
      format: { type: info.format, sampleRate: info.sampleRate, channels: info.numChannels, bitDepth: info.bitDepth, frames: info.frameCount },
      clipId: pool.clipId,
      ...(pool.reused ? { reusedClip: true } : {}),
      ...(secPerBeat > 0 ? { stretchedFromBpm: round(60 / secPerBeat, 2) } : {}),
      ...(overlaps.length ? { overlaps } : {}),
    },
  };
}

// A closed song on disk, keeping the old file as "<song> before-import.song.bak".
export function fileImportAudio(path, args) {
  if (args.create) throw new Error('create makes the track live through Studio One, so it needs the song open there (a new track needs a mixer channel only Studio One makes); add the track first, or open the song');
  const { buffer, ...report } = importAudio(readFileSync(path), args, { path });
  const backup = backupPath(path, 'import');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}

// The song open in Studio One. With create, a track that is not there yet is
// added live (mono or stereo to match the file) and named, then the song is
// saved, closed, edited and reopened as live_reload_song does.
export async function liveImportAudio(call, path, args, opts = {}) {
  const { create = false, ...rest } = args;
  const { info } = resolveAudioFile(rest.file);
  const saved = readFileSync(path);
  let created = null;
  const live = (await call('tracks', { events: false })).map((t) => t.name);
  const exists = live.includes(rest.track) || live.some((n) => n.toLowerCase() === String(rest.track).toLowerCase());
  if (!exists && !create) {
    throw new Error(`no track named ${rest.track}; tracks: ${live.join(', ') || 'none'} (create: true makes an audio track)`);
  }
  // Refuse a bad request before anything is added, saved or closed. A track that
  // is only live (made since the last save) is checked through another one.
  const savedNames = audioTrackNames(saved);
  const inSaved = savedNames.some((n) => n.toLowerCase() === String(rest.track).toLowerCase());
  if (inSaved) importAudio(saved, rest, { path });
  else if (savedNames.length) importAudio(saved, { ...rest, track: savedNames[0] }, { path });
  else readSong(path, { buffer: saved })._t.toBeats(rest.position ?? 0);
  if (!exists) {
    const type = info.numChannels > 1 ? 'audioStereo' : 'audioMono';
    const r = await call('addTrack', { type });
    const added = r?.added?.[0];
    if (!added) throw new Error('Studio One did not add a track');
    if (added !== rest.track) await trackEdit(call, { track: added, action: 'rename', name: rest.track });
    created = { track: rest.track, type };
  }
  const out = await liveEditSong(call, (buf) => importAudio(buf, rest, { path }), { backupAs: 'import', ...opts });
  return created ? { created, ...out } : out;
}
