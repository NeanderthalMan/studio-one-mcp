#!/usr/bin/env node
// studio-one-mcp: MCP server for PreSonus Studio One.
//
// Two kinds of tools:
//  - song_*  read .song files from disk. Always available; reflect the last save.
//  - live_*  talk to a running Studio One through the MCP Bridge device.
import { readdirSync, statSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readSong, summarizeSong } from './song.js';
import { fileURLToPath } from 'node:url';
import { listSongs, resolveSong, songFolder } from './library.js';
import { bridgeStatus, call as bridgeCall } from './bridge.js';
import { watchEdits, addInsert, undo, removePlugin, moveInsert } from './inserts.js';
import { midiPort } from './midi.js';
import { pluginParamNames } from './plugins.js';
import { notePlugins, addNoteFx, noteFxParams, removeNoteFx, noteFxBridge } from './notefx.js';
import { instrumentParams, setInstrumentParam } from './instrumentparams.js';
import { songInstruments, fileLoadSounds, liveLoadSounds, listPresets, loadSounds, songOutputs, fileEnableOutputs, liveEnableOutputs } from './instruments.js';
import { songMixer, mixEdit, fileMixEdit, liveAddSendTo } from './mixfile.js';
import { songChords, chordEdit, fileChordEdit, QUALITIES } from './chordfile.js';
import { songControllers, controllerEdit, fileControllerEdit } from './controllers.js';
import { songPartNotes, fileNoteEdit, partEdits } from './notefile.js';
import { songPatterns, filePatternEdit, patternEdits } from './patternfile.js';
import { listPitchSets, findPitchSet, songPitchNames, pitchNameEdits, filePitchNameEdit, resolveNoteEdit, resolvePatternEdit, resolvePitch, trackPitchNames } from './pitchnames.js';
import { songPluginState, filePluginStateEdit, filePluginTransplant, pluginStateEdit, pluginTransplant } from './pluginstate.js';
import { songEnvelopes, envelopeEdit, fileEnvelopeEdit } from './envelopes.js';
import { songIo, ioEdit, fileIoEdit } from './audioio.js';
import { liveEditSong, OLD_BRIDGE, closesSong } from './reload.js';
import { fileImportAudio, liveImportAudio } from './audioimport.js';
import { importMidi, exportMidi } from './midifile.js';
import { openSong, newSong, closeActiveSong, listTemplates } from './songfiles.js';
import { songSetup, songSetupEdit, fileSongSetupEdit } from './songsetup.js';
import { arranger, listMacros, runMacro } from './arranger.js';
import { tempo } from './tempo.js';
import { trackEdit, addBus, trackTask, addInstrumentTrack, addFxSend, createPart, addNotes } from './tracks.js';
import { liveEvents, editEvents, liveFades } from './events.js';
import { timeEdit } from './timeedit.js';
import { timeSignature } from './signatures.js';
import { liveKey } from './key.js';
import { writeAutomation } from './automation.js';
import { toSeconds } from './time.js';
import { liveChanges } from './changes.js';
import { recordSetup } from './record.js';
import { liveSends, setSend, liveChannels, setChannel, sampleMeters, inputMeters, trackInput, trackDelay } from './channelsettings.js';
import { snapshot } from './snapshots.js';
import { livePluginPreset } from './presets.js';
import { listChains, liveFxChain, liveAddMultiInstrument } from './fxchains.js';
import { channelPreset, fatChannel } from './channelpresets.js';
import { mixSnapshot } from './mixsnap.js';
import { bounce } from './bounce.js';
import { diffSongs } from './diff.js';
import { prepareNoteOps, SCALES } from './noteops.js';
import { version } from './version.js';
import { studioOneProfiles } from './paths.js';
import { readDeviceConfig } from './setup/device.js';

const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] });
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
// Remembers the plug-in added last, for live_undo.
const call = watchEdits(bridgeCall);

const guard = (fn) => async (args) => {
  try {
    return json(await fn(args));
  } catch (e) {
    return fail(String(e.message || e));
  }
};

// ---- server ---------------------------------------------------------------------

const server = new McpServer({ name: 'studio-one-mcp', version });

server.tool(
  'song_list',
  'List Studio One songs on disk (newest first), from ~/Documents/Studio One/Songs or $STUDIO_ONE_SONGS.',
  { query: z.string().optional().describe('Case-insensitive substring of the song title'), limit: z.number().int().optional() },
  guard((a) => listSongs(a)),
);

server.tool(
  'song_read',
  "Read a Studio One song from its .song file: tempo, time signature, key signatures, markers, arranger sections, the chord track, tracks with takes/clips (bar, beat and seconds) and instrument notes, mixer channels with volume/pan/mute/solo, automation mode and plug-in inserts (with each plug-in's saved settings in its own units, for PreSonus plug-ins), automation envelopes that have points, the song notes and channel notes, and media files. Reflects the last save, not unsaved edits. Notes, settings and envelope points are in detail=full.",
  {
    song: z.string().describe('Song title, part of one (newest match wins), or absolute path to a .song file'),
    detail: z.enum(['summary', 'full']).optional().describe('summary (default): one line per track. full: every take and clip.'),
    track: z.string().optional().describe('With detail=full, only include tracks whose name contains this'),
  },
  guard(({ song, detail = 'summary', track }) => {
    const { path, otherMatches } = resolveSong(song);
    const s = readSong(path);
    const out = detail === 'summary' ? summarizeSong(s) : s;
    if (detail !== 'summary' && track) out.tracks = out.tracks.filter((t) => t.name.toLowerCase().includes(track.toLowerCase()));
    if (otherMatches.length) out.otherMatches = otherMatches; // picked the newest; these also matched
    return out;
  }),
);

server.tool(
  'song_history',
  "List a song's autosaves and backups in its History folder (newest first). Each path can be passed to song_read to compare versions.",
  { song: z.string().describe('Song title or .song path') },
  guard(({ song }) => {
    const history = join(songFolder(resolveSong(song).path), 'History');
    if (!existsSync(history)) return [];
    return readdirSync(history)
      .filter((f) => f.endsWith('.song'))
      .map((f) => ({ file: join(history, f), modified: statSync(join(history, f)).mtime.toISOString() }))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }),
);

server.tool(
  'song_diff',
  "What changed between two saves of a song: tempo, meter, markers, sections, tracks (added, removed, renamed, active take, events, notes), mixer (level, pan, mute, solo, automation mode, output, plug-ins and their saved settings) and automation envelopes. Compares `song` with `against` (default: the newest autosave in the song's History folder), older to newer by file time, so by default it answers \"what have I changed since I saved?\" (or, if the save is newer, since the last autosave). Both take a title or a .song path; paths from song_history work.",
  { song: z.string(), against: z.string().optional() },
  guard(({ song, against }) => {
    const main = resolveSong(song).path;
    let other;
    if (against) other = resolveSong(against).path;
    else {
      const history = join(songFolder(main), 'History');
      const saves = existsSync(history)
        ? readdirSync(history).filter((f) => f.endsWith('.song')).map((f) => join(history, f)).filter((p) => p !== main).sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs)
        : [];
      if (!saves.length) throw new Error(`no autosaves to compare ${song} against; pass against`);
      other = saves[0];
    }
    const [from, to] = statSync(other).mtimeMs <= statSync(main).mtimeMs ? [other, main] : [main, other];
    const changes = diffSongs(readSong(from), readSong(to));
    return { from, to, changes: changes.length, diff: changes };
  }),
);

server.tool(
  'live_status',
  'Is a running Studio One reachable through the MCP Bridge device? Explains how to fix it if not.',
  {},
  guard(async () => {
    const s = bridgeStatus();
    if (!s.loaded) return { connected: false, ...s };
    try {
      const ping = await call('ping', {}, { timeoutMs: 2500 });
      const installed = studioOneProfiles().map((p) => readDeviceConfig(p)?.build).find(Boolean);
      const restart = installed && ping?.build !== installed
        ? { warning: 'Studio One is running an older MCP Bridge than the one installed; restart Studio One to load it (newer tools fail with "unknown op" until then).' }
        : {};
      return { connected: true, midiPort: midiPort(), ping, ...restart, ...s };
    } catch (e) {
      return { connected: false, error: e.message, ...s };
    }
  }),
);

server.tool(
  'live_channels',
  'List the mixer channels of the song open in Studio One right now, with live volume, pan, mute, solo, record-arm, input monitoring, automation mode, routing (input and output names; read-only), and each channel\'s Input Controls: input gain (inputGainDb, -24..+24) and polarity (invertL, invertR). With hardware: true, also the hardware input channels of Song Setup ("Channel 1".., "Main L/R") with their input gain and polarity.',
  { hardware: z.boolean().optional().describe('Also list the hardware input channels (hardwareInputs)') },
  guard((a) => liveChannels(call, a)),
);

server.tool(
  'live_set_channel',
  'Change one mixer channel in the running Studio One. Values are Studio One normalised values (volume/pan 0..1, pan 0.5 = centre; mute/solo/recordArmed/monitor 0 or 1). Input Controls: inputGain in dB (-24..+24; the input gain/trim), invertL / invertR 0 or 1 (polarity); with hardware: true these act on a hardware input channel of Song Setup ("Channel 3") instead of a song channel. Returns before/after.',
  {
    channel: z.string().describe('Exact channel label as shown in the console'),
    field: z.enum(['volume', 'pan', 'mute', 'solo', 'recordArmed', 'monitor', 'inputGain', 'invertL', 'invertR']),
    value: z.number(),
    hardware: z.boolean().optional().describe('inputGain / invertL / invertR on a hardware input channel'),
  },
  guard((a) => setChannel(call, a)),
);

server.tool(
  'live_set_automation',
  "Set a mixer channel's automation mode in the running Studio One: off, read, touch, latch or write (live_channels shows each channel's mode). Touch, latch and write record fader and plug-in moves as automation while the song plays. Returns before/after.",
  { channel: z.string(), mode: z.enum(['off', 'read', 'touch', 'latch', 'write']) },
  guard((a) => call('setAutomation', a)),
);

const SOUNDS = z
  .array(
    z.object({
      track: z.string().describe('Instrument track name'),
      preset: z.string().optional().describe('A preset from instrument_presets: "Name", "Folder/Name", "Instrument/Folder/Name" or a .preset path'),
      from_song: z.string().optional().describe("Instead of preset: copy the instrument's state (e.g. an Impact kit) from a track in this song (title or .song path)"),
      from_track: z.string().optional().describe('Track in from_song (default: the same name as track)'),
      copy_pads: z.array(z.object({ from: z.number().int(), to: z.number().int(), title: z.string().optional() })).optional().describe('Impact only: copy the pad on MIDI note `from` onto note `to`, e.g. a tambourine (48) to where a shaker pattern plays (70)'),
      pad_outputs: z.enum(['main', 'keep']).optional().describe('Impact only: main (default) puts every pad on output 1, the only one a new Impact track has a channel for'),
    }),
  )
  .min(1);
const SOUNDS_HELP =
  "A preset loads into the track's instrument. If it is for another instrument with the same outputs (Presence and Mai Tai: one stereo out), the track's instrument is changed to that one, keeping the track, its notes and its mixer channel. That is how to make a silent Presence track (no Presence sound set installed) play a Mai Tai patch. Impact kits cannot be browsed from outside Studio One: copy one from a song that has it (from_song). ";

server.tool(
  'song_instruments',
  'The instrument tracks of a saved song: which instrument each plays and the sound loaded in it (preset name, or the kit name and number of samples for Impact; 0 samples is an empty kit, which plays nothing). Reflects the last save.',
  { song: z.string().describe('Song title or .song path') },
  guard(({ song }) => songInstruments(readFileSync(resolveSong(song).path))),
);

server.tool(
  'instrument_presets',
  'Factory and user presets for an instrument or effect (Mai Tai, Mojito, Presence, Pro EQ…), by folder and name, for live_load_sounds, song_load_sounds and live_plugin_preset. Read from the preset folders on disk; Studio One need not be running.',
  { instrument: z.string().optional().describe('Plug-in folder name, e.g. "Mai Tai" or "Pro EQ"'), filter: z.string().optional().describe('Substring of folder/name, e.g. "Bass" or "Rhodes"'), limit: z.number().int().optional() },
  guard(({ instrument, filter, limit = 200 }) => {
    if (!instrument && !filter) throw new Error('give instrument or filter');
    return listPresets({ instrument, filter, limit });
  }),
);

server.tool(
  'song_load_sounds',
  SOUNDS_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_load_sounds; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-sounds.song.bak".',
  { song: z.string().describe('Song title or .song path'), sounds: SOUNDS },
  guard(({ song, sounds }) => fileLoadSounds(resolveSong(song).path, sounds, { resolveSongPath: (s) => resolveSong(s).path })),
);

server.tool(
  'live_song',
  'The song open in Studio One right now: title, transport (playing, recording, loop, position, tempo, loop range, precount, preroll), track count and selected tracks. Unlike song_read this includes unsaved changes.',
  {},
  guard(async () => {
    const song = await call('song');
    return { ...song, file: song.fileUrl ? fileURLToPath(song.fileUrl) : null };
  }),
);

server.tool(
  'live_tracks',
  'Tracks of the song open in Studio One right now, with media type, colour, mixer channel, number of takes, selection, and (by default) their events: name, start/end/length in seconds, muted. Each instrument track also has instrument: the instance it plays (name like "Mai Tai 2", rack number, preset, presetEdited), the label of that instrument\'s audio channel (where the track sounds), and sharedWith when other tracks play the same instance; null when it is connected to none. A track whose instrument channel is not its own was wired to another track\'s instrument: live_track_edit action instrument repoints it.',
  {
    name: z.string().optional().describe('Only tracks whose name contains this'),
    events: z.boolean().optional().describe('Include events (default true)'),
    max_events: z.number().int().optional().describe('Per track (default 50)'),
  },
  guard(({ name, events, max_events }) => call('tracks', { name, events, maxEvents: max_events })),
);

// Studio One's default note names: middle C (MIDI 60) is C3.
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const noteName = (p) => `${NOTE_NAMES[p % 12]}${Math.floor(p / 12) - 2}`;

server.tool(
  'live_notes',
  "Notes in an instrument track's parts in the running Studio One, unsaved edits included: pitch (MIDI number and name, middle C = C3 as Studio One shows it by default), velocity 0-127, start/end/length in seconds, and start in quarter-note beats. Read-only.",
  { track: z.string().describe('Exact track name'), max_notes: z.number().int().optional().describe('Default 500') },
  guard(async ({ track, max_notes }) => {
    const r = await call('notes', { track, maxNotes: max_notes });
    for (const p of r.parts) for (const n of p.notes) if (typeof n.pitch === 'number') n.note = noteName(n.pitch);
    return r;
  }),
);

const NOTE_FILTER = z
  .object({
    pitch: z.number().int().optional(),
    pitches: z.array(z.number().int()).optional(),
    from: z.number().optional().describe('Start beat, inclusive'),
    to: z.number().optional().describe('Start beat, exclusive'),
  })
  .optional()
  .describe('Which notes (default: all). Beats as live_notes reports them.');

server.tool(
  'live_edit_notes',
  "Edit the notes of an instrument track's parts in the running Studio One, through the MCP Edit task (installed with the device). Operations run in order: transpose {semitones}, velocity {set 1-127 | add}, move {beats}, length {set beats | scale | add beats}, quantize {grid like 1/16, 1/8T (triplet) or 1/8. (dotted), strength 0-1; note starts only, Studio One's own quantize setting is left alone}, delete (needs a filter), add {notes: [{pitch, beat, length, velocity}]} (into the first part with notes; for an empty part or a particular one use live_add_notes or live_create_part). Musical functions, after Studio One's own: humanize {timing beats or grid like 1/64, velocity 1-127, length beats: each a +- range; none given = Studio One's defaults, 1/64 note and 19; seed makes it repeatable, and the seed used is returned}, legato {mode legato (lengthen only, default) | overlapCorrection (shorten overlaps only) | both; overlap beats or grid, negative leaves a gap; notes starting together are a chord}, fixedLength {length: beats or grid like 1/16}, scale {root like C, F# or Bb with scaleType (default major), or pitchClasses, or neither for the song's key (transport key signature), else the editor's scale; direction nearest (default) | up | down; smart keeps neighbouring notes apart, as Studio One's intelligent Apply Scale}. Each can take a filter (pitch, pitches, from/to beats). Beats are the ones live_notes reports. Returns what each operation touched and the notes afterwards. One live_undo per operation, usually; check with live_notes.",
  {
    track: z.string(),
    ops: z.array(
      z.object({
        op: z.enum(['transpose', 'velocity', 'move', 'length', 'quantize', 'delete', 'add', 'humanize', 'legato', 'fixedLength', 'scale']),
        grid: z.union([z.string(), z.number()]).optional().describe('For quantize: "1/16", "1/8T" (triplet), "1/8." (dotted), or beats'),
        strength: z.number().optional().describe('For quantize: 0..1 (default 1)'),
        filter: NOTE_FILTER,
        semitones: z.number().int().optional(),
        set: z.number().optional(),
        add: z.number().optional(),
        beats: z.number().optional(),
        scale: z.number().optional(),
        notes: z.array(z.object({ pitch: z.number().int(), beat: z.number(), length: z.number(), velocity: z.number().int().optional() })).optional(),
        timing: z.union([z.string(), z.number()]).optional().describe('For humanize: +- start range, beats or a grid like "1/64"'),
        velocity: z.number().optional().describe('For humanize: +- velocity range, 1-127 units'),
        length: z.union([z.string(), z.number()]).optional().describe('For fixedLength: the length; for humanize: +- length range. Beats or a grid like "1/16"'),
        seed: z.number().int().optional().describe('For humanize: same seed, same result'),
        mode: z.enum(['legato', 'overlapCorrection', 'both']).optional().describe('For legato (default legato)'),
        overlap: z.union([z.string(), z.number()]).optional().describe('For legato: beats (or grid) past the next note; negative leaves a gap'),
        root: z.union([z.string(), z.number().int()]).optional().describe('For scale: "C", "F#", "Bb" or 0-11'),
        scaleType: z.enum(Object.keys(SCALES)).optional().describe('For scale, with root (default major)'),
        pitchClasses: z.array(z.number().int().min(0).max(11)).optional().describe('For scale: the allowed pitch classes, 0 = C'),
        direction: z.enum(['nearest', 'up', 'down']).optional().describe('For scale (default nearest)'),
        smart: z.boolean().optional().describe('For scale: avoid snapping neighbouring notes onto one tone'),
      }),
    ),
  },
  guard(async ({ track, ops }) => {
    const prepared = await prepareNoteOps(ops, () => call('songKey', {}));
    const r = await call('editNotes', { track, ops: prepared.ops });
    for (const p of r.parts || []) for (const n of p.notes) if (typeof n.pitch === 'number') n.note = noteName(n.pitch);
    if (prepared.keys.length) r.scaleKeys = prepared.keys;
    return r;
  }),
);

server.tool(
  'live_select_track',
  'Select a track by exact name in the running Studio One, so that selection-based commands (live_command) act on it. Replaces the selection unless exclusive is false.',
  { name: z.string(), exclusive: z.boolean().optional() },
  guard((a) => call('selectTrack', a)),
);

server.tool(
  'live_transport',
  'Press a transport button in the running Studio One and return the resulting transport state.',
  {
    action: z.enum(['play', 'stop', 'record', 'togglePlay', 'returnToZero', 'rewind', 'forward', 'loopStart', 'loopEnd', 'toggleLoop', 'toggleClick', 'togglePrecount', 'togglePreroll', 'locateSelection']),
  },
  guard((a) => call('transport', a)),
);

server.tool(
  'live_set_transport',
  'Set transport values in the running Studio One: tempo (bpm), playhead position (seconds), loop / precount / preroll on or off. Returns the resulting transport state.',
  {
    tempo: z.number().optional(),
    position_seconds: z.number().optional(),
    position_bars: z.string().optional().describe('Bar position like "9.1.1.0" (bar.beat.sixteenth.tick); alternative to position_seconds'),
    loop: z.boolean().optional(),
    precount: z.boolean().optional(),
    preroll: z.boolean().optional(),
  },
  guard(({ position_seconds, position_bars, ...a }) => call('setTransport', { ...a, positionSeconds: position_seconds, positionBars: position_bars })),
);

// Marker names, live from the marker track (MCP Track Edit task); if the task is
// not there, from the last save by position.
async function markerNames() {
  try {
    return (await trackTask(call, { op: 'markers' })).markers;
  } catch {
    try {
      const { fileUrl } = await call('song');
      return fileUrl && existsSync(fileURLToPath(fileUrl)) ? readSong(fileURLToPath(fileUrl)).markers : [];
    } catch {
      return [];
    }
  }
}

async function liveMarkers(result) {
  const names = await markerNames();
  return {
    ...result,
    markers: result.markers.map((m) => {
      const hit = names.find((x) => Math.abs(x.seconds - m.seconds) < 0.01);
      return { ...m, name: hit ? hit.name : null };
    }),
  };
}

server.tool(
  'live_markers',
  'Markers of the song open in Studio One right now: number, position (seconds and bar display) and name. Briefly moves the playhead to read them and puts it back; refuses while playing. Only markers 1-20 are visible.',
  {},
  guard(async () => liveMarkers(await call('markers'))),
);

server.tool(
  'live_add_marker',
  'Add a marker in the running Studio One at a position (seconds or bars; default: the playhead), optionally named. The playhead is left where it was.',
  { seconds: z.number().optional(), at: z.union([z.number(), z.string()]).optional().describe('Seconds or bars like "9.1.1.0" (instead of seconds)'), name: z.string().optional() },
  guard(async ({ seconds, at, name }) => {
    const where = at !== undefined ? await toSeconds(call, at) : seconds;
    if (!name) return liveMarkers(await call('addMarker', { seconds: where }));
    // Marker/Insert Named takes its name as an argument (no dialog when given).
    const { transport } = await call('song');
    try {
      if (where !== undefined) await call('setTransport', { positionSeconds: where });
      const r = await call('command', { category: 'Marker', name: 'Insert Named', args: ['Name', name] });
      if (!r.executed) throw new Error('Marker/Insert Named did not run');
    } finally {
      await call('setTransport', { positionSeconds: transport.position.seconds });
    }
    return liveMarkers({ added: true, seconds: where ?? transport.position.seconds, name, markers: (await call('markers')).markers });
  }),
);

server.tool(
  'live_rename_marker',
  'Rename a marker in the running Studio One, by number (as live_markers numbers them) or by its current name. One live_undo reverts it.',
  { marker: z.union([z.number().int(), z.string()]), name: z.string() },
  guard(async ({ marker, name }) => {
    const r = await trackTask(call, { op: 'renameMarker', marker, name });
    return { before: r.before, name, markers: await markerNames() };
  }),
);

server.tool(
  'live_delete_marker',
  'Delete a marker in the running Studio One, by number (from live_markers) or by exact position in seconds.',
  { number: z.number().int().optional(), seconds: z.number().optional() },
  guard(async (a) => liveMarkers(await call('deleteMarker', a))),
);

server.tool(
  'live_select_events',
  'Select all events on the named track(s), or on every track, or clear the event selection. Then use live_command for selection-based edits, e.g. Event/Mute Events, Event/Unmute Events, Event/Toggle Mute, Edit/Split at Cursor, Event/Quantize, Event/Transpose Events Up, Track/Activate Next Layer (switch takes), Edit/Undo.',
  {
    track: z.string().optional(),
    tracks: z.array(z.string()).optional(),
    all: z.boolean().optional(),
    none: z.boolean().optional().describe('Deselect all events'),
  },
  guard((a) => call('selectEvents', a)),
);

const TIME = z.union([z.number(), z.string()]).describe('Seconds (number) or a bar position string like "9.1.1.0"');

server.tool(
  'live_set_loop',
  'Set the loop range in the running Studio One (start/end in seconds or as bars like "9.1.1.0"), and optionally turn looping on or off. Returns the transport state.',
  { start: TIME.optional(), end: TIME.optional(), enable: z.boolean().optional() },
  guard((a) => call('setLoop', a)),
);

server.tool(
  'live_takes',
  "A track's takes (layers) in the running Studio One: list them (with their names from the last save), switch to the next/previous take or to take N (goto, 1-based), add an empty take or duplicate the active one (each one live_undo), unpack all takes to separate tracks, or recall a retrospective recording (instrument tracks: what you played while not recording). Returns the number of takes and the names of the clips now playing. Takes do not wrap: next on the last take (or previous on the first) changes nothing.",
  {
    track: z.string(),
    action: z.enum(['list', 'next', 'previous', 'goto', 'add', 'duplicate', 'unpack', 'retrospective']).optional(),
    take: z.number().int().optional().describe('For goto: 1-based take number'),
  },
  guard(async (a) => {
    const r = await call('takes', a);
    if ((a.action || 'list') !== 'list') return r;
    try {
      const { fileUrl } = await call('song');
      const saved = fileUrl && existsSync(fileURLToPath(fileUrl)) ? readSong(fileURLToPath(fileUrl)).tracks.find((t) => t.name === a.track) : null;
      if (saved?.layers) r.saved = { takes: saved.layers.map((l) => l.name), active: saved.layers.findIndex((l) => l.active) + 1 };
    } catch {
      // names are a bonus; the live answer stands without them
    }
    return r;
  }),
);

server.tool(
  'live_save',
  'Save the song open in Studio One (File/Save), or save it as a new version (File/Save New Version) to keep the old one.',
  { new_version: z.boolean().optional() },
  guard(({ new_version }) => call('save', { newVersion: !!new_version })),
);

server.tool(
  'live_undo',
  "Undo the last edit(s) in the running Studio One. Returns done (how many steps ran; a refused undo counts 0) and undid: what each step changed, e.g. \"Mixtool removed from Guitar\". Studio One does not give scripts its own step titles, so undid comes from comparing the song before and after. Right after live_add_plugin, one live_undo takes that plug-in off. Otherwise read undid rather than counting steps: mixer changes (volume, monitor, plug-in parameters, automation mode...) are recorded late and merge, so an undo can land on one of those instead of the edit you just made. Undo again until your edit is gone.",
  { steps: z.number().int().optional() },
  guard((a) => undo(call, a)),
);

server.tool(
  'live_redo',
  'Redo edit(s) in the running Studio One.',
  { steps: z.number().int().optional() },
  guard((a) => call('redo', a)),
);

server.tool(
  'live_track_state',
  "Toggle a track's arm / monitor / mute / solo, hide it, or duplicate it, by track name; showAll unhides every track. Returns the track's mixer channel afterwards. The track selection is restored. Mute is not on Studio One's undo stack: revert it by toggling again, since live_undo would undo the edit before it.",
  { track: z.string().optional(), action: z.enum(['arm', 'monitor', 'mute', 'solo', 'hide', 'duplicate', 'showAll']) },
  guard((a) => call('trackState', a)),
);

server.tool(
  'live_edit_events',
  'Edit events (audio clips or instrument parts) on one track in the running Studio One: mute, unmute, toggleMute, quantize, transposeUp/Down (instrument parts), split / trimStart / trimEnd at a time (seconds or bars), merge, delete, move one event so it starts at a time, or gain (audio event gain: db sets each event to that many dB, add_db adds to each; instrument parts are skipped; one live_undo reverts it). Without a filter it acts on ALL events on the track. To act on some of them, pass events (numbers in time order or names, as live_events lists them; a name must match exactly one event) and/or from / to (events that START in [from, to)); both together must both match. Returns the events it selected, the track\'s events afterwards, and a warning if the result does not look like the edit asked for. Use live_undo to revert.',
  {
    track: z.string(),
    action: z.enum(['mute', 'unmute', 'toggleMute', 'quantize', 'transposeUp', 'transposeDown', 'split', 'trimStart', 'trimEnd', 'merge', 'delete', 'move', 'gain']),
    at: TIME.optional().describe('Required for split, trimStart, trimEnd (the cut point) and move (the new start)'),
    events: z.union([z.number().int(), z.string(), z.array(z.union([z.number().int(), z.string()]))]).optional().describe('Only these events: number(s) from live_events, or name(s)'),
    from: TIME.optional().describe('Only events starting at or after this position'),
    to: TIME.optional().describe('Only events starting before this position'),
    db: z.number().optional().describe('gain: set each event\'s gain to this many dB'),
    add_db: z.number().optional().describe('gain: add this many dB to each event\'s gain'),
    ripple: z.boolean().optional().describe('Turn ripple edit on for this edit (a delete or trim pulls the later events on the track along), then off'),
  },
  guard((a) => editEvents(call, a)),
);

const EVENT_FILTER = {
  events: z.union([z.number().int(), z.string(), z.array(z.union([z.number().int(), z.string()]))]).optional().describe('Only these events: number(s) from live_events, or name(s)'),
  from: TIME.optional().describe('Only events starting at or after this position'),
  to: TIME.optional().describe('Only events starting before this position'),
};

server.tool(
  'live_fades',
  "Fades and crossfades on a track's audio events in the running Studio One. list: each audio event's fade in/out (length in seconds, type, bend) and which events overlap and whether the overlap is crossfaded. crossfade: crossfade every overlapping pair (the right event starts inside the left one); without length each crossfade fits the overlap, with length (seconds) it has that length. removeCrossfades: set both fades of each overlapping pair to 0. fade: fade_in and/or fade_out (seconds) on each event. type and bend (Studio One's own fade type number and curve bend, as list shows them) reshape the fades. Without a filter (events, from/to) it acts on all of the track's events; instrument parts are skipped. Each change is one live_undo.",
  {
    track: z.string(),
    action: z.enum(['list', 'crossfade', 'removeCrossfades', 'fade']).optional(),
    ...EVENT_FILTER,
    length: z.number().optional().describe('crossfade: length in seconds (default: the overlap)'),
    fade_in: z.number().optional().describe('fade: fade-in length in seconds (0 removes it)'),
    fade_out: z.number().optional().describe('fade: fade-out length in seconds (0 removes it)'),
    type: z.number().int().optional().describe('Fade type number, as list reports it'),
    bend: z.number().optional().describe('Fade curve bend, as list reports it'),
  },
  guard((a) => liveFades(call, a)),
);

server.tool(
  'live_time_edit',
  'Edit time across the whole song in the running Studio One. deleteTime {start, end}: remove that stretch from every track, with markers and arranger sections, and pull everything after it back. insertSilence {start, end}: insert that much empty time at start on every track and push everything later. Positions are seconds or bars like "9.1.1.0"; the loop range is used for the command and put back. One live_undo reverts either. ripple {on}: turn Studio One\'s ripple edit mode on or off (it cannot be read back; live_edit_events ripple: true does one edit with it). Studio One 5.5 has no shuffle mode.',
  {
    action: z.enum(['deleteTime', 'insertSilence', 'ripple']),
    start: TIME.optional(),
    end: TIME.optional(),
    on: z.boolean().optional().describe('ripple: true turns ripple edit on, false off'),
  },
  guard((a) => timeEdit(call, a)),
);

server.tool(
  'live_add_track',
  'Add a track to the song open in Studio One: audioMono (default), audioStereo, instrument, folder or automation.',
  { type: z.enum(['audioMono', 'audioStereo', 'instrument', 'folder', 'automation']).optional() },
  guard((a) => call('addTrack', a)),
);

server.tool(
  'live_meters',
  'Peak meters of every mixer channel in dB (-144 = silence). With duration_ms, samples repeatedly (e.g. while playing) and returns the highest peak per channel, plus which channels clipped (above -0.1 dB). With inputs: true, meters the hardware input channels of Song Setup instead ("Channel 1".., floor -60 dB), and lists which carried signal: the way to find which input a microphone is on, whatever track inputs are set to.',
  { duration_ms: z.number().int().optional(), inputs: z.boolean().optional().describe('Meter the hardware inputs instead of the mixer channels') },
  guard(({ duration_ms, inputs }) => (inputs ? inputMeters(call, duration_ms) : sampleMeters(call, 'meters', duration_ms))),
);

// Which rack the plug-in tools act on: a mixer channel's inserts, or an
// instrument track's Note FX (Arpeggiator, Chorder, Repeater, Input Filter).
const RACK = z
  .enum(['inserts', 'notefx'])
  .optional()
  .describe('"inserts" (default): a mixer channel\'s plug-ins. "notefx": an instrument track\'s Note FX; channel is then the instrument track\'s name');
// Bridge calls for Note FX: an older device's "unknown op" says to reinstall.
const nfx = noteFxBridge(call);

server.tool(
  'live_inserts',
  'Plug-ins on each mixer channel of the running Studio One (or one channel): slot, plug-in name, bypassed; plus the channel\'s bypass-all switch. With rack "notefx": the Note FX on each instrument track (or the one named in channel), with slot, key ("Slot01"), name and bypassed.',
  { channel: z.string().optional(), rack: RACK },
  guard(({ rack, ...a }) => (rack === 'notefx' ? nfx('noteFx', a.channel === undefined ? {} : { track: a.channel }) : call('inserts', a))),
);

server.tool(
  'live_plugins',
  'The plug-ins installed in the running Studio One, by name (PreSonus, VST and AU), optionally filtered: audio effects (default; the names live_add_plugin and live_add_send take), instruments (kind "instrument"; the names live_add_instrument_track takes) or Note FX (kind "note"; the names live_add_plugin takes with rack "notefx"). For Note FX it also lists, as unavailable, the PreSonus Note FX this Studio One edition does not offer.',
  { filter: z.string().optional(), kind: z.enum(['effect', 'instrument', 'note']).optional() },
  guard((a) => (a.kind === 'note' ? notePlugins(call, a) : call('plugins', a, { timeoutMs: 10000 }))),
);

server.tool(
  'live_add_plugin',
  "Add a plug-in by name (from live_plugins) to a channel's inserts in the running Studio One, or with rack \"notefx\" a Note FX (live_plugins kind \"note\", e.g. \"Arpeggiator\", \"Input Filter\") to an instrument track. Returns the rack afterwards. One live_undo removes it (the add goes through the MCP Track Edit task). A PreSonus Note FX that this Studio One edition does not include is refused with that reason.",
  {
    channel: z.string().describe('Exact channel label; with rack "notefx", the instrument track name'),
    plugin: z.string().describe('Plug-in name, e.g. "Pro EQ", "Compressor", "Room Reverb"; a Note FX for rack "notefx"'),
    rack: RACK,
  },
  guard(({ rack, ...a }) => (rack === 'notefx' ? addNoteFx(nfx, { track: a.channel, plugin: a.plugin }) : addInsert(call, a))),
);

server.tool(
  'live_remove_plugin',
  "Remove the plug-in in one insert slot of a channel in the running Studio One (slot from live_inserts, 0 = first). The rack is read again to check it went; returns the inserts left. One live_undo puts it back in its slot. For a Note FX use live_remove_note_fx.",
  { channel: z.string().describe('Exact channel label'), slot: z.number().int().min(0) },
  guard((a) => removePlugin(call, a)),
);

server.tool(
  'live_move_insert',
  "Move a plug-in to another insert slot on the same channel, settings included, e.g. from 3 to 0 to put a gain stage first in the chain. Slots are as live_inserts numbers them (0 = first); the others shift along. Studio One's scripts cannot reorder inserts, so this SAVES the song, closes it, writes the new order and reopens it (keeping a \"before-move-insert\" backup beside it). That empties the undo history: to put it back, move it the other way.",
  { channel: z.string().describe('Exact channel label'), from: z.number().int().min(0).describe('Slot it is in now'), to: z.number().int().min(0).describe('Slot it should end up in') },
  guard((a) => moveInsert(call, a)),
);

server.tool(
  'live_add_send',
  "Add a send to a channel in the running Studio One. With plugin: Studio One makes a new FX channel with that plug-in (by name, from live_plugins) and a send to it, e.g. a reverb or delay send; returns the FX channel and the channel's sends (set the level with live_set_send). Not reliably undone by live_undo, so ask before adding when the user has not clearly asked for it. With to: a send to a bus or FX channel that already exists. Studio One's scripts cannot add one, so this stops the transport, saves, closes the song, writes the send into the file and reopens it, as live_reload_song does (about 10-30 s; undo history is lost; the old file is kept as \"<song> before-send.song.bak\"). A send already there has its level / pre-fader set instead. Returns the channel's sends from the reopened song. Give plugin or to, not both.",
  {
    channel: z.string().describe('Exact channel label'),
    plugin: z.string().optional().describe('Effect for a new FX channel, e.g. "Room Reverb", "Analog Delay"'),
    to: z.string().optional().describe('Label of an existing bus or FX channel to send to'),
    level_db: z.number().max(10).optional().describe('With to: send level in dB (default -inf, i.e. silent until raised)'),
    prefader: z.boolean().optional().describe('With to: pre-fader send'),
  },
  guard(({ channel, plugin, to, level_db, prefader }) => {
    if (!plugin === !to) throw new Error('Give plugin (a new FX channel) or to (an existing bus or FX channel), not both');
    if (plugin && (level_db !== undefined || prefader !== undefined)) throw new Error("level_db and prefader go with to; set a new FX send's level with live_set_send");
    return to ? liveAddSendTo(call, { channel, to, level_db, prefader }) : addFxSend(call, { channel, plugin });
  }),
);

server.tool(
  'live_add_instrument_track',
  'Add an instrument track in the running Studio One with a new instance of an instrument (by name, from live_plugins with kind "instrument", e.g. "Mai Tai", "Presence"), or with a Multi Instrument loaded from a preset (multi_instrument: a name from fx_chains with kind "multi", e.g. "Split/80s Dream"), optionally named. One live_undo removes the track and the instrument. Multi Instruments cannot be built from separate instruments here: Studio One 5.5 gives scripts no way to combine them.',
  {
    instrument: z.string().optional(),
    multi_instrument: z.string().optional().describe('Instead of instrument: a Multi Instrument preset'),
    name: z.string().optional().describe('Track name (default: the instrument or preset name)'),
  },
  guard(({ instrument, multi_instrument, name }) => {
    if (!instrument === !multi_instrument) throw new Error('give instrument (a plug-in name) or multi_instrument (a Multi Instrument preset from fx_chains kind "multi"), not both');
    return multi_instrument ? liveAddMultiInstrument(call, { preset: multi_instrument, name }) : addInstrumentTrack(call, { instrument, name });
  }),
);

server.tool(
  'live_load_sounds',
  SOUNDS_HELP + 'For the song open in Studio One, which has no way to load a preset without a dialog: this stops the transport, SAVES the song, closes it, writes the sounds into the file (keeping the old one as "<song> before-sounds.song.bak"), and opens it again (about 10-30 s). Undo history is lost. Everything is checked before the song is closed. Afterwards play it and check live_meters: a full kit is louder than an empty one.',
  { sounds: SOUNDS },
  guard(({ sounds }) => liveLoadSounds(call, sounds, { resolveSongPath: (s) => resolveSong(s).path })),
);

const PORT = z.union([z.number().int().min(1), z.string()]);
const OUTPUTS = z
  .array(
    z.object({
      track: z.string().describe('Instrument track name'),
      outputs: z.union([z.literal('all'), z.array(PORT).min(1)]).describe('Outputs to turn on: port numbers from 1 or labels as song_instrument_outputs lists them ("Impact St 2", "Impact M 1"), or "all". One already on is left as it is.'),
      pads: z
        .array(z.object({ note: z.number().int().min(0).max(127).describe('MIDI note of the pad (36 is C1)'), output: PORT.describe('An output that is on, or turned on by this request') }))
        .optional()
        .describe('Impact only: send the pad on each note to an output, e.g. the kick to its own channel'),
    }),
  )
  .min(1);
const OUTPUTS_HELP =
  "Turn on an instrument's extra outputs (Impact has 16 stereo and 16 mono; most instruments have one), so that each gets its own mixer channel, labelled with the output's name and routed where the instrument's first channel goes. For Impact, pads routes pads onto them; live_load_sounds and song_load_sounds put every pad back on output 1 unless pad_outputs is keep. Studio One's scripts cannot turn outputs on, so this edits the song file. ";

server.tool(
  'song_instrument_outputs',
  "Every output of each instrument track's instrument in a saved song (or one track): port number, label, mono or stereo, whether it is on and the mixer channel it feeds. Reflects the last save.",
  { song: z.string().describe('Song title or .song path'), track: z.string().optional().describe('One instrument track') },
  guard(({ song, track }) => songOutputs(readFileSync(resolveSong(song).path), track)),
);

server.tool(
  'song_enable_outputs',
  OUTPUTS_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_enable_outputs; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-outputs.song.bak".',
  { song: z.string().describe('Song title or .song path'), outputs: OUTPUTS },
  guard(({ song, outputs }) => fileEnableOutputs(resolveSong(song).path, outputs)),
);

server.tool(
  'live_enable_outputs',
  OUTPUTS_HELP + 'For the song open in Studio One: this stops the transport, SAVES the song, closes it, writes the outputs into the file (keeping the old one as "<song> before-outputs.song.bak"), and opens it again (about 10-30 s). Undo history is lost. Everything is checked before the song is closed.',
  { outputs: OUTPUTS },
  guard(({ outputs }) => liveEnableOutputs(call, outputs)),
);

const ROUTES = z
  .array(z.object({ channel: z.string().describe('Channel label (track, instrument, bus or FX channel)'), to: z.string().describe('Bus, FX channel or output label; "main" is the main out') }))
  .describe("Set each channel's output");
const SENDS = z
  .array(
    z.object({
      channel: z.string().describe('Channel label to send from'),
      to: z.string().describe('Existing bus or FX channel label'),
      level_db: z.number().max(10).optional().describe('Send level in dB (default -inf, i.e. silent until raised)'),
      prefader: z.boolean().optional(),
    }),
  )
  .describe('Add a send to an existing bus or FX channel; one that already exists there has its level / pre-fader set instead');
const MIX_HELP =
  'Routes and sends are written into Devices/audiomixer.xml by channel label (song_mixer lists them); a change that would make a loop, or a label that is ambiguous, is refused before anything is written. ';

server.tool(
  'song_mixer',
  "The mixer of a saved song: every channel (audio, instrument, bus, fx, output), where its output goes and its sends with levels in dB. Reflects the last save. For the running song's levels use live_channels / live_sends.",
  { song: z.string().describe('Song title or .song path') },
  guard(({ song }) => songMixer(readFileSync(resolveSong(song).path))),
);

server.tool(
  'song_mix_edit',
  MIX_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_reload_song; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-mix.song.bak".',
  { song: z.string().describe('Song title or .song path'), routes: ROUTES.optional(), sends: SENDS.optional() },
  guard(({ song, routes, sends }) => fileMixEdit(resolveSong(song).path, { routes, sends })),
);

const CHORDS = z
  .array(
    z.object({
      chord: z.string().describe('Chord name like "Am7", "Bbmaj7", "F#m7b5", "Csus4"'),
      at: TIME.describe('Where it starts: bars like "5" or "5.3" (bar 5, beat 3), or seconds'),
      until: TIME.optional().describe('Where it ends (default: where the next chord starts; the last chord runs to the end of its bar)'),
    }),
  )
  .describe(`The chords, replacing everything on the chord track. Qualities: ${QUALITIES.join(', ')}. Slash chords are not written yet.`);
const CHORD_HELP =
  "Writes the song's chord track (Song/song.xml), replacing what is on it: give chords, or from_notes to fill it with the chords song_chords analyze estimates from the notes (one per bar, or half bar), or clear. The song needs a chord track in its file: in Studio One, View > Open Chord Track, add any chord and save once (Studio One 5.5 writes none until then). Chord roots are spelled in the song's key. ";

server.tool(
  'song_chords',
  "A saved song's chord track (each chord with bar, beat, seconds and length) and key signatures. With analyze, also estimates the key and one chord per bar (or half bar) from the instrument notes, drum tracks left out (or only `tracks`); song_chord_edit from_notes writes that estimate onto the chord track. Reflects the last save.",
  {
    song: z.string().describe('Song title or .song path'),
    analyze: z.boolean().optional().describe('Also estimate key and chords from the notes'),
    tracks: z.array(z.string()).optional().describe('With analyze: only tracks whose name contains one of these (default: every instrument track but drums)'),
    half_bars: z.boolean().optional().describe('With analyze: one chord per half bar instead of per bar'),
  },
  guard(({ song, analyze, tracks, half_bars }) => songChords(resolveSong(song).path, { analyze, tracks, half: half_bars })),
);

server.tool(
  'song_chord_edit',
  CHORD_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_reload_song with chords; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-chords.song.bak".',
  {
    song: z.string().describe('Song title or .song path'),
    chords: CHORDS.optional(),
    from_notes: z.boolean().optional().describe('Fill the chord track from the notes (see song_chords analyze)'),
    tracks: z.array(z.string()).optional().describe('With from_notes: only tracks whose name contains one of these'),
    half_bars: z.boolean().optional().describe('With from_notes: a chord per half bar'),
    clear: z.boolean().optional().describe('Remove every chord'),
  },
  guard(({ song, half_bars, ...edits }) => fileChordEdit(resolveSong(song).path, { ...edits, half: half_bars })),
);

// ---- MIDI controllers and pitch bend in parts (so-23qmu) ---------------------------
// Studio One's scripts have no call that creates controller events, so these edit
// the part's Performances/*.musicx in the saved song (format in controllers.js).

const LANE = z.union([z.number().int().min(0).max(127), z.literal('pitchbend')]).describe('A CC number (1 mod wheel, 7 volume, 11 expression, 64 sustain...) or "pitchbend"');
const NOTE_PICK = {
  pitch: z.number().int().min(0).max(127).optional().describe('Only notes of this pitch'),
  from: TIME.optional().describe('Only notes starting at or after this song position'),
  to: TIME.optional().describe('Only notes starting before this song position'),
};
const PHRASE = {
  notes: z.enum(['all', 'phrase-start', 'phrase-end']).optional().describe('Which notes: all (default), or only those after (scoop: phrase-start) / before (fall: phrase-end) a gap of at least `gap` beats'),
  gap: z.number().positive().optional().describe('Beats of silence that make a phrase boundary (default 0.5)'),
};
const CURVE = z.enum(['linear', 'exp', 'log', 'scurve']).optional();
const CONTROLLER_SHAPES = z
  .array(
    z.discriminatedUnion('shape', [
      z.object({ shape: z.literal('ramp'), controller: LANE, from: z.number().describe('Start value: 0-127, or semitones for pitchbend'), to: z.number(), start: TIME, end: TIME, curve: CURVE.describe('linear (default), exp (slow then fast), log, scurve') }).describe('A swell or fade from `from` to `to` between two song positions'),
      z.object({ shape: z.literal('vibrato'), controller: LANE.optional().describe('1 (mod wheel, default) or "pitchbend"'), min_length: z.number().positive().optional().describe('Only notes at least this many beats long (default 1)'), delay: z.number().min(0).optional().describe('Beats after the note start before it begins (default 0.5)'), rate: z.number().positive().optional().describe('Cycles per beat (default 1.5)'), depth: z.number().positive().optional().describe('CC: peak value 0-127 (default 64); pitchbend: semitones either side (default 0.25)'), fade_in: z.number().min(0).optional().describe('Beats to reach full depth (default 0.5)'), ...NOTE_PICK }).describe('Delayed vibrato on held notes, back to rest at each note end'),
      z.object({ shape: z.literal('scoop'), semitones: z.number().positive().optional().describe('How far below (default 1)'), beats: z.number().positive().optional().describe('How long the bend up takes (default 0.25)'), curve: CURVE, ...PHRASE, ...NOTE_PICK }).describe('Pitch bend up into each note from below'),
      z.object({ shape: z.literal('fall'), semitones: z.number().positive().optional().describe('How far down (default 2)'), beats: z.number().positive().optional().describe('How long the fall takes, ending at the note end (default 0.5)'), curve: CURVE, ...PHRASE, ...NOTE_PICK }).describe('Pitch bend down off the end of each note, reset after'),
      z.object({ shape: z.literal('points'), controller: LANE, points: z.array(z.object({ at: TIME, value: z.number().describe('0-127, or semitones for pitchbend') })).min(1) }).describe('Points as given; Studio One draws straight lines between them'),
    ]),
  )
  .describe('Shapes to write. Each replaces whatever its lane held over the stretch it covers, so running one again does not stack');
const CONTROLLER_EDIT = {
  track: z.string().describe('Instrument track name (or a unique part of one)'),
  part: z.number().int().min(1).optional().describe("Only this part of the track, counted from 1 in time order (default every part)"),
  bend_range: z.number().positive().max(48).optional().describe("The instrument's pitch bend range in semitones (default 2), to turn semitones into bend values"),
  shapes: CONTROLLER_SHAPES.optional(),
  remove: z
    .array(z.object({ controller: LANE, from: TIME.optional().describe('Song position; default the start of the part'), to: TIME.optional().describe('Song position, inclusive; default the end of the part') }))
    .optional()
    .describe("Points to delete: every point of the lane between from and to. Runs before shapes, so remove + points changes a stretch"),
  clear: z.array(LANE).optional().describe('Lanes to remove from the part(s) before writing'),
};
const CONTROLLER_HELP =
  'Writes MIDI controller (CC) and pitch bend points into the parts of an instrument track: swells (ramp), delayed vibrato on held notes, scoops into notes and falls off them, or points; or deletes the points of a stretch (remove). Positions are song positions (seconds, or "bar.beat"); values are 0-127, and semitones for pitch bend. Studio One\'s scripts cannot create controller events, so this edits the part in the saved song (Performances/*.musicx); notes and every other lane are kept byte for byte, and the result is read back before it is saved. Parts that share their notes (copies made with Alt-drag shared) change together. ';

server.tool(
  'song_controllers',
  "MIDI controller (CC) and pitch bend points in the parts of an instrument track: one lane per controller (cc1, cc11, cc64, pitchbend...), each point at its song position with its value (0-127; semitones for pitch bend, over bend_range). Studio One writes a MIDI step as two points at one beat and draws straight lines between points. Read from the saved song; without `song`, the last save of the song open in Studio One.",
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    track: z.string().describe('Instrument track name (or a unique part of one)'),
    part: z.number().int().min(1).optional().describe('Only this part, counted from 1'),
    bend_range: z.number().positive().max(48).optional().describe("The instrument's pitch bend range in semitones (default 2)"),
  },
  guard(async ({ song, ...opts }) => songControllers(song ? resolveSong(song).path : await openSongPath(), opts)),
);

server.tool(
  'song_controller_edit',
  CONTROLLER_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_edit_controllers; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-controllers.song.bak".',
  { song: z.string().describe('Song title or .song path'), ...CONTROLLER_EDIT },
  guard(({ song, ...edits }) => fileControllerEdit(resolveSong(song).path, edits)),
);

server.tool(
  'live_edit_controllers',
  CONTROLLER_HELP + 'For the song open in Studio One: checks the edit against the saved file, then stops the transport, saves, closes the song, writes the part(s) and reopens it, as live_reload_song does (about 10-30 s; undo history is lost; the old file is kept as "<song> before-controllers.song.bak"). With `song` naming a song that is not open, it edits that file on disk like song_controller_edit.',
  { song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'), ...CONTROLLER_EDIT },
  guard(async ({ song, ...edits }) => {
    const target = await ioTarget(song);
    if (!target.open) return fileControllerEdit(target.path, edits);
    controllerEdit(readFileSync(target.path), edits, { path: target.path }); // refuse a bad request before anything is saved or closed
    return liveEditSong(call, (buf) => controllerEdit(buf, edits, { path: target.path }), { backupAs: 'controllers' });
  }),
);

// ---- Notes in parts, in the saved song (so-5nm.3, ported from studio-one-file) ------
// The file path for notes: add, delete and change them in the part's
// Performances/*.musicx (format in notefile.js). live_add_notes / live_edit_notes
// work on the open song through the bridge; this works with no Studio One running.

// A pitch: a MIDI number, a note name ("C1") or one of the track's pitch names ("Kick").
const PITCH = z
  .union([z.number().int().min(0).max(127), z.string()])
  .describe('MIDI note number (60 is C3 in Studio One), a note name like "C1" or "F#1", or one of the track\'s pitch names ("Kick", "Snare", "Closed HiHat"; song_pitch_names lists them)');

const NOTE_EDIT = {
  track: z.string().describe('Instrument track name (or a unique part of one)'),
  part: z.number().int().min(1).optional().describe('The part, counted from 1 in time order. Needed for delete and update when the track has more than one part; an add without it goes to the part that covers its position'),
  add: z
    .array(
      z.object({
        at: TIME.describe('Song position: seconds, or "bar.beat" / "bar.beat.sixteenth"'),
        pitch: PITCH,
        length: z.number().positive().describe('Length in beats (quarter notes)'),
        velocity: z.number().min(1).max(127).optional().describe('1-127 (default 100)'),
      }),
    )
    .optional()
    .describe('Notes to add; each gets the next free id'),
  delete: z.array(z.number().int()).optional().describe('Ids of notes to delete, as song_part_notes lists them'),
  update: z
    .array(
      z.object({
        id: z.number().int().describe('The note, by its id from song_part_notes'),
        at: TIME.optional().describe('New song position'),
        pitch: PITCH.optional(),
        length: z.number().positive().optional().describe('New length in beats'),
        velocity: z.number().min(1).max(127).optional(),
      }),
    )
    .optional()
    .describe('Notes to change; fields left out stay as they are'),
};
const NOTE_HELP =
  "Adds, deletes and changes notes in an instrument part, in the saved song's own file for the part (Performances/*.musicx): ids are the note ids song_part_notes lists, positions are song positions, lengths are beats. Ids are kept, a new note gets the next free one, and every note and controller the edit does not touch is kept byte for byte; the result is read back before it is saved. A note has to start inside a part (this does not make or lengthen parts). Parts that share their notes change together. ";

server.tool(
  'song_part_notes',
  'The notes of an instrument track in a saved song, part by part, each with its id (for song_note_edit and live_reload_song notes), pitch, velocity 1-127, song position and length. Without `song`, the last save of the song open in Studio One.',
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    track: z.string().describe('Instrument track name (or a unique part of one)'),
    part: z.number().int().min(1).optional().describe('Only this part, counted from 1'),
  },
  guard(async ({ song, ...opts }) => songPartNotes(song ? resolveSong(song).path : await openSongPath(), opts)),
);

server.tool(
  'song_note_edit',
  NOTE_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_reload_song with notes, or live_edit_notes; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-notes.song.bak".',
  { song: z.string().describe('Song title or .song path'), ...NOTE_EDIT },
  guard(({ song, ...edits }) => {
    const path = resolveSong(song).path;
    return fileNoteEdit(path, resolveNoteEdit(readFileSync(path), edits));
  }),
);

// ---- Patterns (so-97c.4) ------------------------------------------------------------
// Studio One 5.5.2 scripts can convert a part to a pattern but cannot reach its
// steps, length or variations (so-97c.1), so patterns are written into the saved
// song: a MusicPatternPart in song.xml, its clip in mediapool.xml, its variations
// in Performances/<track>/<name>(n).pattern.

const PATTERN_NOTES = z
  .array(
    z.object({
      step: z.number().int().min(1).describe('Step number, from 1'),
      pitch: PITCH.describe('The drum lane: a MIDI note number (36 kick, 38 snare, 42 closed hat in GM), a note name like "C1", or one of the track\'s pitch names ("Kick", "Snare")'),
      velocity: z.number().min(1).max(127).optional().describe('1-127, default 100'),
      muted: z.boolean().optional().describe('The step is there but switched off'),
    }),
  )
  .describe('Every note of the variation; replaces the ones it had');
const PATTERN_EDIT = {
  track: z.string().describe('Instrument track name'),
  part: z.number().int().min(1).optional().describe('Which pattern part to change, counted from 1 in time order (song_patterns lists them); needed when the track has more than one'),
  create: z
    .object({
      at: TIME.describe('Where the new pattern part starts: seconds or "bar.beat"'),
      name: z.string().optional().describe('Name of the part (default the track name)'),
    })
    .optional()
    .describe('Make a new pattern part instead of changing one'),
  steps: z.number().int().min(1).max(128).optional().describe('Steps in every variation (default 16 for a new pattern)'),
  step_length: z.number().positive().max(4).optional().describe('Length of a step in beats, for every variation: 0.25 = 16th (default), 0.5 = 8th, 0.125 = 32nd'),
  melodic: z.boolean().optional().describe('Melodic mode instead of drum mode, for every variation'),
  variations: z
    .array(
      z.object({
        title: z.string().optional().describe('Default: the old title, or "Variation n"'),
        steps: z.number().int().min(1).max(128).optional(),
        step_length: z.number().positive().max(4).optional(),
        melodic: z.boolean().optional(),
        notes: PATTERN_NOTES.optional().describe('Every note of the variation; left out keeps the notes it had'),
      }),
    )
    .optional()
    .describe('The whole list of variations, in order. Entry n keeps the id, title and notes of the variation n that was there unless it gives new ones; variations past the end of the list are deleted. A new pattern gets one empty variation without it'),
  active: z.union([z.number().int().min(1), z.string()]).optional().describe('The variation the part plays: a number from 1 or a title'),
  length: z.number().positive().optional().describe('Length of the part in beats; it loops its variation to fill it (default for a new pattern: one pass of the variation)'),
};
const PATTERN_HELP =
  "Creates pattern parts (Studio One's drum/step sequencer) on an instrument track, and sets their steps, length and variations, in the saved song: the part in Song/song.xml, its clip in the media pool, its variations in Performances/<track>/<name>(n).pattern. Studio One's scripts cannot reach a pattern's steps (convert a part to a pattern live with live_command \"Instrument Parts/Convert Part to Pattern\" on a selection). Variation ids are kept, so parts that play one still do; every step of a variation it does not replace is kept as it was. The result is read back before it is saved. Parts that share a pattern change together. ";

server.tool(
  'song_patterns',
  "The pattern parts of a saved song (Studio One's step-sequencer parts): per instrument track, each part's position, length, the variation it plays, and every variation with its steps, step length and notes (step from 1, pitch, velocity 1-127, muted). Without `song`, the last save of the song open in Studio One.",
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    track: z.string().optional().describe('Only this instrument track (default: every track that has patterns)'),
    part: z.number().int().min(1).optional().describe('With track: only this pattern part, counted from 1 in time order'),
  },
  guard(async ({ song, ...opts }) => songPatterns(song ? resolveSong(song).path : await openSongPath(), opts)),
);

server.tool(
  'song_pattern_edit',
  PATTERN_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_reload_song with patterns; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-patterns.song.bak".',
  { song: z.string().describe('Song title or .song path'), edits: z.array(z.object(PATTERN_EDIT)).min(1).describe('Pattern edits, applied in order') },
  guard(({ song, edits }) => {
    const path = resolveSong(song).path;
    const buf = readFileSync(path);
    return filePatternEdit(path, edits.map((e) => resolvePatternEdit(buf, e)));
  }),
);

// ---- Pitch names / drum maps (so-97c.6) ---------------------------------------------
// A track's pitch names can be read live (the bridge's pitchNames op), but no
// script call puts names on a track (so-97c.1), so they are written into the
// saved song: the track's <Music.PitchNameList x:id="pitchNameFallbacks"> in
// Song/song.xml (format in pitchnames.js). Note and pattern tools take a pitch
// name wherever they take a pitch.

const PITCH_NAME_EDIT = {
  track: z.string().describe('Instrument track name'),
  set: z.string().optional().describe('Replace the track\'s names with this pitch-name set: a name from pitch_name_sets (e.g. "GM Drums") or a .pitchlist file path'),
  clear: z.boolean().optional().describe('Remove the track\'s names first'),
  names: z
    .array(
      z.object({
        pitch: z.union([z.number().int().min(0).max(127), z.string()]).describe('MIDI note number, note name like "C1", or a name the track already has'),
        name: z.string().describe('The name to show for that pitch; "" removes its name'),
        color: z.string().optional().describe('Hex color like "#E04040"'),
      }),
    )
    .optional()
    .describe('Names to set, on top of the set (or of the names the track has)'),
  drum_mode: z.boolean().optional().describe("Open the track's editor in Drum View (true), which lists the named pitches as drum lanes, or the piano roll (false)"),
};
const PITCH_NAME_HELP =
  "Applies pitch names (Studio One's drum map: what Drum View and the editor's keyboard show for each note) to an instrument track: a whole set such as GM Drums (pitch_name_sets lists them), names one by one, or Drum View on/off. Studio One's scripts can read a track's names but not set them, so this writes them into the saved song; the result is read back before it is saved. WARNING: Studio One 5.5.2 does not load names written this way. Drum View (drum_mode) takes effect, but its rows stay unnamed, and the next Studio One save removes the names (so-97c.11). Until then, the written names only serve the note and pattern tools, which take them as pitches (\"Kick\", \"Snare\") while the file still holds them. ";

server.tool(
  'pitch_name_sets',
  "Studio One's pitch-name sets (drum maps): the .pitchlist presets found in Studio One's preset folders (the factory GM Drums and any the user saved from the editor), plus a built-in GM Drums when no file of that name is there. With set: that set's names, pitch by pitch. Apply one with song_pitch_name_edit or live_edit_pitch_names.",
  { set: z.string().optional().describe('A set name (or a .pitchlist path) to list the names of') },
  guard(({ set }) => {
    if (set) {
      const s = findPitchSet(set);
      return { name: s.name, file: s.file, names: s.names.map((n) => ({ ...n, note: noteName(n.pitch) })) };
    }
    return { sets: listPitchSets().map((s) => ({ name: s.name, file: s.file, count: s.names.length })) };
  }),
);

server.tool(
  'song_pitch_names',
  "The pitch names (drum map) of the instrument tracks in a saved song: per track, whether its editor opens in Drum View and each named pitch with its note (C1 = 36) and name. Without `song`, the last save of the song open in Studio One; live_pitch_names reads the open song's names as Studio One shows them now.",
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    track: z.string().optional().describe('Only this instrument track'),
  },
  guard(async ({ song, track }) => songPitchNames(song ? resolveSong(song).path : await openSongPath(), { track })),
);

server.tool(
  'live_pitch_names',
  "The pitch names an instrument track in the running Studio One shows now (its drum map, including names its instrument publishes), each with its pitch and note (C1 = 36). Through the bridge; read-only.",
  { track: z.string().describe('Instrument track name') },
  guard(async ({ track }) => {
    let r;
    try {
      r = await call('pitchNames', { track });
    } catch (e) {
      if (/unknown op:? pitchNames/.test(String(e.message))) throw new Error('the Studio One MCP device running in Studio One predates pitch names: run npm run install-device, then restart Studio One (song_pitch_names reads the last save meanwhile)');
      throw e;
    }
    return { track: r.track, names: r.names.map((n) => ({ ...n, note: noteName(n.pitch) })) };
  }),
);

server.tool(
  'song_pitch_name_edit',
  PITCH_NAME_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_edit_pitch_names; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-pitchnames.song.bak".',
  { song: z.string().describe('Song title or .song path'), ...PITCH_NAME_EDIT },
  guard(({ song, ...edit }) => filePitchNameEdit(resolveSong(song).path, [edit])),
);

server.tool(
  'live_edit_pitch_names',
  PITCH_NAME_HELP + 'For the song open in Studio One: checks the edit against the saved file, then stops the transport, saves, closes the song, writes the names and reopens it, as live_reload_song does (about 10-30 s; undo history is lost; the old file is kept as "<song> before-pitchnames.song.bak"). With `song` naming a song that is not open, it edits that file on disk like song_pitch_name_edit.',
  { song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'), ...PITCH_NAME_EDIT },
  guard(async ({ song, ...edit }) => {
    const target = await ioTarget(song);
    if (!target.open) return filePitchNameEdit(target.path, [edit]);
    pitchNameEdits(readFileSync(target.path), [edit]); // refuse a bad request before anything is saved or closed
    return liveEditSong(call, (buf) => pitchNameEdits(buf, [edit]), { backupAs: 'pitchnames' });
  }),
);

// ---- A plug-in's saved state (so-5nm.2, ported from studio-one-file) --------------
// Text-state plug-ins (Toontrack EZdrummer 3, EZbass, EZkeys 2) edited
// parameter by parameter, and any plug-in's whole state carried between songs.

const PLUGIN_AT = {
  track: z.string().optional().describe('An instrument track, for its instrument'),
  channel: z.string().optional().describe('Instead of track: the mixer channel label of an insert'),
  slot: z.number().int().min(0).optional().describe('With channel: the insert slot, 0 = first (as live_inserts numbers them)'),
};
const PLUGIN_SET = z
  .array(
    z.object({
      path: z.string().optional().describe('The block path, as song_plugin_state lists it (e.g. "SAMPLER/HQ"); default the top level'),
      key: z.string().describe('The parameter key'),
      value: z.string().describe('The new value, as text in the state\'s own units (quotes included where the state has them)'),
      occurrence: z.number().int().min(1).optional().describe('Which one, when the same path and key repeat (default 1)'),
    }),
  )
  .min(1);
const PLUGIN_FROM = z
  .object({
    song: z.string().optional().describe('The song to take the state from (title or .song path)'),
    track: z.string().optional().describe('In that song: the instrument track'),
    channel: z.string().optional().describe('In that song: the mixer channel of an insert'),
    slot: z.number().int().min(0).optional().describe('In that song: the insert slot'),
    file: z.string().optional().describe('Instead of a song: a .vstpreset file'),
  })
  .describe('Where the state comes from: a plug-in in another song, or a .vstpreset file');
const PLUGIN_STATE_HELP =
  "Changes parameters in the saved state of a plug-in whose state is text: Toontrack EZdrummer 3, EZbass and EZkeys 2 (the only ones this edits). Paths, keys and current values come from song_plugin_state. Only that one state file in the song changes; the VST3 container around it is rebuilt with its other chunks byte for byte, and the result is read back before it is saved. ";
const TRANSPLANT_HELP =
  "Replaces a plug-in's whole saved state with another's: the same plug-in in another song, or a .vstpreset file. This is how to carry a sound built in one song into another for plug-ins whose state is opaque (Kontakt and most VST3s). The plug-in must be the same one (class id), unless force; a state made for another plug-in will not load. ";
const transplantRequest = ({ from, ...req }) => ({ ...req, from: from?.song ? { ...from, song: resolveSong(from.song).path } : from });

server.tool(
  'song_plugin_state',
  "A plug-in's saved state in a song: whether it can be edited here and, for text states (Toontrack EZdrummer 3, EZbass, EZkeys 2), every parameter with its block path, key and value. The plug-in is a track's instrument (track) or an insert (channel and slot). Without `song`, the last save of the song open in Studio One. Studio One's own plug-ins have live_plugin_params instead.",
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    ...PLUGIN_AT,
    filter: z.string().optional().describe('Only parameters whose path or key contains this'),
    limit: z.number().int().min(1).optional().describe('At most this many parameters (default 500)'),
  },
  guard(async ({ song, ...opts }) => songPluginState(song ? resolveSong(song).path : await openSongPath(), opts)),
);

server.tool(
  'song_plugin_state_edit',
  PLUGIN_STATE_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_reload_song with plugin_state; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-plugin.song.bak".',
  { song: z.string().describe('Song title or .song path'), ...PLUGIN_AT, set: PLUGIN_SET.describe('Parameters to change, in order') },
  guard(({ song, ...edits }) => filePluginStateEdit(resolveSong(song).path, edits)),
);

server.tool(
  'song_plugin_transplant',
  TRANSPLANT_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_reload_song with transplant). The old file is kept next to it as "<song> before-plugin.song.bak".',
  { song: z.string().describe('Song title or .song path of the song to change'), ...PLUGIN_AT, from: PLUGIN_FROM, force: z.boolean().optional().describe('Write it even if the plug-ins differ') },
  guard(({ song, ...req }) => filePluginTransplant(resolveSong(song).path, transplantRequest(req))),
);

// ---- Automation envelope points (so-hhn.3) ---------------------------------------
// Studio One's scripts cannot reach a live envelope's points (so-hhn.1), so these
// edit Envelopes/<channel>/<parameter>.envelopex in the saved song (format in envelopes.js).

const ENVELOPE_EDIT = {
  channel: z.string().describe('Mixer channel name, as song_envelopes lists it'),
  parameter: z.string().optional().describe('Envelope name, e.g. Volume or Pan (may be left out when the channel has one envelope)'),
  action: z.enum(['move', 'delete', 'thin']).describe('move: shift points in time and/or set or nudge their values; delete: remove them; thin: drop points that lie within `tolerance` of the straight line through their neighbours (Ramer-Douglas-Peucker), keeping the first and last of each picked run'),
  points: z.array(z.number().int().min(1)).optional().describe('The points to act on, numbered from 1 as song_envelopes lists them'),
  from: TIME.optional().describe('Or: points at or after this song position'),
  to: TIME.optional().describe('Or: points at or before this song position. Neither points nor from/to: every point (thin only; move and delete need a pick)'),
  shift: z.number().optional().describe('move: beats (quarter notes) to move the points by, negative for earlier. A point may not pass one that stays put'),
  value: z.number().min(0).max(1).optional().describe('move: set the points to this value, 0..1 as the envelope stores it (pan: 0.5 is centre)'),
  value_by: z.number().optional().describe('move: add this to each point\'s value, held to 0..1'),
  tolerance: z.number().min(0).max(1).optional().describe('thin: how far off the line (in 0..1 value units) a point may be and still go; default 0.005'),
};
const ENVELOPE_HELP =
  'Edits the points of an existing automation envelope in place: move them (in time by beats, or their values), delete them, or thin them, without recording over them in Write mode. Studio One\'s scripts cannot reach envelope points, so this edits the envelope in the saved song (Envelopes/<channel>/<parameter>.envelopex); points that do not change are kept byte for byte, and the result is read back before it is saved. Returns the envelope\'s points afterwards. ';

server.tool(
  'song_envelopes',
  'Automation envelope points in a saved song: for each envelope (channel and parameter, e.g. Vox/Volume), every point numbered from 1 with its position (beats, bar, seconds) and its value, 0..1 as Studio One stores it (pan is bipolar: 0.5 is centre). Studio One draws straight lines between points; a step is two points at one position. Without a channel: every envelope that has points; with one: that channel\'s envelopes, empty ones too. Without `song`, the last save of the song open in Studio One.',
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    channel: z.string().optional().describe('Only this channel'),
    parameter: z.string().optional().describe('Only this envelope, e.g. Volume or Pan'),
  },
  guard(async ({ song, ...opts }) => songEnvelopes(song ? resolveSong(song).path : await openSongPath(), opts)),
);

server.tool(
  'song_envelope_edit',
  ENVELOPE_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_edit_envelope; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-envelope.song.bak".',
  { song: z.string().describe('Song title or .song path'), ...ENVELOPE_EDIT },
  guard(({ song, ...edit }) => fileEnvelopeEdit(resolveSong(song).path, edit)),
);

server.tool(
  'live_edit_envelope',
  ENVELOPE_HELP + 'For the song open in Studio One: checks the edit against the saved file, then stops the transport, saves, closes the song, writes the envelope and reopens it, as live_reload_song does (about 10-30 s; undo history is lost; the old file is kept as "<song> before-envelope.song.bak"). Point numbers refer to the saved song, so read them with song_envelopes after a save. With `song` naming a song that is not open, it edits that file on disk like song_envelope_edit.',
  { song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'), ...ENVELOPE_EDIT },
  guard(async ({ song, ...edit }) => {
    const target = await ioTarget(song);
    if (!target.open) return fileEnvelopeEdit(target.path, edit);
    envelopeEdit(readFileSync(target.path), edit, { path: target.path }); // refuse a bad request before anything is saved or closed
    return liveEditSong(call, (buf) => envelopeEdit(buf, edit, { path: target.path }), { backupAs: 'envelope' });
  }),
);

// ---- Audio files and loops onto tracks (so-ooa.2) ----------------------------------
// Studio One's Song/Import File always opens a dialog and no script call takes a
// file (so-ooa.1), so these write the clip and event into the saved song (audioimport.js).

const IMPORT_AUDIO = {
  file: z.string().describe('Absolute path of a WAV or AIFF file (a loop from the Browser, Musicloops or a sound set counts if it is a .wav/.aif). The song refers to it where it is; Media/Copy External Files gathers it into the song folder'),
  track: z.string().describe('Audio track name'),
  position: TIME.optional().describe('Where the event starts: seconds (number) or a bar position like "9" or "9.3.1" (default the song start)'),
  name: z.string().optional().describe('Event name (default the file name without its extension)'),
};
const IMPORT_HELP =
  'Put an audio file or WAV/AIFF loop on an audio track at a song position, as dragging it in from the Browser does: the file is added to the song\'s pool (reused when it is already there) and an audio event of its full length is placed on the track (its active take when it has takes). Studio One\'s scripts cannot import a file (Song/Import File always opens a dialog), so this edits the saved song. Packed .audioloop files and .musicloop files are refused (for a music loop, put its notes on an instrument track with live_add_notes). Returns where the event landed, its length and the file\'s format, and names any events it overlaps. ';

server.tool(
  'song_import_audio',
  IMPORT_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_import_audio; Studio One would overwrite this on its next save). The track must already be in the song. The old file is kept next to it as "<song> before-import.song.bak".',
  { song: z.string().describe('Song title or .song path'), ...IMPORT_AUDIO },
  guard(({ song, ...args }) => fileImportAudio(resolveSong(song).path, args)),
);

server.tool(
  'live_import_audio',
  IMPORT_HELP + 'For the song open in Studio One: with create: true, a track of that name that is not there yet is added first (mono or stereo to match the file) through Track/Add Audio Track and renamed. Then it checks the request against the saved file, stops the transport, saves, closes the song, writes the clip and event and reopens it, as live_reload_song does (about 10-30 s; undo history is lost; the old file is kept as "<song> before-import.song.bak"). With `song` naming a song that is not open, it edits that file on disk like song_import_audio (create needs the song open).',
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    ...IMPORT_AUDIO,
    create: z.boolean().optional().describe('Add the audio track first when the song has no track of that name'),
  },
  guard(async ({ song, ...args }) => {
    const target = await ioTarget(song);
    if (!target.open) return fileImportAudio(target.path, args);
    return liveImportAudio(call, target.path, args);
  }),
);

// ---- MIDI files in and out (so-ooa.3) -----------------------------------------------
// Studio One's own MIDI import and export open dialogs (so-ooa.1), so the .mid is
// read and written in Node (midifile.js): import goes through the bridge's part and
// note ops, export reads the saved song.

server.tool(
  'live_import_midi',
  "Import a Standard MIDI File (.mid) into instrument tracks of the song open in Studio One: each MIDI track with notes becomes one instrument part on the Studio One track of the same name (a type 0 file, or split_channels, splits by MIDI channel as \"<name> chN\"), starting at position, where the file's beat 0 lands. A track the song does not have is added with `instrument` (a name from live_plugins kind \"instrument\"); without one that is an error, checked before anything changes. `into` puts every note on one existing track instead. Studio One's own import (Song/Import File) always opens a dialog, so the file is parsed here and the notes are written through the MCP Track Edit task, as live_create_part does. The song's tempo and time signature are not changed: the file's are returned, for live_tempo / live_time_signature. Part ends use the tempo map of the last save. One live_undo per part and per added track.",
  {
    file: z.string().describe('Absolute path of a .mid file'),
    position: TIME.optional().describe('Where the file starts: seconds or a bar like "9" (default bar 1)'),
    into: z.string().optional().describe('Put every note on this existing instrument track'),
    instrument: z.string().optional().describe('Instrument for tracks that have to be added, e.g. "Presence", "Mai Tai"'),
    split_channels: z.boolean().optional().describe('One track per MIDI channel even in a type 1 file'),
  },
  guard(async ({ file, position, into, instrument, split_channels }) => {
    if (!existsSync(file)) throw new Error(`no such file: ${file}`);
    const timeline = readSong(await openSongPath())._t;
    return importMidi(call, { file, position, into, instrument, splitChannels: !!split_channels, timeline });
  }),
);

server.tool(
  'song_export_midi',
  "Export a song's notes as a Standard MIDI File (type 1): one MIDI track per instrument track, named after it, with the song's tempo map (ramps as steps) and time signatures. tracks picks some by name; from/to (seconds or bars) keep the notes that start in that range, and the file then starts at from. Muted parts are left out unless include_muted. Read from the saved song file, since Studio One's Event/Export Selection opens a dialog: for the song open in Studio One pass save: true to save it first, else unsaved edits are not in the file. Writes <song folder>/<title>.mid unless out says where; an existing file is kept unless overwrite.",
  {
    song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'),
    out: z.string().optional().describe('Where to write the .mid (absolute path)'),
    tracks: z.array(z.string()).optional().describe('Instrument track names (default: all)'),
    from: TIME.optional(),
    to: TIME.optional(),
    include_muted: z.boolean().optional(),
    save: z.boolean().optional().describe('Save the song open in Studio One first (File/Save)'),
    overwrite: z.boolean().optional(),
  },
  guard(async ({ song, out, tracks, from, to, include_muted, save, overwrite }) => {
    const target = await ioTarget(song);
    if (save) {
      if (!target.open) throw new Error('save is for the song open in Studio One; this one is not open');
      await call('save', { newVersion: false });
    }
    return exportMidi(target.path, { out, tracks, from, to, includeMuted: !!include_muted, overwrite: !!overwrite });
  }),
);

server.tool(
  'live_reload_song',
  "The safe way to close and reopen the song open in Studio One, optionally changing it in between: stops the transport, saves (when there is anything to save), closes the song through the bridge (deferred: File/Close run from a script crashed Studio One), applies routes, sends and sounds to the saved file, opens it again and waits for it (about 10-30 s). " +
    MIX_HELP + 'sounds as in live_load_sounds. chords / chords_from_notes write the chord track as song_chord_edit does. notes add, delete and change notes as song_note_edit does (ids from song_part_notes after a save); controllers write or remove controller points as song_controller_edit does. patterns create and edit pattern parts as song_pattern_edit does. pitch_names apply pitch names (drum maps) as song_pitch_name_edit does, before notes and patterns, so those can use the new names. plugin_state sets text-state plug-in parameters as song_plugin_state_edit does; transplant carries whole plug-in states as song_plugin_transplant does. Everything is checked against the saved file before the song is closed; the old file is kept as "<song> before-edit.song.bak". Undo history is lost. With nothing to change it just reloads the song from disk.',
  {
    routes: ROUTES.optional(),
    sends: SENDS.optional(),
    sounds: SOUNDS.optional(),
    chords: CHORDS.optional(),
    chords_from_notes: z.boolean().optional().describe('Fill the chord track from the notes, as song_chord_edit from_notes'),
    notes: z.array(z.object(NOTE_EDIT)).optional().describe('Note edits, one entry per track (or part), as song_note_edit takes them'),
    controllers: z.array(z.object(CONTROLLER_EDIT)).optional().describe('Controller edits, one entry per track (or part), as song_controller_edit takes them'),
    patterns: z.array(z.object(PATTERN_EDIT)).optional().describe('Pattern edits, applied in order, as song_pattern_edit takes them'),
    pitch_names: z.array(z.object(PITCH_NAME_EDIT)).optional().describe('Pitch-name edits, applied in order, as song_pitch_name_edit takes them'),
    plugin_state: z.array(z.object({ ...PLUGIN_AT, set: PLUGIN_SET })).optional().describe('Plug-in parameter edits, one entry per plug-in, as song_plugin_state_edit takes them'),
    transplant: z.array(z.object({ ...PLUGIN_AT, from: PLUGIN_FROM, force: z.boolean().optional() })).optional().describe('Whole plug-in states to carry in, as song_plugin_transplant takes them'),
  },
  guard(async ({ routes = [], sends = [], sounds = [], chords = [], chords_from_notes = false, notes = [], controllers = [], patterns = [], pitch_names = [], plugin_state = [], transplant = [] }) => {
    // Pitch names go first; note and pattern pitches given by name are looked up in the result.
    const named = (buf) => {
      const out = {};
      if (pitch_names.length) ({ buffer: buf, pitchNames: out.pitchNames } = pitchNameEdits(buf, pitch_names));
      return { buffer: buf, out, notes: notes.map((e) => resolveNoteEdit(buf, e)), patterns: patterns.map((e) => resolvePatternEdit(buf, e)) };
    };
    const resolveSongPath = (s) => resolveSong(s).path;
    const chordEdits = chords.length ? { chords } : chords_from_notes ? { from_notes: true } : null;
    const transplants = transplant.map(transplantRequest);
    const pluginEdits = (buf) => {
      const out = {};
      for (const e of plugin_state) {
        const { buffer, ...report } = pluginStateEdit(buf, e);
        buf = buffer;
        (out.pluginState ||= []).push(report);
      }
      for (const e of transplants) {
        const { buffer, ...report } = pluginTransplant(buf, e);
        buf = buffer;
        (out.transplant ||= []).push(report);
      }
      return { buffer: buf, ...out };
    };
    // Note, controller and plug-in edits are checked against the saved file before anything is closed.
    if (notes.length || controllers.length || patterns.length || pitch_names.length || plugin_state.length || transplants.length) {
      const saved = readFileSync(await openSongPath());
      const n = named(saved);
      partEdits(n.buffer, { notes: n.notes, controllers });
      if (patterns.length) patternEdits(n.buffer, n.patterns);
      pluginEdits(saved);
    }
    const edit = routes.length || sends.length || sounds.length || chordEdits || notes.length || controllers.length || patterns.length || pitch_names.length || plugin_state.length || transplants.length
      ? (buf) => {
          const out = {};
          if (sounds.length) ({ buffer: buf, loaded: out.loaded } = loadSounds(buf, sounds, { resolveSongPath }));
          if (routes.length || sends.length) ({ buffer: buf, changes: out.changes } = mixEdit(buf, { routes, sends }));
          if (chordEdits) {
            const { buffer, ...report } = chordEdit(buf, chordEdits);
            buf = buffer;
            out.chordTrack = report;
          }
          const n = named(buf);
          buf = n.buffer;
          Object.assign(out, n.out);
          if (notes.length || controllers.length) {
            const { buffer, ...report } = partEdits(buf, { notes: n.notes, controllers });
            buf = buffer;
            Object.assign(out, report);
          }
          if (patterns.length) ({ buffer: buf, patterns: out.patterns } = patternEdits(buf, n.patterns));
          if (plugin_state.length || transplants.length) {
            const { buffer, ...report } = pluginEdits(buf);
            buf = buffer;
            Object.assign(out, report);
          }
          return { buffer: buf, ...out };
        }
      : null;
    return liveEditSong(call, edit);
  }),
);

// ---- open, new, switch, close (so-ciz.2) ------------------------------------------
// Studio One's File/Open and File/New Song only open dialogs, so songs are opened
// by handing the .song to the OS (macOS `open`, Windows `start`), new songs are
// copied from a template's song file, and closing is the bridge's deferred close.

const openByName = async ({ song }) => {
  const { path, otherMatches } = resolveSong(song);
  return { ...(await openSong(call, path)), ...(otherMatches.length ? { otherMatches } : {}) };
};

server.tool(
  'live_open_song',
  'Open a song in Studio One by title or .song path, or switch to it when it is already open in another tab (Studio One brings an open song forward). Waits until the bridge answers with that song (up to 90 s) and returns its title and the song that was active before. Songs already open stay open. macOS and Windows only.',
  { song: z.string().describe('Song title, part of one (newest match wins), or absolute path to a .song file') },
  guard(openByName),
);

server.tool(
  'live_switch_song',
  'Make another song that is open in Studio One the active one, so the live_* tools work on it. Studio One has no scriptable list of open songs and no way to pick one, so this opens the song again by path, which brings the open one forward (the same call as live_open_song; a song that was not open is opened).',
  { song: z.string().describe('Song title, part of one, or absolute path to a .song file') },
  guard(openByName),
);

server.tool(
  'song_templates',
  "List Studio One's song templates (the user's from ~/Documents/Studio One/templates, then the factory ones in the app, or $STUDIO_ONE_TEMPLATES), each with the song file it is made from. Pass a name to live_new_song.",
  { query: z.string().optional().describe('Case-insensitive substring of the template name') },
  guard(({ query }) => listTemplates({ query })),
);

server.tool(
  'live_new_song',
  "Create a new song from a template and open it in Studio One: copies the template's song into <Songs>/<title>/<title>.song with the new title (File/New Song cannot be scripted past its dialog), then opens it as live_open_song does. Refuses a title whose song folder already exists. The template is a name from song_templates, or a .songtemplate, .data or .song path (a .song is copied as it is, so its audio still points at the original song's Media folder). Song Setup (sample rate, length) comes from the template. With open: false the song is only written.",
  {
    title: z.string().describe('Title of the new song; also its folder and file name'),
    template: z.string().describe('Template name (from song_templates), or a .songtemplate/.data/.song path'),
    open: z.boolean().optional().describe('Open it in Studio One (default true)'),
  },
  guard(({ title, template, open = true }) => newSong(call, { title, template, open })),
);

server.tool(
  'live_close_song',
  'Close the song open in Studio One safely: refuses while recording, stops the transport, saves it when it has changes (save: true, the default), then closes it through the bridge (deferred: File/Close run from a script crashed Studio One) and waits until it has gone. With save: false a song with unsaved changes is refused, not closed, because Studio One would stop on its "Save changes?" dialog. Returns the closed song and the song active afterwards, if another is open.',
  { save: z.boolean().optional().describe('Save changes before closing (default true)') },
  guard(({ save = true }) => closeActiveSong(call, { save })),
);

// ---- Song Setup and metadata (so-ciz.3) --------------------------------------------
// File/Document Setup always opens its dialog and the live SongSetup object holds
// only the dialog's defaults (so-ciz.1), so these read and write the saved song.

const SETUP_EDIT = {
  bitDepth: z.number().int().optional().describe('Recording resolution in bits: 16, 24, 32 or 64 (Song Setup > General > Resolution)'),
  start: TIME.optional().describe('Move the Start marker here: seconds (number) or a bar position like "2"'),
  end: TIME.optional().describe('Move the End marker here, which also sets the song length'),
  timecode: z
    .object({
      frameType: z.number().int().optional().describe('Timecode frame rate as the song stores it (song_setup shows the current number; which number is which frame rate is not confirmed)'),
      frameOffset: z.number().int().optional().describe('Timecode frame offset, as stored'),
      timeOffset: z.number().optional().describe('Timecode offset of the song start, as stored (assumed seconds)'),
      barOffset: z.number().int().optional().describe('Bar offset of the ruler, as stored'),
    })
    .optional(),
  metadata: z
    .object({
      title: z.string().optional(),
      artist: z.string().optional(),
      artistPage: z.string().optional(),
      genre: z.string().optional(),
      year: z.string().optional(),
      creator: z.string().optional(),
    })
    .optional()
    .describe('Meta information fields to set. Album, composer, copyright and the rest are not written, because the names they are saved under are not known'),
  popup: z.boolean().optional().describe("The song file's `popup` flag, as stored"),
  copyrighted: z.boolean().optional().describe("The song file's `copyrighted` flag"),
  masterWithEffects: z.boolean().optional().describe("The song file's `masterWithEffects` flag"),
  sampleRate: z.number().optional().describe("Refused: changing it converts the song's audio, which only Song Setup can do"),
};
const SETUP_HELP =
  "Changes Song Setup: the recording resolution (bit depth), the Start and End markers (End also sets the song length), the timecode settings, the meta information (title, artist, artist page, genre, year, creator) and the popup, copyrighted and master-with-effects flags. The sample rate is refused, because Song Setup converts the song's audio when it changes. Studio One's scripts cannot set any of this (File/Document Setup always opens its dialog), so this edits the saved song and reads it back before saving. Returns what changed and the setup afterwards. ";

server.tool(
  'song_setup',
  "A saved song's Song Setup and meta information: sample rate, bit depth, the Start and End markers (beats, bar, seconds) and song length, the timecode settings as stored (frameType, frameOffset, timeOffset, barOffset), title, artist, artist page, genre, year, creator, the popup, copyrighted and master-with-effects flags, and any other meta attributes the file has. Without `song`, the last save of the song open in Studio One.",
  { song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One') },
  guard(async ({ song }) => songSetup(song ? resolveSong(song).path : await openSongPath())),
);

server.tool(
  'song_setup_edit',
  SETUP_HELP + 'Edits a song file that is NOT open in Studio One (for the open song use live_set_song_setup; Studio One would overwrite this on its next save). The old file is kept next to it as "<song> before-setup.song.bak".',
  { song: z.string().describe('Song title or .song path'), ...SETUP_EDIT },
  guard(({ song, ...edit }) => fileSongSetupEdit(resolveSong(song).path, edit)),
);

server.tool(
  'live_set_song_setup',
  SETUP_HELP + 'For the song open in Studio One: checks the edit against the saved file, then stops the transport, saves, closes the song, writes the setup and reopens it, as live_reload_song does (about 10-30 s; undo history is lost; the old file is kept as "<song> before-setup.song.bak"). With `song` naming a song that is not open, it edits that file on disk like song_setup_edit.',
  { song: z.string().optional().describe('Song title or .song path. Default: the song open in Studio One'), ...SETUP_EDIT },
  guard(async ({ song, ...edit }) => {
    const target = await ioTarget(song);
    if (!target.open) return fileSongSetupEdit(target.path, edit);
    songSetupEdit(readFileSync(target.path), edit, { path: target.path }); // refuse a bad request before anything is saved or closed
    return liveEditSong(call, (buf) => songSetupEdit(buf, edit, { path: target.path }), { backupAs: 'setup' });
  }),
);

// ---- Song Setup audio I/O (so-2cc8q) ----------------------------------------------
// Studio One's scripts cannot reach the Audio I/O Setup, so both tools work on the
// saved song: Devices/audioiomanager.xml.

const IO_SONG = z.string().optional().describe('Song title or .song path. Default: the song open in Studio One');
const IO_DEVICE = z.string().optional().describe('Audio device by name (or part of one) or id; default the one the song was last saved with. live_io also takes "all"');
const PORTS = z.array(z.number().int().min(1)).describe('Device port numbers from 1, as Studio One shows them: one for a mono input, two (L, R) for stereo; [] unmaps it');

async function openSongPath() {
  const song = await call('song');
  if (!song.fileUrl) throw new Error('The open song has never been saved; save it once (File/Save As) so it has a file');
  return fileURLToPath(song.fileUrl);
}

// The path of `song` and whether it is the song open in Studio One (a bridge that does not answer means no).
async function ioTarget(song) {
  if (!song) return { path: await openSongPath(), open: true };
  const path = resolveSong(song).path;
  try {
    const now = await call('song', {}, { timeoutMs: 2500 });
    if (now?.fileUrl && fileURLToPath(now.fileUrl) === path) return { path, open: true };
  } catch {
    // Studio One is not running, or no song is open
  }
  return { path, open: false };
}

server.tool(
  'live_io',
  "A song's Audio I/O Setup (Song Setup > Audio I/O Setup): each song input and output (label, mono or stereo, main out marked) with the device ports it uses, numbered from 1, and the device's input and output counts. A song keeps one assignment per audio device it has been used with; the default is the one it was last saved with, and otherDevices names the rest. Warnings flag inputs with no port, a main out with no port, and ports past the device's count (Studio One counts the RECORDING device's inputs: if that is not the device playback uses, Song Setup shows only its inputs). Read from the saved song file, since Studio One's scripts cannot reach this: for the open song it is the last save (`unsaved` says when there are unsaved changes).",
  { song: IO_SONG, device: IO_DEVICE },
  guard(async ({ song, device }) => {
    if (song) {
      const { path, otherMatches } = resolveSong(song);
      return { song: path, ...songIo(readFileSync(path), { device }), ...(otherMatches.length ? { otherMatches } : {}) };
    }
    const path = await openSongPath();
    const canSave = await call('command', { category: 'File', name: 'Save', checkOnly: true }).catch(() => null);
    return { song: path, ...(canSave?.enabled ? { unsaved: 'the open song has unsaved changes; this is its last save' } : {}), ...songIo(readFileSync(path), { device }) };
  }),
);

server.tool(
  'live_set_io',
  'Map a song\'s inputs and outputs to audio device ports (Song Setup > Audio I/O Setup) on one device (default: the one the song was last saved with). Applied in this order: copy_from copies every mapping from another device the song has been used with (e.g. the interface it used before an aggregate device); inputs_in_order maps the song\'s inputs, in Song Setup order, to consecutive device inputs from first_port (Channel 1..N to inputs 1..N; a stereo input takes two); inputs and outputs set single ones by label ("main" is the main out; a number is the Nth song input); main_out sets the main out\'s L/R pair. ' +
    'For the song open in Studio One this stops the transport, saves, closes the song, writes Devices/audioiomanager.xml and reopens it (about 10-30 s; undo history is lost; the old file is kept as "<song> before-io.song.bak"); a song that is not open is edited on disk. The request is checked before the song is closed. Returns the changes and the device\'s I/O afterwards, as live_io shows it. Ports past the device\'s reported count are written, with a warning.',
  {
    song: IO_SONG,
    device: IO_DEVICE,
    copy_from: z.string().optional().describe('Another device in this song, by name (or part of one) or id, to copy every mapping from'),
    inputs_in_order: z
      .union([z.literal(true), z.object({ first_port: z.number().int().min(1).optional(), count: z.number().int().min(1).optional() })])
      .optional()
      .describe('Map song inputs in order to consecutive device inputs: true, or { first_port (default 1), count (default all) }'),
    inputs: z.array(z.object({ input: z.string().describe('Song input label, e.g. "Channel 3"'), ports: PORTS })).optional(),
    outputs: z.array(z.object({ output: z.string().describe('Song output label; "main" is the main out'), ports: PORTS })).optional(),
    main_out: z.array(z.number().int().min(1)).length(2).optional().describe('Device output pair for the main out, e.g. [1, 2]'),
  },
  guard(async ({ song, ...edits }) => {
    const target = await ioTarget(song);
    if (!target.open) return fileIoEdit(target.path, edits);
    ioEdit(readFileSync(target.path), edits); // refuse a bad request before anything is saved or closed
    return liveEditSong(call, (buf) => ioEdit(buf, edits), { backupAs: 'io' });
  }),
);

const PART_NOTES = z
  .array(z.object({ pitch: PITCH, beat: z.number().min(0), length: z.number().positive(), velocity: z.number().int().min(1).max(127).optional() }))
  .describe('Notes: pitch (middle C = 60, or a note name, or one of the track\'s pitch names like "Kick"), beat and length in quarter-note beats from the start of the part, velocity 1-127 (default 100)');

// Pitches given by name, looked up in the names the track shows now (the
// bridge), else in its names in the last save (a bridge older than pitchNames).
async function livePitches(track, notes) {
  if (!notes || notes.every((n) => typeof n.pitch === 'number')) return notes;
  let names;
  try {
    names = (await call('pitchNames', { track })).names;
  } catch {
    names = trackPitchNames(readFileSync(await openSongPath()), track);
  }
  return notes.map((n, i) => (typeof n.pitch === 'number' ? n : { ...n, pitch: resolvePitch(n.pitch, names, `${track} note ${i + 1}`) }));
}

server.tool(
  'live_create_part',
  'Make an instrument part (MIDI clip) on an instrument track in the running Studio One, from start to end, and optionally fill it with notes. Works on an empty track, which live_edit_notes cannot (its edit task needs a part with notes). Note beats count from the start of the part. One live_undo removes the part and its notes.',
  { track: z.string(), start: TIME, end: TIME, notes: PART_NOTES.optional() },
  guard(async (a) => createPart(call, { ...a, notes: await livePitches(a.track, a.notes) })),
);

server.tool(
  'live_add_notes',
  "Add notes to one part of an instrument track in the running Studio One, chosen by number (in time order, from live_events) or name; the part may be empty. Note beats count from the start of that part (live_notes reports song beats). Use this rather than live_edit_notes add when a track has more than one part: that adds into the first part.",
  { track: z.string(), part: z.union([z.number().int(), z.string()]), notes: PART_NOTES },
  guard(async (a) => addNotes(call, { ...a, notes: await livePitches(a.track, a.notes) })),
);

server.tool(
  'live_bypass_insert',
  'Bypass or un-bypass one plug-in slot on a channel in the running Studio One (slot number from live_inserts), or the whole insert rack with slot "all". With rack "notefx": one Note FX slot on an instrument track (channel is the track name).',
  { channel: z.string(), slot: z.union([z.number().int(), z.literal('all')]), bypassed: z.boolean(), rack: RACK },
  guard(({ rack, ...a }) => {
    if (rack !== 'notefx') return call('setInsertBypass', a);
    if (a.slot === 'all') throw new Error('slot "all" is for a mixer channel\'s inserts; bypass Note FX one slot at a time');
    return nfx('setNoteFxBypass', { track: a.channel, slot: a.slot, bypassed: a.bypassed });
  }),
);

server.tool(
  'live_sends',
  'Sends on each mixer channel of the running Studio One (or one channel): destination, level (0..1, Studio One normalised), mute, pre or post fader (prefader), and pan as Studio One displays it ("<C>", "L50", "R25").',
  { channel: z.string().optional() },
  guard((a) => liveSends(call, a)),
);

server.tool(
  'live_set_send',
  'Set a send\'s level (0..1), mute, pre/post fader (prefader: true = pre-fader) and/or pan on a channel in the running Studio One (index from live_sends). pan is as Studio One displays it: "L50", "R25", "C", or -100 (hard left) .. 100 (hard right). Pre/post and pan return before/after; set back with "before".',
  {
    channel: z.string(),
    index: z.number().int(),
    level: z.number().optional(),
    muted: z.boolean().optional(),
    prefader: z.boolean().optional().describe('true: pre-fader, false: post-fader'),
    pan: z.union([z.string(), z.number()]).optional().describe('"L50", "R25", "C", or -100..100'),
  },
  guard((a) => setSend(call, a)),
);

server.tool(
  'live_plugin_params',
  "Parameters of one plug-in on a channel in the running Studio One (slot from live_inserts): name, value, display text (e.g. \"2.0:1\", \"-12.0 dB\"), range and normalised value. Studio One cannot list a plug-in's parameters, so names come from its presets and Studio One's remote-control map; this works for PreSonus plug-ins. For others, pass the names in `params`. With rack \"notefx\": a Note FX on an instrument track (channel is the track name; Arpeggiator playRate, Input Filter loKey…).",
  {
    channel: z.string(),
    slot: z.number().int(),
    filter: z.string().optional().describe('Only parameters whose name contains this (e.g. "comp", "freq")'),
    params: z.array(z.string()).optional().describe('Exact parameter names to read instead of the discovered ones'),
    rack: RACK,
  },
  guard(async ({ channel, slot, filter, params, rack: which }) => {
    if (which === 'notefx') return noteFxParams(nfx, { track: channel, slot, filter, params });
    const rack = (await call('inserts', { channel }))[0];
    const plug = rack && rack.inserts.find((i) => i.slot === slot);
    if (!plug) throw new Error(`no plug-in in slot ${slot} on ${channel}`);
    const known = params?.length ? { names: params, sources: ['params'] } : pluginParamNames(plug.name);
    const want = filter ? known.names.filter((n) => n.toLowerCase().includes(filter.toLowerCase())) : known.names;
    if (!want.length) {
      return { channel, slot, plugin: plug.name, params: [], note: known.names.length ? `no parameter name contains "${filter}"` : `no parameter names known for ${plug.name}; pass them in params` };
    }
    const r = await call('pluginParams', { channel, slot, names: want });
    // Discovered names the plug-in does not answer to are noise (other versions, UI state); given ones are not.
    return params?.length ? r : { channel: r.channel, slot: r.slot, plugin: r.plugin, params: r.params };
  }),
);

server.tool(
  'live_set_plugin_param',
  'Set one plug-in parameter on a channel in the running Studio One (names from live_plugin_params). Give exactly one of: text, as Studio One displays it (e.g. "4.0:1", "-12 dB", "Standard", "C3"); normalized, 0..1; or value, the raw value within its min..max. Returns before/after; to revert, set the "before" value. With rack "notefx": a Note FX parameter on an instrument track (channel is the track name).',
  {
    channel: z.string(),
    slot: z.number().int(),
    param: z.string(),
    text: z.string().optional(),
    normalized: z.number().optional(),
    value: z.number().optional(),
    rack: RACK,
  },
  guard(({ rack, ...a }) => {
    const given = ['text', 'normalized', 'value'].filter((k) => a[k] !== undefined);
    if (given.length !== 1) throw new Error('give exactly one of text, normalized or value');
    if (rack === 'notefx') {
      const { channel, ...rest } = a;
      return nfx('setNoteFxParam', { track: channel, ...rest });
    }
    return call('setPluginParam', a);
  }),
);

server.tool(
  'live_remove_note_fx',
  'Remove one Note FX from an instrument track in the running Studio One (slot from live_inserts with rack "notefx"), through the slot\'s own Device/Remove command; the rack is listed again to check it went. Returns the Note FX left. Whether live_undo brings it back is not yet known, so read its parameters first if they matter (live_plugin_params). Right after live_add_plugin, live_undo is the sure way to take a Note FX off.',
  { track: z.string().describe('Instrument track name'), slot: z.number().int() },
  guard((a) => removeNoteFx(nfx, a)),
);

server.tool(
  'live_instrument_params',
  "Parameters of the instrument a track plays in the running Studio One (Presence glide, mono, LFO depth; Mai Tai filter...): name, value, display text, range and normalised value. Studio One only exposes the selected track's instrument, so this SELECTS the track (and leaves it selected). Names are the ones the instrument lists, plus any its presets know; pass `params` for exact names instead.",
  {
    track: z.string().describe('Exact track name'),
    filter: z.string().optional().describe('Only parameters whose name contains this (e.g. "glide", "lfo")'),
    params: z.array(z.string()).optional().describe('Exact parameter names to read instead of the discovered ones'),
  },
  guard((a) => instrumentParams(call, a)),
);

server.tool(
  'live_set_instrument_param',
  "Set one parameter of the instrument a track plays in the running Studio One (names from live_instrument_params); selects the track. Give exactly one of: text, as Studio One displays it (e.g. \"On\", \"120 ms\"); normalized, 0..1; or value, the raw value within its min..max. Returns before/after; to revert, set the \"before\" value.",
  {
    track: z.string().describe('Exact track name'),
    param: z.string(),
    text: z.string().optional(),
    normalized: z.number().optional(),
    value: z.number().optional(),
  },
  guard((a) => setInstrumentParam(call, a)),
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

server.tool(
  'live_record',
  'Record in the running Studio One. This writes a new take into the song, so it only runs with confirm: true, which should mean the user asked for it. Optionally arms a track first, starts from a position (seconds or bars), sets precount, and stops after `seconds`; without `seconds` it keeps recording until live_transport stop.',
  {
    confirm: z.literal(true).describe('Must be true: the user asked to record'),
    track: z.string().optional().describe('Arm this track first (left armed afterwards)'),
    from: TIME.optional(),
    precount: z.boolean().optional(),
    seconds: z.number().optional().describe('Stop after this many seconds (max 600)'),
  },
  guard(async ({ track, from, precount, seconds }) => {
    if (seconds !== undefined && (seconds <= 0 || seconds > 600)) throw new Error('seconds must be 0-600');
    const song = await call('song');
    if (song.transport.playing || song.transport.recording) throw new Error('Studio One is already playing or recording; stop first');
    let armed = null;
    if (track) {
      const t = (await call('tracks', { name: track, events: false })).find((x) => x.name === track);
      if (!t) throw new Error(`no track named ${track}`);
      const ch = (await call('channels')).find((c) => c.label === t.channel);
      if (ch && !ch.recordArmed) await call('trackState', { track, action: 'arm' });
      armed = track;
    }
    const setup = {};
    if (typeof from === 'number') setup.positionSeconds = from;
    if (typeof from === 'string') setup.positionBars = from;
    if (precount !== undefined) setup.precount = precount;
    if (Object.keys(setup).length) await call('setTransport', setup);
    const started = await call('transport', { action: 'record' });
    if (seconds === undefined) return { recording: true, armed, transport: started.transport, note: 'Call live_transport with action "stop" to finish.' };
    await sleep(seconds * 1000);
    const stopped = await call('transport', { action: 'stop' });
    const after = armed ? (await call('tracks', { name: armed })).find((x) => x.name === armed) : null;
    return { recorded: seconds, armed, transport: stopped.transport, track: after };
  }),
);

server.tool(
  'live_command',
  'Run any Studio One command by category and name, exactly as listed in Studio One → Keyboard Shortcuts (e.g. Transport/Start, Transport/Stop, Transport/Record, Edit/Undo, File/Save, View/Console). Use live_list_commands to discover names. With check_only, only reports whether the command is currently enabled, without running it. Commands that close the song (File/Close, Revert, Quit) are queued to run just after the call returns ({deferred: true}); to close and reopen a song, use live_reload_song.',
  {
    category: z.string(),
    name: z.string(),
    check_only: z.boolean().optional().describe('Report {enabled} without executing'),
    args: z.array(z.any()).optional().describe('Optional flat [key, value, key, value…] command arguments'),
  },
  guard(async ({ check_only, ...a }) => {
    // Closing the song from inside a bridge call crashed Studio One (mp-4st): the
    // bridge defers it, and an older bridge that cannot is refused.
    if (!check_only && closesSong(a.category, a.name)) {
      if (!/^file$/i.test(a.category) || !/^close$/i.test(a.name)) {
        const ping = await call('ping', {}, { timeoutMs: 2500 });
        if (!ping?.features?.includes('closeSong')) throw new Error(OLD_BRIDGE);
        return call('command', a);
      }
      try {
        return await call('closeSong', {});
      } catch (e) {
        if (/unknown op: closeSong/.test(e.message)) throw new Error(OLD_BRIDGE);
        throw e;
      }
    }
    return call('command', { ...a, checkOnly: !!check_only });
  }),
);

server.tool(
  'live_list_commands',
  'List Studio One commands available to live_command (about 1,000 on Studio One 5), optionally filtered by a substring. with_state adds whether each is enabled right now; many need a selection or an open editor.',
  { filter: z.string().optional(), with_state: z.boolean().optional() },
  guard(({ filter, with_state }) => call('listCommands', { filter, withState: !!with_state }, { timeoutMs: 15000 })),
);

server.tool(
  'live_tempo',
  "Tempo map of the running Studio One (stopped). at: tempo at one or more positions. set: change the tempo of the segment containing a position (default: the playhead). insert: add a tempo change at a position (after the song start) with its bpm; it checks that the tempo just before the position did not change, and if it did (Tempo/Insert added no point) it puts the tempo back and fails rather than retempo the whole segment. Removing one needs live_undo (one step), and Studio One has refused an undo right after a tempo edit, so check with action at afterwards; setting a segment back is exact. Positions are seconds or bars like \"9.1.1.0\"; the playhead and the loop range are put back. For the whole saved map, and time signatures, use song_read.",
  {
    action: z.enum(['at', 'set', 'insert']),
    at: z.union([TIME, z.array(TIME)]).optional(),
    bpm: z.number().optional(),
  },
  guard((a) => tempo(call, a)),
);

server.tool(
  'live_bounce',
  "Bounce all events on one track in the running Studio One: inPlace renders them into a single new event (with plug-ins), toNewTrack renders them onto a new track of the same name and mutes the originals. No dialogs; one live_undo reverts it, but the rendered .wav stays in the song's Bounces folder. Exporting a mixdown or stems is not offered: those open dialogs.",
  { track: z.string(), mode: z.enum(['inPlace', 'toNewTrack']).optional() },
  guard((a) => bounce(call, a)),
);

server.tool(
  'live_mix_snapshot',
  "Save the whole mix of the running song under a name (every channel's volume, pan, mute, solo, input monitoring, and each send's level and mute), restore it later, or list this song's snapshots. Restore sets only what differs. Record-arm and automation mode are not included. Mixer changes are not reverted by one live_undo; restore a snapshot instead.",
  { action: z.enum(['save', 'restore', 'list']), name: z.string().optional() },
  guard((a) => mixSnapshot(call, a)),
);

server.tool(
  'live_plugin_snapshot',
  "Save a plug-in's current settings under a name, restore them onto the same kind of plug-in (any channel), or list saved snapshots. A stand-in for presets that works remotely: it stores every known parameter's raw value (PreSonus plug-ins; names as in live_plugin_params) in the studio-one-mcp data folder. Restore only sets parameters that differ.",
  {
    action: z.enum(['save', 'restore', 'list']),
    channel: z.string().optional(),
    slot: z.number().int().optional(),
    name: z.string().optional(),
    plugin: z.string().optional().describe('For list: only this plug-in'),
  },
  guard((a) => {
    if (a.action !== 'list' && (a.channel === undefined || a.slot === undefined)) throw new Error(`${a.action} needs channel and slot`);
    return snapshot(call, a);
  }),
);

server.tool(
  'live_plugin_preset',
  "Load a preset onto a plug-in in the open song, or store a plug-in's current settings as a user preset, by name. The plug-in is an insert (channel and slot, as live_inserts numbers them) or a track's instrument (track). Studio One has no script call for either (its Load and Store Preset open dialogs), so both go through the song file. load: preset is a name from instrument_presets (\"Name\", \"Folder/Name\", \"Plug-in/Folder/Name\") or a .preset path, for the plug-in already in that slot (an instrument may change class as in live_load_sounds). It stops the transport, SAVES the song, closes it, writes the preset's state into the file (keeping the old one as \"<song> before-preset.song.bak\") and opens it again (about 10-30 s); undo history is lost. save: SAVES the song if it has changes, then writes <user presets>/<vendor>/<plug-in>/[folder/]<name>.preset, which Studio One's preset browser and instrument_presets list. Third-party (VST/AU) plug-ins are stored in whatever format the song keeps them in.",
  {
    action: z.enum(['load', 'save']),
    channel: z.string().optional().describe('Mixer channel label of the insert'),
    slot: z.number().int().optional().describe('Insert slot, 0 = first (live_inserts)'),
    track: z.string().optional().describe("Instead of channel/slot: an instrument track, for its instrument"),
    preset: z.string().optional().describe('load: the preset to load'),
    name: z.string().optional().describe('save: the new preset\'s name'),
    folder: z.string().optional().describe('save: a sub-folder under the plug-in\'s preset folder, e.g. "Vocals"'),
    overwrite: z.boolean().optional().describe('save: replace a preset of that name'),
  },
  guard((a) => livePluginPreset(call, a)),
);

server.tool(
  'fx_chains',
  'FX chains (kind "fx", the default) or Multi Instruments (kind "multi") in the preset folders on disk, user ones first: preset is the name live_fx_chain and live_add_instrument_track take ("Mixing/De-Esser", "Split/80s Dream"), with the plug-ins each holds. Studio One need not be running.',
  {
    kind: z.enum(['fx', 'multi']).optional(),
    filter: z.string().optional().describe('Substring of folder/name, e.g. "Vocal" or "Split"'),
    limit: z.number().int().optional(),
  },
  guard(({ kind = 'fx', filter, limit = 200 }) => listChains({ kind, filter, limit })),
);

server.tool(
  'live_fx_chain',
  "Load an FX chain onto a mixer channel of the open song, or store a channel's inserts as an FX chain, by name. load: chain is a name from fx_chains (\"De-Esser\", \"Mixing/De-Esser\"); its plug-ins go after the channel's existing inserts, through the MCP Track Edit task (the call Studio One's own Insert FX makes), and one live_undo takes them off. Returns the channel's inserts afterwards. save: SAVES the song if it has changes, then writes the channel's inserts (in order, bypassed ones kept bypassed) as <user presets>/PreSonus/FX Chains/[folder/]<name>.multipreset, which Studio One's browser and fx_chains list. Studio One's Store FX Chain only opens a dialog, so save goes through the song file.",
  {
    action: z.enum(['load', 'save']),
    channel: z.string().describe('Mixer channel label'),
    chain: z.string().optional().describe('load: the FX chain to load'),
    name: z.string().optional().describe("save: the new FX chain's name"),
    folder: z.string().optional().describe('save: a sub-folder of FX Chains, e.g. "Vocals"'),
    overwrite: z.boolean().optional().describe('save: replace an FX chain of that name'),
  },
  guard((a) => liveFxChain(call, a)),
);

server.tool(
  'live_channel_preset',
  "Channel presets: a mixer channel's inserts (in order, with each plug-in's settings and bypass) plus its volume, pan and, where it has Input Controls, input gain and polarity, kept under a name in the studio-one-mcp data folder. list: the saved ones (preset filters by name). save: SAVES the open song if it has changes, then reads the channel from the file. load: REPLACES the channel's inserts with the preset's and sets its volume and pan (inserts: false or settings: false keeps that part), by stopping the transport, saving, closing the song, writing the file (the old one is kept as \"<song> before-channel-preset.song.bak\") and reopening it (about 10-30 s; undo history is lost). Sends, routing, mute, solo and post-fader inserts are not part of a preset. With song (a .song path), save and load work on that saved file and leave Studio One alone. Studio One's own channel-preset commands only open dialogs, so this goes through the song file.",
  {
    action: z.enum(['list', 'save', 'load']),
    channel: z.string().optional().describe('save/load: mixer channel label'),
    preset: z.string().optional().describe('load: the preset ("Name" or "Folder/Name", or a .channelpreset path); list: a name filter'),
    name: z.string().optional().describe("save: the new preset's name"),
    folder: z.string().optional().describe('save: a sub-folder, e.g. "Vocals"'),
    overwrite: z.boolean().optional().describe('save: replace a preset of that name'),
    inserts: z.boolean().optional().describe('load: false keeps the channel\'s own inserts'),
    settings: z.boolean().optional().describe('load: false keeps the channel\'s volume, pan and input settings'),
    song: z.string().optional().describe('A saved .song file to work on instead of the song open in Studio One'),
  },
  guard((a) => channelPreset(call, a)),
);

server.tool(
  'live_fat_channel',
  'The Fat Channel on a mixer channel of the running Studio One, driven as one unit: finds it in the inserts (add: true adds one if there is none; one live_undo removes it), sets any number of its parameters in one call (set: {"comp.threshold": "-20 dB", "comp.on": 1, "filter.hpf": "80 Hz"}: a string is display text, a number a raw value), bypasses or un-bypasses it (bypassed), and returns its parameters by section (filter, gate, comp, eq, limiter...), optionally one section. Changes come back with before/after; set the "before" values to revert.',
  {
    channel: z.string().describe('Mixer channel label'),
    slot: z.number().int().optional().describe('Insert slot, when the channel has more than one Fat Channel'),
    add: z.boolean().optional().describe('Add a Fat Channel if the channel has none'),
    set: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe('Parameter name -> display text or raw value'),
    bypassed: z.boolean().optional(),
    section: z.string().optional().describe('Only read back this section, e.g. "comp" or "eq"'),
  },
  guard((a) => fatChannel(call, a)),
);

server.tool(
  'live_record_setup',
  'Recording setup in the running Studio One. Track input: with track (an audio track), reports its audio input and the song\'s inputs to choose from (Song Setup: "Channel 1".., "Main L/R"); with track and input, sets it, returning before/after. With no arguments, reads the metronome: click, precount, precount length in bars, preroll. Set any of those, and/or record modes: replace, loopTakes or loopMix, takesToLayers, inputQuantize, noteErase (true/false). Record modes cannot be read back from Studio One, so they are reported as set, not confirmed. Auto Punch: punch off, in, out or both, and punchFrom/punchTo for the range (seconds or bars; Studio One punches between the loop locators, so this sets the loop range without turning looping on). The result shows punch-in and whether any autopunch is on (punch-out alone cannot be read separately once punch-in is on).',
  {
    punch: z.enum(['off', 'in', 'out', 'both']).optional(),
    punchFrom: TIME.optional(),
    punchTo: TIME.optional(),
    click: z.boolean().optional(),
    precount: z.boolean().optional(),
    precountBars: z.number().int().optional().describe('1-16'),
    preroll: z.boolean().optional(),
    replace: z.boolean().optional(),
    loopTakes: z.boolean().optional(),
    loopMix: z.boolean().optional(),
    takesToLayers: z.boolean().optional(),
    inputQuantize: z.boolean().optional(),
    noteErase: z.boolean().optional(),
    track: z.string().optional().describe('An audio track: report (or, with input, set) its audio input'),
    input: z.string().optional().describe('With track: the input to record from, by name as in the input menu ("Channel 24", "Main L/R")'),
  },
  guard((a) => recordSetup(call, a)),
);

server.tool(
  'live_add_bus',
  'Create a bus for some tracks (their outputs are routed into it) or a VCA that controls them, in the running Studio One. Returns the new channel and, for a bus, where each track now goes. One live_undo removes it. The track selection is kept.',
  { tracks: z.array(z.string()).describe('Exact track names'), kind: z.enum(['bus', 'vca']).optional() },
  guard((a) => addBus(call, a)),
);

server.tool(
  'live_track_edit',
  'Edit a track by exact name in the running Studio One: rename (and its mixer channel), color ("#rrggbb"), remove, move (reorder: put it just before or after another track; both at the top level, not inside a folder), route (send its channel\'s output to a bus or output, by channel name), folder (move it into a folder track, creating it with create: true; the folder is expanded so the track stays visible to these tools), renameEvents (name every event on it, numbered in time order if asked), delay (the inspector\'s track Delay in ms, negative = earlier: with ms sets it, one live_undo reverts it; without, reads it), or instrument (make an instrument track play another instrument already in the song: by rack number, instance name like "Mai Tai 2", or its audio channel name, as live_tracks shows them; the result has before and after). Rename and colour are not on the undo stack; route is set back by routing to the "before" channel the result gives; remove, move, folder and renameEvents undo with live_undo, and instrument is set back with the "before" instrument. The track selection is kept. Move, route, folder, renameEvents and instrument run through the MCP Track Edit task installed with the device.',
  {
    track: z.string(),
    action: z.enum(['rename', 'color', 'remove', 'move', 'route', 'folder', 'renameEvents', 'instrument', 'delay']),
    ms: z.number().optional().describe('For delay: the track delay in milliseconds (omit to read it)'),
    name: z.string().optional().describe('For rename and renameEvents'),
    color: z.string().optional().describe('For color: "#rrggbb"'),
    to: z.string().optional().describe('For route: destination channel name, e.g. "Bus 1" or "Main"'),
    folder: z.string().optional().describe('For folder: folder track name'),
    create: z.boolean().optional().describe('For folder: create the folder track if there is none by that name'),
    numbered: z.boolean().optional().describe('For renameEvents: add (01), (02)… in time order'),
    before: z.string().optional().describe('For move: put the track just before this track'),
    after: z.string().optional().describe('For move: put the track just after this track'),
    instrument: z.union([z.string(), z.number().int()]).optional().describe('For instrument: the rack number, instance name ("Mai Tai 2") or instrument channel name to play'),
    port: z.number().int().min(0).optional().describe("For instrument: which of the instrument's inputs (0, the first, by default; a multi-timbral instrument has one per MIDI channel)"),
  },
  guard((a) => trackEdit(call, a)),
);

// Sections of the open song: live from the arranger track (MCP Track Edit task),
// or as of the last save if the task is not there.
async function savedSections() {
  try {
    const { sections } = await trackTask(call, { op: 'sections' });
    const live = sections.map((s) => ({ name: s.name, start: { seconds: s.start, bar: null }, end: { seconds: s.end } }));
    return () => live;
  } catch {
    const { fileUrl } = await call('song');
    const path = fileUrl ? fileURLToPath(fileUrl) : null;
    const sections = path && existsSync(path) ? readSong(path).sections : [];
    return () => sections;
  }
}

server.tool(
  'live_arranger',
  "Arranger sections in the running Studio One. sections: list them (numbered in song order). goto: a section by number or name; while playing it jumps at the arranger's sync point, while stopped it moves the playhead to the section's start. next / previous: step while playing. syncMode: when jumps happen (off = immediately, 1bar, 2bars, 4bars, end of section); changing it is an undo step. createFromMarkers: make sections between markers. Editing (each one live_undo): add {start, end, name}, rename {section, name}, resize {section, end}, move {section, start}, remove {section}; these change only the section, not the events under it. With its content, on every track: copy {section, to} inserts a copy at a position (what follows moves later); delete {section} removes it and everything in it, closing the gap; move {section, to, content: true} does both (two undo steps). Positions are seconds or bars like \"9.1.1.0\". The loop range is kept.",
  {
    action: z.enum(['sections', 'goto', 'next', 'previous', 'syncMode', 'createFromMarkers', 'add', 'rename', 'resize', 'move', 'remove', 'copy', 'delete']),
    section: z.union([z.number().int(), z.string()]).optional().describe('Section number or name (goto jumps while playing only to 1-16)'),
    sync: z.enum(['off', '1bar', '2bars', '4bars', 'end']).optional().describe('For syncMode'),
    name: z.string().optional().describe('For add and rename'),
    start: TIME.optional().describe('For add and move'),
    end: TIME.optional().describe('For add and resize'),
    to: TIME.optional().describe('For copy, and move with content: where it goes (best a section boundary)'),
    content: z.boolean().optional().describe('For move: take the events under the section along'),
  },
  guard(async (a) => arranger(call, await savedSections(), a)),
);

server.tool(
  'live_macros',
  "List the macros in the running Studio One (Macros panel: built-in and your own) by title, optionally filtered; with_state adds whether each can run right now (most act on the selection).",
  { filter: z.string().optional(), with_state: z.boolean().optional() },
  guard(({ filter, with_state }) => listMacros(call, { filter, withState: with_state })),
);

server.tool(
  'live_run_macro',
  'Run a Studio One macro by title (from live_macros), e.g. "Normalize Audio & Set Peaks To -12". Macros are chains of commands that usually act on the selected events or tracks (see live_select_events / live_select_track) and can edit the song; most edits undo with live_undo. check_only reports whether it is enabled without running it.',
  { title: z.string(), check_only: z.boolean().optional() },
  guard(({ title, check_only }) => runMacro(call, { title, checkOnly: check_only })),
);

server.tool(
  'live_events',
  "One event (audio clip or instrument part) on a track in the running Studio One. list: the track's events, numbered in time order, with start/end in seconds and, for audio, gain (dB) and fade lengths. edit {event, and any of: to (new start), to_track (move it to another track), gain_db (set), add_gain_db, fade_in / fade_out (seconds, audio)}: one live_undo reverts the whole edit. duplicate {event, times}: copies right after it, times times. duplicateShared {event, times}: the same, as shared copies (editing one edits them all). shared: groups of events that share content, any of them on this track (across all tracks). separate {event}: make a shared copy independent. copy {event, to, to_track?}: pastes a copy at a position (uses the clipboard). Positions are seconds or bars like \"9.1.1.0\".",
  {
    track: z.string(),
    action: z.enum(['list', 'edit', 'duplicate', 'duplicateShared', 'shared', 'separate', 'copy']).optional(),
    event: z.union([z.number().int(), z.string()]).optional().describe('Event number (from list) or name'),
    to: TIME.optional(),
    to_track: z.string().optional(),
    gain_db: z.number().optional(),
    add_gain_db: z.number().optional(),
    fade_in: z.number().optional(),
    fade_out: z.number().optional(),
    times: z.number().int().optional(),
  },
  guard((a) => liveEvents(call, a)),
);

server.tool(
  'live_time_signature',
  'Time signatures in the running Studio One. at: the signature in effect at positions (seconds or bars; default the start). insert {bar, numerator, denominator}: a change at the start of a bar. remove {bar}: the change at that bar. Each insert or remove is one live_undo.',
  {
    action: z.enum(['at', 'insert', 'remove']),
    at: z.union([TIME, z.array(TIME)]).optional(),
    bar: z.number().int().optional(),
    numerator: z.number().int().optional(),
    denominator: z.number().int().optional(),
  },
  guard((a) => timeSignature(call, a)),
);

server.tool(
  'live_key',
  'The key of the song open in Studio One, as the transport shows it. get (default): the key ("A♭ major", or null for no key). set: change it by name ("A minor", "F#", "Bb major", "C#m", "none"); returns before and after, one live_undo puts it back. Studio One lists 13 major and 13 minor keys, so a few names are respelled (C# major is set as Db major). The tool checks the key Studio One shows afterwards and puts the old one back if it differs. index sets a key list entry (0..26, 26 = no key) directly. Key changes later in the song: song_chords (saved file). The chord track cannot be reached live: use song_chord_edit, or live_reload_song chords for the open song.',
  {
    action: z.enum(['get', 'set']).optional(),
    key: z.string().optional().describe('For set: a key like "A minor", "F#", "Bb major", "C#m", or "none"'),
    index: z.number().int().optional().describe("For set, instead of key: an entry of Studio One's key list, 0..26"),
  },
  guard((a) => liveKey(call, a)),
);

server.tool(
  'live_write_automation',
  "Write volume or pan automation on a channel in the running Studio One, along points [{at, db}] (volume in dB), [{at, pan}] (-1 left .. 1 right) or [{at, value}] (0..1 as live_set_channel takes it), straight lines between them. Studio One gives scripts no way to add envelope points, so this plays the range once in real time with the channel in Write mode and the fader following the curve (audible, and it replaces that parameter's automation in the range), then leaves the channel in Read. Only runs with confirm: true. For fades inside one clip, prefer live_events fade_in/fade_out.",
  {
    confirm: z.literal(true).describe('Must be true: the user asked for automation to be written'),
    channel: z.string(),
    parameter: z.enum(['volume', 'pan']).optional(),
    points: z.array(z.object({ at: TIME, db: z.number().optional(), pan: z.number().optional(), value: z.number().optional() })),
  },
  guard(({ channel, parameter, points }) => writeAutomation(call, { channel, parameter, points })),
);

server.tool(
  'live_changes',
  "What changed in the song open in Studio One since the previous call: tracks added, removed, renamed or reordered, events added, removed or moved on each track, mixer changes (volume, pan, mute, solo, arm, monitor, automation mode, output, plug-ins), tempo, loop, and markers and arranger sections added, removed, renamed or moved. The first call for a song only takes a look. Changes are net (moved and moved back is no change) and do not say who made them. reset: start over from now.",
  { reset: z.boolean().optional().describe('Forget the previous look and take a new one') },
  guard((a) => liveChanges(call, a)),
);

server.tool(
  'live_eval',
  "Run JavaScript inside Studio One's script engine and return the result (host objects are described to a depth). Globals: Host, PreSonus, component, describe. Only works when the bridge was installed with --allow-eval. Useful for exploring the undocumented object model, e.g. Host.Objects.getObjectByUrl('://studioapp/DocumentManager'). Do not throw, and check that a host member exists (typeof) before calling it: either one pops a modal Scripting Error dialog in Studio One.",
  { code: z.string().describe('Function body; use `return` to send a value back'), depth: z.number().int().optional() },
  guard((a) => call('eval', a, { timeoutMs: 15000 })),
);

await server.connect(new StdioServerTransport());
