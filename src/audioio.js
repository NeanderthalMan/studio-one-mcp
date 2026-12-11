// A song's Audio I/O Setup (Song Setup > Audio I/O Setup): which device ports
// each song input and output uses. Studio One 5.5's scripts have no call for
// it, so it is read from and written to the saved song: Devices/audioiomanager.xml
// (so-2cc8q, after the 2026-12-05 hand edit for the "StudioLive + PreSonus
// AudioBox iOne" aggregate).
//
// Shape (from songs Studio One 5.5.2 saved):
//
//   <AudioIOManager previewChannel="{<main out uid>}">
//     <List x:id="deviceList">
//       <AudioIOAssignment deviceID="{…}" deviceName="StudioLive + PreSonus AudioBox iOne"
//                          machineID="…" deviceType="CoreAudio" inputCount="42" outputCount="28">
//         <Attributes x:id="inputs">
//           <PortAssignment name="{<song input uid>}">
//             <Association key="M" value="{<device id>}/AudioOutput00"/>     device input 1
//           </PortAssignment>
//           <PortAssignment name="{<stereo input uid>}">
//             <Association key="L" value="{…}/AudioOutput24"/>
//             <Association key="R" value="{…}/AudioOutput25"/>
//           </PortAssignment>
//         </Attributes>
//         <Attributes x:id="outputs">
//           <PortAssignment name="{<song output uid>}">
//             <Association key="L" value="{…}/AudioInput24"/>               device output 25
//             <Association key="R" value="{…}/AudioInput25"/>
//           </PortAssignment>
//         </Attributes>
//       </AudioIOAssignment>
//       <AudioIOAssignment …>   one per device the song has been used with; only the
//                               one it was last saved with carries inputCount/outputCount
//     </List>
//
// The port names are from the driver's side: a song INPUT reads the device's
// "AudioOutputNN" (its capture stream) and a song OUTPUT writes "AudioInputNN".
// NN counts from 0; ports are numbered from 1 here, as Studio One shows them.
// The song inputs and outputs themselves (label, mono or stereo) are the
// AudioInput / AudioOutput channels of Devices/audiomixer.xml, by UID.
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { Archive } from './instruments.js';
import { parseMixer, MIXER } from './mixfile.js';
import { backupPath } from './reload.js';

export const IO = 'Devices/audioiomanager.xml';

const unesc = (s) => String(s).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
  return m ? unesc(m[1]) : null;
};
const num = (v) => (v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// Song-side direction -> the port name the driver gives it.
const PORT = { inputs: 'AudioOutput', outputs: 'AudioInput' };
const KEYS = { 1: ['M'], 2: ['L', 'R'] };

function parseSection(body, side) {
  const out = [];
  for (const m of body.matchAll(/<PortAssignment\b[^>]*?(?:\/>|>([\s\S]*?)<\/PortAssignment>)/g)) {
    const uid = attr(m[0], 'name');
    const assoc = [...(m[1] || '').matchAll(/<Association\b[^>]*\/>/g)].map((a) => {
      const value = attr(a[0], 'value') || '';
      const p = value.match(new RegExp(`^(\\{[^}]+\\})/${PORT[side]}(\\d+)$`));
      return { key: attr(a[0], 'key'), value, deviceId: p ? p[1] : null, port: p ? Number(p[2]) + 1 : null };
    });
    out.push({ uid, assoc });
  }
  return out;
}

// Every device assignment, with where its inputs/outputs sections are in the text.
export function parseIo(xml) {
  const preview = (xml.match(/<AudioIOManager\b[^>]*>/) || [''])[0];
  const devices = [];
  const re = /([ \t]*)<AudioIOAssignment\b((?:[^>"]|"[^"]*")*?)(\/>|>([\s\S]*?)<\/AudioIOAssignment>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const open = `<AudioIOAssignment${m[2]}>`;
    const bodyStart = m.index + m[0].length - (m[4] !== undefined ? m[4].length + '</AudioIOAssignment>'.length : 0);
    const sections = {};
    for (const side of ['inputs', 'outputs']) {
      const body = m[4] || '';
      const s = body.match(new RegExp(`([ \\t]*)<Attributes x:id="${side}"(?:\\s*/>|>([\\s\\S]*?)</Attributes>)`));
      sections[side] = s
        ? { start: bodyStart + s.index, end: bodyStart + s.index + s[0].length, indent: s[1], ports: parseSection(s[2] || '', side) }
        : null;
    }
    devices.push({
      id: attr(open, 'deviceID'),
      name: attr(open, 'deviceName'),
      machine: attr(open, 'machineID'),
      type: attr(open, 'deviceType'),
      inputCount: num(attr(open, 'inputCount')),
      outputCount: num(attr(open, 'outputCount')),
      indent: m[1],
      start: m.index,
      bodyStart,
      bodyEnd: m[4] !== undefined ? bodyStart + m[4].length : null,
      sections,
    });
  }
  const current = devices.find((d) => d.inputCount !== null || d.outputCount !== null) || devices[0];
  if (current) current.current = true;
  return { previewChannel: attr(preview, 'previewChannel'), devices };
}

// The song's own inputs and outputs, in mixer order.
function songPorts(mixerXml) {
  const chans = parseMixer(mixerXml);
  const width = (c) => {
    const body = mixerXml.slice(c.el.end, c.el.close);
    const t = (body.match(/<SpeakerSetup\b[^>]*type="([^"]*)"/) || [])[1];
    return t === 'Mono' ? 1 : t === 'Stereo' ? 2 : null;
  };
  const side = (group) => chans.filter((c) => c.group === group).map((c) => ({ uid: c.uid, label: c.label, width: width(c) }));
  const outputs = side('AudioOutput');
  if (outputs[0]) outputs[0].main = true;
  return { inputs: side('AudioInput'), outputs };
}

function load(buf) {
  const zip = new Archive(buf);
  const io = zip.text(IO);
  if (io === null) throw new Error(`no ${IO} in the song (it has never been saved with an audio device)`);
  const mixer = zip.text(MIXER);
  if (mixer === null) throw new Error(`no ${MIXER} in the song`);
  return { zip, io, song: songPorts(mixer) };
}

// One warning for every port past what the device reported, not one per port.
function beyondPorts(labels, side, count, name) {
  const which = labels.length > 3 ? `${labels.slice(0, 2).map((l) => `"${l}"`).join(', ')} … "${labels[labels.length - 1]}"` : labels.map((l) => `"${l}"`).join(', ');
  const role = side === 'inputs' ? 'recording' : 'playback';
  return `${labels.length} song ${side} (${which}) use ports beyond the ${count} ${side} ${name} reported when the song was saved; check that Studio One's ${role} device (Options > Audio Setup) is this device`;
}

const widthName = (w) => (w === 1 ? 'mono' : w === 2 ? 'stereo' : 'other');

function describe(device, song) {
  const warnings = [];
  const list = (side) => {
    const beyond = [];
    const assigned = new Map((device.sections[side]?.ports || []).map((p) => [p.uid, p]));
    const count = side === 'inputs' ? device.inputCount : device.outputCount;
    const rows = song[side].map((s) => {
      const a = assigned.get(s.uid);
      const ports = a ? a.assoc.map((x) => x.port) : [];
      const row = { [side === 'inputs' ? 'input' : 'output']: s.label, ...(s.main ? { main: true } : {}), channels: widthName(s.width), ports };
      const foreign = a && a.assoc.some((x) => x.deviceId && x.deviceId !== device.id);
      if (foreign) row.otherDevice = true;
      if (count !== null && ports.some((p) => p !== null && p > count)) beyond.push(s.label);
      return row;
    });
    if (beyond.length) warnings.push(beyondPorts(beyond, side, side === 'inputs' ? device.inputCount : device.outputCount, device.name));
    const known = new Set(song[side].map((s) => s.uid));
    const orphans = (device.sections[side]?.ports || []).filter((p) => !known.has(p.uid)).length;
    if (orphans) warnings.push(`${orphans} ${side} assignment(s) name a song ${side.slice(0, -1)} that is no longer in the mixer`);
    return rows;
  };
  const inputs = list('inputs');
  const outputs = list('outputs');
  const unmapped = inputs.filter((i) => !i.ports.length).length;
  if (unmapped) warnings.push(`${unmapped} of ${inputs.length} song inputs have no device port`);
  if (outputs.find((o) => o.main && !o.ports.length)) warnings.push('the main out has no device port');
  return {
    device: device.name,
    id: device.id,
    ...(device.type ? { type: device.type } : {}),
    ...(device.machine ? { machine: device.machine } : {}),
    current: !!device.current,
    inputCount: device.inputCount,
    outputCount: device.outputCount,
    inputs,
    outputs,
    ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}),
  };
}

function pickDevice(devices, which) {
  if (!devices.length) throw new Error('the song has no audio device assignments');
  if (which === undefined || which === null || which === '' || /^current$/i.test(which)) return devices.find((d) => d.current);
  const w = String(which).toLowerCase();
  const hits = devices.filter((d) => d.id?.toLowerCase() === w || d.name?.toLowerCase() === w);
  const loose = hits.length ? hits : devices.filter((d) => d.name?.toLowerCase().includes(w));
  if (loose.length === 1) return loose[0];
  const names = devices.map((d) => `"${d.name}"`).join(', ');
  if (loose.length > 1) throw new Error(`more than one device matches "${which}": ${loose.map((d) => `"${d.name}"`).join(', ')}`);
  throw new Error(`no device "${which}" in the song's Audio I/O Setup (devices: ${names})`);
}

// What live_io shows. device: a name (or part of one), an id, "current" (default) or "all".
export function songIo(buf, { device } = {}) {
  const { io, song } = load(buf);
  const parsed = parseIo(io);
  if (device && /^all$/i.test(device)) return { devices: parsed.devices.map((d) => describe(d, song)) };
  const d = pickDevice(parsed.devices, device);
  const others = parsed.devices.filter((x) => x !== d).map((x) => x.name);
  return { ...describe(d, song), ...(others.length ? { otherDevices: others } : {}) };
}

// ---- editing -----------------------------------------------------------------

function findPort(list, label, side) {
  const want = String(label);
  let hits = list.filter((s) => s.label === want);
  if (!hits.length) hits = list.filter((s) => s.label.toLowerCase() === want.toLowerCase());
  if (!hits.length && side === 'outputs' && /^main$/i.test(want)) hits = list.filter((s) => s.main);
  if (!hits.length && side === 'inputs') {
    const n = want.match(/^\d+$/) ? Number(want) : null; // "3" = the third song input
    if (n && list[n - 1]) hits = [list[n - 1]];
  }
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`more than one song ${side.slice(0, -1)} is named "${want}"`);
  throw new Error(`no song ${side.slice(0, -1)} "${want}" (${side}: ${list.map((s) => s.label).join(', ') || 'none'})`);
}

function checkPorts(ports, s, side, count, beyond) {
  if (!Array.isArray(ports)) throw new Error(`ports for "${s.label}" must be a list of port numbers`);
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 256)) throw new Error(`ports for "${s.label}" must be whole numbers from 1`);
  if (ports.length && s.width && ports.length !== s.width) {
    throw new Error(`"${s.label}" is ${widthName(s.width)}: give ${s.width} port${s.width > 1 ? 's' : ''}, not ${ports.length}`);
  }
  if (ports.length && !KEYS[ports.length]) throw new Error(`"${s.label}": only mono and stereo ${side} can be mapped`);
  if (count !== null && ports.some((p) => p > count)) beyond[side].push(s.label);
}

const portText = (deviceId, side, ports) => ports.map((p, i) => ({ key: KEYS[ports.length][i], value: `${deviceId}/${PORT[side]}${String(p - 1).padStart(2, '0')}` }));

function sectionXml(side, indent, ports) {
  if (!ports.length) return `${indent}<Attributes x:id="${side}"/>`;
  const lines = [`${indent}<Attributes x:id="${side}">`];
  for (const p of ports) {
    lines.push(`${indent}\t<PortAssignment name="${p.uid}">`);
    for (const a of p.assoc) lines.push(`${indent}\t\t<Association key="${a.key}" value="${a.value}"/>`);
    lines.push(`${indent}\t</PortAssignment>`);
  }
  lines.push(`${indent}</Attributes>`);
  return lines.join('\n');
}

// edits: { device?, copy_from?, inputs_in_order?, inputs?, outputs?, main_out? }
// Applied in that order to one device; every check runs before anything is kept.
export function ioEdit(buf, edits = {}) {
  const { device, copy_from, inputs_in_order, inputs = [], outputs = [], main_out } = edits;
  if (!copy_from && !inputs_in_order && !inputs.length && !outputs.length && !main_out) {
    throw new Error('nothing to change: give copy_from, inputs_in_order, inputs, outputs or main_out');
  }
  const { zip, io, song } = load(buf);
  const parsed = parseIo(io);
  const target = pickDevice(parsed.devices, device);
  const counts = { inputs: target.inputCount, outputs: target.outputCount };
  const warnings = [];
  const beyond = { inputs: [], outputs: [] };
  const changes = [];
  // Working copy: side -> [{ uid, assoc }] in file order.
  const work = {
    inputs: (target.sections.inputs?.ports || []).map((p) => ({ ...p })),
    outputs: (target.sections.outputs?.ports || []).map((p) => ({ ...p })),
  };
  const set = (side, s, ports, why) => {
    checkPorts(ports, s, side, counts[side], beyond);
    const i = work[side].findIndex((p) => p.uid === s.uid);
    const before = i >= 0 ? work[side][i].assoc.map((a) => a.port) : [];
    if (!ports.length) {
      if (i >= 0) work[side].splice(i, 1);
    } else {
      const entry = { uid: s.uid, assoc: portText(target.id, side, ports) };
      if (i >= 0) work[side][i] = entry;
      else work[side].push(entry);
    }
    changes.push({ [side === 'inputs' ? 'input' : 'output']: s.label, from: before, to: ports, ...(why ? { by: why } : {}) });
  };

  if (copy_from) {
    const src = pickDevice(parsed.devices, copy_from);
    if (src === target) throw new Error(`copy_from is the device being edited ("${target.name}")`);
    for (const side of ['inputs', 'outputs']) {
      const known = new Map(song[side].map((s) => [s.uid, s]));
      work[side] = [];
      for (const p of src.sections[side]?.ports || []) {
        const ports = p.assoc.map((a) => a.port);
        if (ports.some((x) => x === null)) continue;
        const s = known.get(p.uid);
        if (!s) continue; // a song port that no longer exists
        set(side, s, ports, `copy from ${src.name}`);
      }
    }
  }

  if (inputs_in_order) {
    const opts = inputs_in_order === true ? {} : inputs_in_order;
    let port = opts.first_port ?? 1;
    if (!Number.isInteger(port) || port < 1) throw new Error('inputs_in_order.first_port must be a whole number from 1');
    const count = opts.count ?? null;
    let done = 0;
    for (const s of song.inputs) {
      if (count !== null && done >= count) break;
      const w = s.width || 1;
      set('inputs', s, Array.from({ length: w }, (_, k) => port + k), 'in order');
      port += w;
      done++;
    }
    if (count !== null && done < count) warnings.push(`the song has only ${song.inputs.length} inputs; mapped ${done}`);
  }

  for (const r of inputs) set('inputs', findPort(song.inputs, r.input, 'inputs'), r.ports);
  for (const r of outputs) set('outputs', findPort(song.outputs, r.output, 'outputs'), r.ports);
  if (main_out) {
    const main = song.outputs.find((o) => o.main);
    if (!main) throw new Error('the song has no main output');
    set('outputs', main, main_out);
  }

  for (const side of ['inputs', 'outputs']) if (beyond[side].length) warnings.push(beyondPorts([...new Set(beyond[side])], side, counts[side], target.name));

  // Write the two sections back into the device, as Studio One indents them.
  let xml = io;
  const pieces = [];
  for (const side of ['inputs', 'outputs']) {
    const sec = target.sections[side];
    if (sec) pieces.push({ start: sec.start, end: sec.end, text: sectionXml(side, sec.indent, work[side]) });
  }
  const missing = ['inputs', 'outputs'].filter((side) => !target.sections[side]);
  if (missing.length) {
    if (target.bodyEnd === null) throw new Error(`device "${target.name}" is written without a body in the file; open Song Setup in Studio One once and save`);
    // A missing section goes on its own line, just above </AudioIOAssignment>.
    const at = xml.lastIndexOf('\n', target.bodyEnd - 1) + 1;
    if (xml.slice(at, target.bodyEnd).trim()) throw new Error(`device "${target.name}" is laid out in a way this cannot add ${missing.join(' and ')} to`);
    const indent = `${target.indent}\t`;
    pieces.push({ start: at, end: at, text: missing.map((side) => `${sectionXml(side, indent, work[side])}\n`).join('') });
  }
  for (const p of pieces.sort((a, b) => b.start - a.start)) xml = xml.slice(0, p.start) + p.text + xml.slice(p.end);
  parseIo(xml); // still readable
  zip.set(IO, xml);
  const out = zip.toBuffer();
  return { buffer: out, device: target.name, changes, ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}), io: songIo(out, { device: target.id }) };
}

// A song on disk that is not open in Studio One; the old file is kept as "<song> before-io.song.bak".
export function fileIoEdit(path, edits) {
  const { buffer, ...report } = ioEdit(readFileSync(path), edits);
  const backup = backupPath(path, 'io');
  copyFileSync(path, backup);
  writeFileSync(path, buffer);
  return { song: path, backup, ...report };
}
