// Plug-in parameter names from presets and the remote-control map.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { flattenNames, readPreset, pluginParamNames } from '../src/plugins.js';
import { fakeStudioOne } from './helpers/studioone.js';
import { listChains, resolveChain, chainParts, chainFromSong, saveFxChain, liveFxChain, liveAddMultiInstrument } from '../src/fxchains.js';

const meta = (cls, dataFile) => `﻿<?xml version="1.0" encoding="UTF-8"?>
<MetaInformation>
	<Attribute id="Class:ID" value="{1}"/>
	<Attribute id="Class:Name" value="${cls}"/>
	<Attribute id="Preset:DataFile" value="${dataFile}"/>
</MetaInformation>`;

function writePreset(path, cls, dataFile, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, zipSync({ 'metainfo.xml': strToU8(meta(cls, dataFile)), [dataFile]: strToU8(data) }));
}

function library() {
  const root = mkdtempSync(join(tmpdir(), 's1presets-'));
  writePreset(join(root, 'PreSonus', 'Fat Channel', 'default.preset'), 'Fat Channel', 'data.dsppreset',
    JSON.stringify({ classname: 'Fat Channel', parameters: { filter: { hpf: 24 }, comp: { on: 0, ratio: 2 } } }));
  writePreset(join(root, 'PreSonus', 'Pro EQ', 'Drums', 'Kick.preset'), 'Pro EQ', 'data.fxpreset',
    '<AudioEffectPreset><Attributes x:id="ParameterData" lffreq="40" lfgain="3"/></AudioEffectPreset>');
  // A preset for another plug-in filed under the wrong folder is ignored.
  writePreset(join(root, 'PreSonus', 'Pro EQ', 'stray.preset'), 'Compressor', 'data.fxpreset',
    '<AudioEffectPreset><Attributes x:id="ParameterData" ratio="2"/></AudioEffectPreset>');
  writeFileSync(join(root, 'PreSonus', 'filefilter.xml'), '<x/>');
  const map = join(root, 'remote.surfacedata');
  writeFileSync(map, `<SurfaceDataList>
	<SurfaceDeviceAssignment deviceID="{5E91}" friendlyName="Fat Channel">
		<List x:id="pages"><SurfaceAssignmentPage>
			<Association key="c0.value" value="{5E91}/comp.threshold"/>
			<Association key="c1.value" value="{5E91}/filter.hpf"/>
		</SurfaceAssignmentPage></List>
	</SurfaceDeviceAssignment>
	<SurfaceDeviceAssignment deviceID="{2222}" friendlyName="Channel Controls">
		<Association key="c0.value" value="AudioChannelMacroControlSet/float-1"/>
	</SurfaceDeviceAssignment>
</SurfaceDataList>`);
  return { root, map };
}

test('flattenNames: nested sections become dotted names', () => {
  assert.deepEqual(flattenNames({ a: { b: 1, c: { d: 2 } }, e: 3 }), ['a.b', 'a.c.d', 'e']);
});

test('readPreset: JSON dsppreset and XML ParameterData', () => {
  const { root, map } = library();
  assert.deepEqual(readPreset(join(root, 'PreSonus', 'Fat Channel', 'default.preset')).names, ['filter.hpf', 'comp.on', 'comp.ratio']);
  const eq = readPreset(join(root, 'PreSonus', 'Pro EQ', 'Drums', 'Kick.preset'));
  assert.deepEqual([eq.className, eq.names], ['Pro EQ', ['lffreq', 'lfgain']]);
  assert.equal(readPreset(map), null); // not a zip
});

test('pluginParamNames: remote map first, then presets, deduplicated; strays and unknowns skipped', () => {
  const { root, map } = library();
  const fat = pluginParamNames('Fat Channel', { roots: [root], maps: [map] });
  assert.deepEqual(fat.names, ['comp.threshold', 'filter.hpf', 'comp.on', 'comp.ratio']);
  assert.equal(fat.sources.length, 2);
  assert.deepEqual(pluginParamNames('Pro EQ', { roots: [root], maps: [map] }).names, ['lffreq', 'lfgain']);
  assert.deepEqual(pluginParamNames('Some VST', { roots: [root, join(root, 'missing')], maps: [map] }).names, []);
});

// ---- FX chains and Multi Instruments (so-9jm.3) ----------------------------------------

const BOM = '﻿';
const dec = (u8) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(u8);
const PROEQ = '{073C4094-E062-4FB5-8328-74608DD1A3A4}';
const MELODYNE = '{5653544D-6C70-676D-656C-6F64796E6520}';

// Inserts as Studio One 5.5.2 writes them in Devices/audiomixer.xml (trimmed from a real song).
const slotXml = (n, { cls, name, sub, presetType, path, bypass, uid, dev }) => `
					<Attributes name="FX0${n}"${bypass ? ' bypass="1"' : ''}>
						<UID x:id="uniqueID" uid="${uid}"/>
						<UID x:id="deviceClassID" uid="${cls}"/>
						<Attributes x:id="deviceData" name="${name}">
							<UID x:id="uniqueID" uid="${dev}"/>
						</Attributes>
						<Attributes x:id="ghostData" presetType="${presetType}">
							<Attributes x:id="classInfo" classID="${cls}" name="${name}" category="AudioEffect" subCategory="${sub}"/>
							<Attributes x:id="IO">
								<List x:id="audioInputs">
									<PortDescription flags="3" subType="1" label="Input"/>
								</List>
							</Attributes>
						</Attributes>
						<Attributes x:id="Automation" mode="0"/>
						<Attributes x:id="Presets" pname="default" dirty="1"/>
						<String x:id="presetPath" text="${path}"/>
					</Attributes>`;

const mixerXml = `${BOM}<?xml version="1.0" encoding="UTF-8"?>
<AudioMixer>
	<Attributes x:id="channels">
		<ChannelGroup name="AudioTrack">
			<AudioTrackChannel label="Guitar" gain="1">
				<UID x:id="uniqueID" uid="{CH-GTR}"/>
				<Attributes x:id="Inserts">${slotXml(1, { cls: PROEQ, name: 'Pro EQ', sub: '(Native)/EQ', presetType: 'fxpreset', path: 'Presets/Channels/Guitar/1 - Pro EQ.fxpreset', uid: '{SLOT-1}', dev: '{DEV-1}' })}${slotXml(2, { cls: MELODYNE, name: 'Melodyne', sub: 'VST3', presetType: 'vstpreset', path: 'Presets/Channels/Guitar/2 - Melodyne.vstpreset', bypass: true, uid: '{SLOT-2}', dev: '{DEV-2}' })}${slotXml(3, { cls: PROEQ, name: 'Pro EQ', sub: '(Native)/EQ', presetType: 'fxpreset', path: 'Presets/Channels/Guitar/3 - Pro EQ.fxpreset', uid: '{SLOT-3}', dev: '{DEV-3}' })}
					<Attributes x:id="Presets" pname="default" dirty="0"/>
				</Attributes>
			</AudioTrackChannel>
			<AudioTrackChannel label="Dry" gain="1">
				<Attributes x:id="Inserts">
					<Attributes x:id="Presets" pname="default" dirty="0"/>
				</Attributes>
			</AudioTrackChannel>
		</ChannelGroup>
	</Attributes>
</AudioMixer>`;

function chainSong() {
  return Buffer.from(zipSync({
    'metainfo.xml': strToU8(`${BOM}<MetaInformation/>`),
    'Devices/audiomixer.xml': strToU8(mixerXml),
    'Presets/Channels/Guitar/1 - Pro EQ.fxpreset': strToU8('<AudioEffectPreset cid="eq-one"/>'),
    'Presets/Channels/Guitar/2 - Melodyne.vstpreset': new Uint8Array([86, 83, 84, 51, 0, 1]),
    'Presets/Channels/Guitar/3 - Pro EQ.fxpreset': strToU8('<AudioEffectPreset cid="eq-three"/>'),
  }));
}

const partsXml = (...names) => `${BOM}<?xml version="1.0" encoding="UTF-8"?>\r\n<PresetParts>${names.map((n, i) => `\r\n\t<PresetPart>\r\n\t\t<Attribute id="Class:Name" value="${n}"/>\r\n\t\t<Attribute id="DeviceSlot:deviceName" value="${n}"/>${i === 1 ? '\r\n\t\t<Attribute id="DeviceSlot:bypass" value="1"/>' : ''}\r\n\t</PresetPart>`).join('')}\r\n</PresetParts>`;

// A factory and a user preset folder with FX chains and a Multi Instrument.
function chainLibrary() {
  const factory = mkdtempSync(join(tmpdir(), 's1chains-'));
  const user = mkdtempSync(join(tmpdir(), 's1user-'));
  const put = (path, names) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, zipSync({ 'metainfo.xml': strToU8('<MetaInformation/>'), 'presetparts.xml': strToU8(partsXml(...names)) }));
  };
  put(join(factory, 'PreSonus', 'FX Chains', 'Mixing', 'De-Esser.multipreset'), ['Multiband Dynamics']);
  put(join(factory, 'PreSonus', 'FX Chains', 'Mixing', 'Air-Bus.multipreset'), ['Pro EQ', 'Compressor']);
  put(join(factory, 'PreSonus', 'FX Chains', 'Vocals', 'De-Esser.multipreset'), ['Pro EQ']);
  put(join(factory, 'PreSonus', 'Multi Instrument', 'Split', '80s Dream.instrument'), ['Multi Instrument', 'Pro EQ']);
  put(join(user, 'PreSonus', 'FX Chains', 'Instruments', 'kora-chain.multipreset'), ['Pro EQ']);
  mkdirSync(join(factory, 'PreSonus', 'Pro EQ'), { recursive: true });
  writeFileSync(join(factory, 'PreSonus', 'Pro EQ', 'default.preset'), 'x');
  return { factory, user, roots: [user, factory] };
}

test('listChains: FX chains and Multi Instruments by the path Studio One lists them under, user first, with their plug-ins', () => {
  const { roots, user } = chainLibrary();
  const fx = listChains({ roots, user });
  assert.deepEqual(fx.chains.map((c) => [c.preset, c.user]), [['Instruments/kora-chain', true], ['Mixing/Air-Bus', false], ['Mixing/De-Esser', false], ['Vocals/De-Esser', false]]);
  assert.deepEqual(fx.chains[1].parts, [{ plugin: 'Pro EQ', className: 'Pro EQ', bypassed: undefined }, { plugin: 'Compressor', className: 'Compressor', bypassed: true }]);
  assert.deepEqual(listChains({ roots, user, filter: 'esser', parts: false }).chains.map((c) => c.preset), ['Mixing/De-Esser', 'Vocals/De-Esser']);
  const multi = listChains({ kind: 'multi', roots, user });
  assert.deepEqual(multi.chains.map((c) => [c.preset, c.folder, c.name]), [['Split/80s Dream', 'Split', '80s Dream']]);
  assert.throws(() => listChains({ kind: 'drums', roots }), /kind is fx or multi/);
  assert.equal(chainParts(join(user, 'nope.multipreset')), null);
});

test('resolveChain: full path, unique name or file; ambiguous and unknown names are errors', () => {
  const { roots, user } = chainLibrary();
  assert.equal(resolveChain('Mixing/De-Esser', { roots }), 'Mixing/De-Esser');
  assert.equal(resolveChain('air-bus', { roots }), 'Mixing/Air-Bus');
  assert.equal(resolveChain('kora-chain.multipreset', { roots }), 'Instruments/kora-chain');
  assert.equal(resolveChain(join(user, 'PreSonus', 'FX Chains', 'Instruments', 'kora-chain.multipreset'), { roots }), 'Instruments/kora-chain');
  assert.throws(() => resolveChain('De-Esser', { roots }), /ambiguous: Mixing\/De-Esser, Vocals\/De-Esser/);
  assert.throws(() => resolveChain('Nope', { roots }), /No FX chain "Nope"/);
  assert.equal(resolveChain('80s Dream', { kind: 'multi', roots }), 'Split/80s Dream');
  // No preset folders here (not the Mac): the name goes to Studio One as given.
  assert.equal(resolveChain('Mixing\\Air-Bus.multipreset', { roots: [] }), 'Mixing/Air-Bus');
});

test('chainFromSong: one part per insert, in slot order, with its state, class and bypass', () => {
  const c = chainFromSong(chainSong(), 'guitar');
  assert.equal(c.channel, 'Guitar');
  assert.deepEqual(c.plugins, [{ slot: 0, plugin: 'Pro EQ' }, { slot: 1, plugin: 'Melodyne', bypassed: true }, { slot: 2, plugin: 'Pro EQ' }]);
  assert.deepEqual(Object.keys(c.files).sort(), ['Data/data(2).fxpreset', 'Data/data.fxpreset', 'Data/data.vstpreset', 'presetparts.xml']);
  assert.equal(dec(c.files['Data/data(2).fxpreset']), '<AudioEffectPreset cid="eq-three"/>');
  const parts = dec(c.files['presetparts.xml']);
  const blocks = parts.split('<PresetPart>').slice(1);
  assert.equal(blocks.length, 3);
  assert.match(blocks[0], /Class:ID" value="\{073C4094/);
  assert.match(blocks[0], /Class:Vendor" value="PreSonus"/);
  assert.match(blocks[0], /DeviceSlot:deviceUID" value="\{DEV-1\}"/);
  assert.match(blocks[0], /DeviceSlot:slotUID" value="\{SLOT-1\}"/);
  assert.match(blocks[0], /<Attribute id="DeviceSlot:ghostData">\s*<Attributes x:id="value" presetType="fxpreset">\s*<Attributes x:id="classInfo"/);
  assert.match(blocks[0], /Preset:DataMimeType" value="audio\/x-fxpreset\+xml"/);
  assert.doesNotMatch(blocks[0], /DeviceSlot:bypass/);
  assert.match(blocks[1], /DeviceSlot:bypass" value="1"/);
  assert.doesNotMatch(blocks[1], /Class:Vendor/, 'a VST with no vendor in the song gets none');
  assert.match(blocks[1], /Preset:DataFile" value="Data\/data\.vstpreset"/);
  assert.match(blocks[1], /application\/x-steinberg-vstpreset/);
  assert.match(blocks[2], /Preset:DataFile" value="Data\/data\(2\)\.fxpreset"/);
  assert.throws(() => chainFromSong(chainSong(), 'Dry'), /"Dry" has no inserts to store/);
  assert.throws(() => chainFromSong(chainSong(), 'Bass'), /No mixer channel "Bass"/);
});

test('saveFxChain writes a .multipreset under PreSonus/FX Chains that listChains reads back', () => {
  const { user, roots } = chainLibrary();
  const now = () => new Date('2026-12-28T12:00:00Z');
  const r = saveFxChain(chainSong(), { channel: 'Guitar', name: 'Gtr Chain', folder: 'Guitars' }, { root: user, now });
  assert.equal(r.saved, join(user, 'PreSonus', 'FX Chains', 'Guitars', 'Gtr Chain.multipreset'));
  assert.equal(r.preset, 'Guitars/Gtr Chain');
  const files = unzipSync(readFileSync(r.saved));
  assert.deepEqual(Object.keys(files).sort(), ['Data/data(2).fxpreset', 'Data/data.fxpreset', 'Data/data.vstpreset', 'metainfo.xml', 'presetparts.xml']);
  const meta = dec(files['metainfo.xml']);
  assert.match(meta, /Class:Category" value="FXChain"/);
  assert.match(meta, /Class:Name" value="FX Chains"/);
  assert.match(meta, /Document:Title" value="Gtr Chain"/);
  assert.match(meta, /Preset:SubFolder" value="Guitars"/);
  assert.match(meta, /application\/x-presonus-multipreset/);
  const listed = listChains({ roots, user, filter: 'gtr' }).chains;
  assert.deepEqual(listed.map((c) => [c.preset, c.parts.map((p) => p.plugin)]), [['Guitars/Gtr Chain', ['Pro EQ', 'Melodyne', 'Pro EQ']]]);
  assert.throws(() => saveFxChain(chainSong(), { channel: 'Guitar', name: 'Gtr Chain', folder: 'Guitars' }, { root: user, now }), /already exists; pass overwrite: true/);
  assert.ok(saveFxChain(chainSong(), { channel: 'Guitar', name: 'Gtr Chain', folder: 'Guitars', overwrite: true }, { root: user, now }).saved);
  assert.throws(() => saveFxChain(chainSong(), { channel: 'Guitar', name: ' ' }, { root: user }), /save needs name/);
});

test('liveFxChain save: saves a dirty song first, then stores from the file', async () => {
  const { user } = chainLibrary();
  const dir = mkdtempSync(join(tmpdir(), 's1song-'));
  const path = join(dir, 'Tune.song');
  writeFileSync(path, chainSong());
  const s1 = fakeStudioOne(path);
  const r = await liveFxChain(s1.call, { action: 'save', channel: 'Guitar', name: 'Live Chain' }, { root: user });
  assert.deepEqual(s1.log, ['song', 'command File/Save?', 'save']);
  assert.equal(r.songSaved, true);
  assert.ok(existsSync(join(user, 'PreSonus', 'FX Chains', 'Live Chain.multipreset')));
  const s2 = fakeStudioOne(path, { dirty: false });
  await liveFxChain(s2.call, { action: 'save', channel: 'Guitar', name: 'Live Chain 2' }, { root: user });
  assert.deepEqual(s2.log, ['song', 'command File/Save?'], 'a clean song is not saved again');
  await assert.rejects(liveFxChain(s2.call, { action: 'save', channel: 'Guitar' }), /save needs name/);
  await assert.rejects(liveFxChain(s2.call, { action: 'load', channel: 'Guitar' }), /load needs chain/);
});

test('liveFxChain load and liveAddMultiInstrument send the preset path Studio One lists to the edit task', async () => {
  const { roots } = chainLibrary();
  const sent = [];
  const call = async (op, args) => {
    if (op === 'trackTask') {
      sent.push(args.ops[0]);
      const o = args.ops[0];
      return { results: [o.op === 'loadFxChain' ? { loaded: o.chain } : { track: o.name || '80s Dream', preset: o.preset, channel: '80s Dream', connected: true }] };
    }
    if (op === 'inserts') return [{ channel: args.channel, inserts: [{ slot: 0, name: 'Pro EQ' }, { slot: 1, name: 'Compressor' }] }];
    throw new Error(`unexpected ${op}`);
  };
  const r = await liveFxChain(call, { action: 'load', channel: 'Vox', chain: 'Air-Bus' }, { roots });
  assert.equal(r.loaded, 'Mixing/Air-Bus');
  assert.equal(r.inserts.length, 2);
  const m = await liveAddMultiInstrument(call, { preset: '80s dream' }, { roots });
  assert.equal(m.multiInstrument, 'Split/80s Dream');
  assert.deepEqual(sent, [{ op: 'loadFxChain', channel: 'Vox', chain: 'Mixing/Air-Bus' }, { op: 'addMultiInstrumentTrack', preset: 'Split/80s Dream', name: undefined }]);
  await assert.rejects(liveFxChain(call, { action: 'load', channel: 'Vox', chain: 'De-Esser' }, { roots }), /ambiguous/);
  assert.equal(sent.length, 2, 'an ambiguous name never reaches Studio One');
});
