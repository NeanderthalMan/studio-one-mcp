# studio-one-mcp

An [MCP](https://modelcontextprotocol.io) server for PreSonus **Studio One**. It lets Claude and other MCP clients read your songs and control a running Studio One.

Studio One has no public API, no OSC, and no network scripting. This server combines two things it *does* have:

| Layer | How | Needs Studio One running? |
|---|---|---|
| **`song_*` tools** | Parse `.song` files, which are zip archives of XML: tempo map, meter, markers, arranger sections, tracks, takes, clips, mixer, plug-in inserts and media. | No. Reflects the last save or autosave. |
| **`live_*` tools** | A small control-surface device, installed into Studio One, that answers requests through a local **file mailbox**. It uses Studio One's own JavaScript device SDK. | Yes |

Status: early. Developed against **Studio One 5.5.2 on macOS**. Paths for Windows and for Studio One 6/7 and Studio Pro 8 are wired in but untested. If you run one of those, a [bug report](https://github.com/NeanderthalMan/studio-one-mcp/issues/new/choose) with your `doctor` output helps a lot, even when everything works. See [CONTRIBUTING.md](CONTRIBUTING.md) to help with code.

An independent project, not affiliated with or endorsed by PreSonus or Fender. Studio One is their trademark.

## Tools

| Tool | What it does |
|---|---|
| `song_list` | Songs on disk, newest first. This includes songs that exist only as autosaves. |
| `song_read` | One song, as a `summary` (one line per track) or `full` (every take and clip, instrument notes, each plug-in's saved settings, automation envelopes). Both include the song notes and channel notes when there are any. Positions are given as bar/beat and as seconds. |
| `song_history` | A song's autosaves, for comparing versions. |
| `song_diff` | What changed between two saves: tempo, meter, markers, sections, tracks (added, removed, renamed, takes, events, notes), mixer (levels, mute/solo, automation mode, output, plug-ins and their settings) and automation. By default it compares the song with its newest autosave, older to newer. |
| `song_instruments` | The instrument tracks of a saved song: which instrument each plays and the sound loaded (preset name, or kit name and sample count for Impact; an empty kit has 0 samples and plays nothing). |
| `instrument_presets` | Factory and user presets for an instrument or effect (Mai Tai, Mojito, Presence, Pro EQ…) by folder and name, from the preset folders on disk. |
| `song_load_sounds` | Load sounds into a closed song's instrument tracks: see [Loading sounds](#loading-sounds). |
| `song_instrument_outputs` / `song_enable_outputs` | Each instrument's outputs in a saved song (on or off, mono or stereo, the mixer channel each feeds), and turning extra ones on in a closed song: see [Instrument outputs](#instrument-outputs). |
| `song_mixer` | A saved song's mixer: every channel, where its output goes, and its sends with levels in dB. |
| `song_mix_edit` | Route channels and add sends to existing buses or FX channels in a closed song: see [Editing the song file](#editing-the-song-file). |
| `song_chords` | A saved song's chord track and key signatures; with `analyze`, the key and chords estimated from its notes: see [The chord track](#the-chord-track). |
| `song_chord_edit` | Write the chord track of a closed song: chords by name and bar, the estimate from the notes, or clear it. |
| `song_controllers` | MIDI controller (CC) and pitch bend points in an instrument track's parts, one lane per controller, at song positions. |
| `song_controller_edit` | Write CC and pitch bend into a closed song's parts: swells, delayed vibrato on held notes, scoops into notes, falls off them, or points; or delete the points of a stretch. See [Controllers and pitch bend](#controllers-and-pitch-bend). |
| `song_part_notes` | The notes of an instrument track in a saved song, part by part, each with the id `song_note_edit` takes, its pitch, velocity, song position and length. |
| `song_note_edit` | Add, delete and change notes in a closed song's parts, by id. See [Notes in the song file](#notes-in-the-song-file). |
| `song_patterns` | The pattern parts (step sequencer) of a saved song: each part's position, length and the variation it plays, and every variation's steps, step length and notes. |
| `song_pattern_edit` | Create pattern parts on an instrument track in a closed song, and set their steps, length and variations. See [Patterns](#patterns). |
| `pitch_name_sets` | Studio One's pitch-name sets (drum maps): the `.pitchlist` presets in its preset folders, plus a built-in GM Drums; with `set`, that set's names. |
| `song_pitch_names` | The pitch names of each instrument track in a saved song, and whether its editor opens in Drum View. |
| `song_pitch_name_edit` | Apply a pitch-name set, or single names, to an instrument track in a closed song, and turn Drum View on or off. **Studio One 5.5.2 does not show the names yet.** See [Pitch names](#pitch-names-drum-maps). |
| `live_pitch_names` / `live_edit_pitch_names` | The names an instrument track in the open song shows now (through the bridge), and applying names to it (through the saved file, as `live_reload_song` does). |
| `song_plugin_state` | A plug-in's saved state: whether it can be edited here and, for Toontrack EZdrummer 3, EZbass and EZkeys 2, every parameter with its path and value. |
| `song_plugin_state_edit` | Set those parameters in a closed song. See [Plug-in state in the song file](#plug-in-state-in-the-song-file). |
| `song_plugin_transplant` | Replace a plug-in's whole state in a closed song with the same plug-in's state from another song or a `.vstpreset`, e.g. a Kontakt patch. |
| `song_envelopes` | Automation envelope points in a saved song: each envelope's points, numbered, with their position and stored value. |
| `song_envelope_edit` | Move, delete or thin the points of an existing envelope in a closed song, in place. See [Automation envelope points](#automation-envelope-points). |
| `song_import_audio` | Put a WAV or AIFF file (a loop counts) on an audio track of a closed song, at a position in seconds or bars. See [Importing audio files and loops](#importing-audio-files-and-loops). |
| `song_export_midi` | Write a saved song's notes to a `.mid` file (type 1): one MIDI track per instrument track, with the tempo map and time signatures. Pick tracks by name and a from/to range; `save: true` saves the open song first. See [MIDI files](#midi-files). |
| `live_status` | Whether the bridge is reachable. Needs a song open. If not, it says why. |
| `live_song` | The open song as it is right now, unsaved changes included: title, file path, transport (playing, recording, loop, position, tempo, loop range, precount, preroll), track count, selected tracks. |
| `live_tracks` | Tracks with media type, colour, mixer channel, number of takes, track delay (ms), selection, and events (name, start, end, length in seconds, muted). Each instrument track also says which **instrument** it plays: the instance (`"Mai Tai 2"`), its rack number and preset, and the label of that instrument's audio channel, which is where the track actually sounds. Tracks playing the same instance name each other (`sharedWith`), so a track wired to another track's instrument shows up. |
| `live_select_track` | Select a track by name, so that selection-based commands act on it. |
| `live_transport` | Press a transport button: play, stop, record, return to zero, rewind or forward a bar, go to the loop start or end, toggle loop, click, precount or preroll. |
| `live_set_transport` | Set the tempo, the playhead position (in seconds, or bars like `"9.1.1.0"`), and loop, precount or preroll on or off. |
| `live_markers` | Markers with number, position (seconds and bars) and name (live, from the marker track). Reading them briefly moves the playhead and puts it back, so it refuses while playing. Studio One only has recall commands for markers 1 to 20. |
| `live_add_marker` / `live_delete_marker` / `live_rename_marker` | Add a marker at a position (seconds or bars), optionally named; delete one by number or position; rename one by number or name. The playhead is left where it was. |
| `live_select_events` | Select every event on some tracks or on all of them, or clear the selection. Selection-based commands then act on those events, e.g. `Event/Mute Events`, `Edit/Split at Cursor`, `Event/Quantize`, `Track/Activate Next Layer` (switch takes), `Edit/Undo`. |
| `live_set_loop` | Set the loop range in seconds or bars (e.g. `"9.1.1.0"` to `"17.1.1.0"`), and turn looping on or off. |
| `live_takes` | A track's takes: list them (with names from the last save), switch to the next or previous take or to take N, add an empty take or duplicate the active one, unpack them to separate tracks, or recall a retrospective recording. |
| `live_track_state` | Arm, monitor, mute, solo, hide or duplicate a track by name, or show all tracks. |
| `live_edit_events` | Clip edits on one track: mute or unmute, quantize, transpose, split or trim at a time, merge, delete, move one event, or **gain**: set (`db`) or add to (`add_db`) the gain of every audio event it picks, as one undo step (instrument parts are skipped). All events on the track, or only some: by number or name (as `live_events` lists them; a name must be unique on the track) and/or those starting in a time range. Filtered edits and gain need the device reinstalled (`npm run install-device`) and Studio One restarted. With `ripple: true`, the edit runs in ripple edit mode (a delete or trim pulls the later events along), which is turned off afterwards. |
| `live_events` | One event on a track, by number (in time order) or name: list them (with gain and fades for audio), **edit** it (move to a position, move to another track, set or add gain in dB, fade in and out) as one undo step, **duplicate** it N times, or **copy** it to a position on any track (through the clipboard). **duplicateShared** makes shared copies (editing one edits them all), **shared** lists the events that share content with any event on the track (across all tracks), and **separate** makes a shared copy independent again. |
| `live_fades` | Fades and crossfades on a track's audio events: **list** fade lengths and shapes and which events overlap, **crossfade** each overlapping pair (fitted to the overlap, or a given length), **removeCrossfades**, or **fade** in and out on many events at once. Fade type and bend reshape them. All events on the track or a filter, as `live_edit_events` takes; each change is one undo step. |
| `live_time_edit` | **deleteTime** or **insertSilence** between two positions on every track at once, with markers and arranger sections moving along, as one undo step; or turn **ripple** edit mode on or off. Studio One 5.5 has no shuffle mode. |
| `live_add_track` | Add an audio (mono or stereo), instrument, folder or automation track. |
| `live_meters` | Peak dB for every channel. With `duration_ms`, it samples during playback and reports the highest peak and any clipping. With `inputs: true` it meters the **hardware inputs** of Song Setup instead (floor -60 dB) and lists which carried signal: how to find which input a microphone is on. |
| `live_save`, `live_undo`, `live_redo` | Save (optionally as a new version), and undo or redo edits, with a step count. `live_undo` returns `undid`, what each step changed. Read it rather than counting undo steps: see [Undo](#undo). |
| `live_plugins` / `live_add_plugin` | The installed plug-ins by name (PreSonus, VST and AU): effects, or instruments with `kind: "instrument"`. Add an effect to a channel's inserts by name; one undo removes it. |
| `live_add_send` | Add a send. With `plugin`, Studio One makes a new FX channel with the plug-in and a send to it (a reverb or delay send); this is not reliably undone. With `to`, the send goes to a bus or FX channel that already exists. Scripts cannot add that kind of send, so the song is saved, closed, edited and reopened, as `live_reload_song` does (undo history is lost). |
| `live_add_instrument_track` | Add an instrument track with a new instance of an instrument by name (Mai Tai, Presence…), or with a Multi Instrument loaded from a preset (`multi_instrument`, from `fx_chains` with `kind: "multi"`). One undo removes both. See [FX chains and Multi Instruments](#fx-chains-and-multi-instruments). |
| `live_load_sounds` | Load a preset into an instrument track (or copy an Impact kit from another song), changing a silent Presence into a Mai Tai on the way if asked. Saves, closes and reopens the song: see [Loading sounds](#loading-sounds). |
| `live_enable_outputs` | Turn on an instrument's extra outputs (Impact's 16 stereo and 16 mono) so that each gets its own mixer channel, and send Impact pads to them. Saves, closes and reopens the song: see [Instrument outputs](#instrument-outputs). |
| `live_open_song` / `live_switch_song` | Open a song by title or `.song` path, or bring forward one that is already open so the live tools work on it. See [Opening, creating and closing songs](#opening-creating-and-closing-songs). |
| `song_templates` / `live_new_song` | The song templates (yours, then the factory ones), and a new song made from one under a new title, then opened. |
| `live_close_song` | Close the open song safely: stop, save if it changed, then a deferred close. A song with unsaved changes is refused when `save` is false. |
| `song_setup` / `song_setup_edit` / `live_set_song_setup` | Song Setup and meta information: sample rate, bit depth, Start and End markers and song length, timecode settings, title, artist, artist page, genre, year, creator, and the popup, copyrighted and master-with-effects flags. Set any of them except the sample rate. Scripts cannot set these, so the edit goes into the saved song; for the open song, `live_set_song_setup` saves, closes, edits and reopens it like `live_reload_song`. See [Song Setup and meta information](#song-setup-and-meta-information). |
| `live_reload_song` | Close and reopen the open song safely, optionally routing channels, adding sends to existing buses or FX channels, loading sounds, writing the chord track, editing notes, controllers, patterns and pitch names, and setting or carrying in plug-in states in between: see [Editing the song file](#editing-the-song-file). |
| `live_io` / `live_set_io` | A song's Audio I/O Setup (Song Setup): each song input and output with the device ports it uses and the device's input and output counts, with warnings for unmapped inputs and ports past the device's count. Map them: copy every mapping from another device the song was used with, map Channel 1..N to device inputs 1..N, set single inputs or outputs, or set the main out pair. Scripts cannot reach this, so both work on the saved song (`Devices/audioiomanager.xml`): for the open song, `live_set_io` saves, closes, edits and reopens it like `live_reload_song`. Either takes `song` for a song on disk. |
| `live_remove_plugin` / `live_move_insert` | Take the plug-in in one insert slot off a channel (one undo puts it back), or move it to another slot with its settings, e.g. a gain stage to slot 0. A move saves, closes and reopens the song. |
| `live_inserts` / `live_bypass_insert` | Plug-ins on each channel (slot, name, bypassed), and bypass one slot or the whole rack. |
| `live_sends` / `live_set_send` | Each channel's sends (destination name, level 0..1 and in dB, mute, **pre or post fader**, **pan** as Studio One shows it), and set a level, mute, pre/post fader or pan (`"L50"`, `"R25"`, `"C"`, or -100..100). The send pan's display runs the other way from a channel pan's, so the tool checks the side Studio One shows after setting and mirrors the value if needed. Pre/post and pan need the device reinstalled (`npm run install-device`) and Studio One restarted. |
| `live_plugin_params` / `live_set_plugin_param` | A plug-in's parameters (value, display text like `"2.0:1"`, range, normalised value), and set one by display text, normalised value or raw value. Studio One cannot list a plug-in's parameters, so names come from its presets and Studio One's remote-control map, which covers the PreSonus plug-ins. For other plug-ins, pass the names. |
| Note FX: `rack: "notefx"` on `live_inserts`, `live_add_plugin`, `live_bypass_insert`, `live_plugin_params`, `live_set_plugin_param`; `live_plugins` with `kind: "note"`; `live_remove_note_fx` | Note FX on an instrument track (Arpeggiator, Chorder, Repeater, Input Filter), with `channel` naming the track: list them, add one by name (one undo removes it), bypass one, and read or set its parameters (Arpeggiator `playRate`, Input Filter `loKey`…; the names come built in). `live_plugins` with `kind: "note"` lists what this Studio One offers, and the PreSonus Note FX this edition does not include, which are refused by name. `live_remove_note_fx` removes one through the slot's own Remove command. Needs the device reinstalled (`npm run install-device`) and Studio One restarted. |
| `live_instrument_params` / `live_set_instrument_param` | The parameters of the instrument a track plays (Presence glide, mono, LFO depth; Mai Tai filter…), by track name, and set one by display text, normalised value or raw value. Studio One shows scripts only the selected track's instrument, so these select the track and leave it selected. Names are the ones the instrument lists, plus any its presets know; pass `params` for exact names. Needs the device reinstalled (`npm run install-device`) and Studio One restarted. |
| `live_mix_snapshot` | Save the whole mix under a name (every channel's volume, pan, mute, solo, monitoring and send levels, per song), restore it later, or list them. Restore sets only what differs. Record-arm and automation mode are not included. |
| `live_plugin_preset` | Load a preset onto an insert or a track's instrument by name, or store a plug-in's current settings as a user preset. Goes through the song file: see [Plug-in presets](#plug-in-presets). |
| `fx_chains` / `live_fx_chain` | FX chains and Multi Instruments in the preset folders on disk, by the name Studio One lists them under (`"Mixing/De-Esser"`), with the plug-ins each holds. `live_fx_chain` loads a chain onto a channel after its inserts (one undo takes it off), or stores a channel's inserts as a new FX chain. See [FX chains and Multi Instruments](#fx-chains-and-multi-instruments). |
| `live_channel_preset` | Save a mixer channel's inserts with their settings, plus its volume, pan, input gain and polarity, as a named channel preset, and load one onto any channel (its inserts are replaced). Goes through the song file and reopens the song; with `song`, works on a saved file and leaves Studio One alone. See [Channel presets and the Fat Channel](#channel-presets-and-the-fat-channel). |
| `live_fat_channel` | The Fat Channel on a channel as one unit: find it (or add it), set several of its parameters in one call, bypass it, and read every parameter back grouped by section (`filter`, `gate`, `comp`, `eq`, `limiter`). |
| `live_plugin_snapshot` | Save a plug-in's current settings under a name, and restore them onto the same kind of plug-in on any channel, without saving or reopening the song. Values only, for PreSonus plug-ins; `live_plugin_preset` makes real presets. |
| `live_record_setup` | A track's **audio input**: with `track`, the input it records from and the song's inputs (Song Setup: `Channel 1`.., `Main L/R`); with `track` and `input`, set it (before/after; set back with the before value). Read and set the metronome (click, precount and its length in bars, preroll), and set record modes (replace, loop takes or mix, takes to layers, input quantize, note erase). Studio One does not expose record modes for reading, so those are reported as set, not confirmed. Auto Punch: off, in, out or both, with a punch range (Studio One punches between the loop locators; looping is not switched on). |
| `live_set_automation` | Set a channel's automation mode: off, read, touch, latch or write. `live_channels` shows each channel's mode. |
| `live_write_automation` | Write volume (in dB) or pan automation along points, straight lines between them. Scripts cannot add envelope points, so it plays the range once in Write mode with the fader following the curve, then leaves the channel in Read. Audible, and only with `confirm: true`. |
| `live_arranger` | Arranger sections: list them (live), go to one by number or name (a jump at the sync point while playing, a playhead move while stopped), step next or previous while playing, set the sync mode, create sections from markers, and **add, rename, resize, move or remove** a section (each one undo; the events under a section are not moved). With its content on every track: **copy** a section in at a position (what follows moves later), **delete** it and close the gap, or **move** it (`content: true`). The loop range is kept. |
| `live_macros` / `live_run_macro` | The macros (built-in and your own) by title, and run one by title, or only check whether it is enabled. |
| `live_time_signature` | The time signature at any positions; insert one at a bar, or remove one. Each is one undo. |
| `live_tempo` | The tempo at any positions, set the tempo of the segment containing a position, or insert a tempo change (verified: if Studio One added no tempo point, the tempo is put back and the call fails instead of retempoing the whole song). Studio One must be stopped; the playhead and loop range, which it uses to move there, are put back. Removing an inserted change takes undo, so check with `at` afterwards. |
| `live_key` | The song's key as the transport shows it (`"A♭ major"`, or none), and set it by name (`"A minor"`, `"F#"`, `"Bb major"`, `"C#m"`, `"none"`): before and after, one undo. See [The song key](#the-song-key). The chord track cannot be reached live; it stays on `song_chord_edit` and `live_reload_song`. Needs the device reinstalled (`npm run install-device`) and Studio One restarted. |
| `live_notes` | Notes in an instrument track's parts: pitch (number and name, middle C = C3), velocity 0 to 127, start, end and length in seconds, start in beats. Read-only. |
| `live_edit_notes` | Edit an instrument track's notes: transpose, set or change velocity, move, change length, quantize (to a grid like `1/16`, `1/8T` or `1/8.`, with a strength), delete (with a filter), add notes. Musical functions after Studio One's own: humanize (timing, velocity and length ranges; a seed makes it repeatable), legato (lengthen to the next note, correct overlaps, or both, with an overlap or gap; chords end together), fixed length, and scale (snap pitches to a given key and scale, the song's key, or the editor's scale; nearest, up or down, optionally keeping neighbouring notes apart). Filters by pitch and beat range. Runs through a small edit-task extension installed with the device, so no dialog opens, and Studio One's own quantize setting is left alone. |
| `live_create_part` | Make an instrument part (MIDI clip) on an instrument track from a start to an end (seconds or bars), and optionally fill it with notes. Works on an empty track. Note beats count from the start of the part. One undo removes the part and its notes. |
| `live_edit_controllers` | `song_controller_edit` for the song open in Studio One: it saves, closes, writes the parts and reopens the song, like `live_reload_song`. |
| `live_edit_envelope` | `song_envelope_edit` for the song open in Studio One: it saves, closes, writes the envelope and reopens the song, like `live_reload_song`. |
| `live_import_audio` | `song_import_audio` for the song open in Studio One, and with `create: true` it adds the audio track first (mono or stereo to match the file). It saves, closes, writes the clip and event and reopens the song, like `live_reload_song`. |
| `live_import_midi` | Import a `.mid` file into instrument tracks of the open song at a position: one part per MIDI track, on the track of the same name, added with a given instrument when the song lacks it, or every note on one track with `into`. See [MIDI files](#midi-files). |
| `live_add_notes` | Add notes to one part of an instrument track, by number or name, even an empty one. Beats count from the start of that part. Use this instead of `live_edit_notes` add on a track with more than one part, since that adds into the first. |
| `live_track_edit` | By track name: rename, recolour (`"#rrggbb"`), remove, **move** it before or after another track, **route** its output to a bus or output, move it into a **folder** (creating the folder if asked), **rename its events** (numbered in time order if asked), set the track **delay** in ms (one undo reverts it), or set which **instrument** an instrument track plays (one already in the song, by rack number, instance name or audio channel name; the result shows before and after). Rename and colour are not on the undo stack; route and instrument are set back with the "before" value they return; remove, move, folder and event renames undo. Move, route, folder, event renames and instrument run through the **MCP Track Edit** task in the extension. |
| `live_bounce` | Bounce all events on a track, in place or to a new track (the originals are muted), without dialogs. One undo reverts it; the rendered file stays in the song's Bounces folder. Mixdown and stem export open dialogs, so they are not offered. |
| `live_record` | Record, which writes a take into the song. Only runs with `confirm: true`. It can arm a track first, start from a position, set precount, and stop after N seconds. |
| `live_channels` | Live mixer: volume, pan, mute, solo, record-arm, input monitoring, automation mode, and routing (input and output by name) for each channel, and each channel's **input gain** (-24..+24 dB) and **polarity** (left, right). With `hardware: true`, also the hardware input channels' gain and polarity. To change a track's output, use `live_track_edit` with `route`; its input, `live_record_setup` with `track` and `input`. |
| `live_set_channel` | Set volume, pan, mute, solo, record-arm or input monitoring on a channel, or its Input Controls: `inputGain` (dB, the gain/trim), `invertL`, `invertR` (polarity); with `hardware: true` on a hardware input channel. Input Controls need the device reinstalled and Studio One restarted. |
| `live_add_bus` | Create a bus for some tracks (their outputs are routed into it) or a VCA that controls them. One undo removes it and puts the routing back. |
| `live_command` | Run any of the roughly 1,000 Studio One commands, e.g. `Transport/Start`, `Edit/Undo`, `File/Save` or `View/Console`. `check_only` reports whether one is enabled without running it. Commands that close the song (File/Close, Revert, Quit) are queued to run just after the call returns. |
| `live_list_commands` | Discover command names, optionally with whether each is enabled right now. |
| `live_changes` | What changed in the song since the previous call: tracks added, removed, renamed or reordered, events on each track, mixer changes (levels, mute and solo, arm, monitor, automation mode, output, plug-ins), tempo, loop, markers and sections. It compares snapshots, so it sees what you did by hand as well, as net changes. |
| `live_eval` | Run JavaScript inside Studio One to explore its object model. Opt-in only. |

## Install

You need Node.js 20 or newer and Studio One.

```sh
npx -y studio-one-mcp setup
```

That is the whole install: npm fetches the package and the guided setup below takes it from there. To work on the code instead, clone it and run setup from the checkout, which then registers that checkout:

```sh
git clone https://github.com/NeanderthalMan/studio-one-mcp.git
cd studio-one-mcp
npm install
npx studio-one-mcp setup
```

`setup` walks you through each step and asks before changing anything:

1. It finds your Studio One user profile.
2. It installs the **MCP Bridge** device into it, and a small extension (`Extensions/studio-one-mcp.edittasks`) that lets the bridge edit notes.
3. It checks for a virtual MIDI port, which acts as the bridge's doorbell:
   - **macOS:** the built-in IAC Driver. `setup` can open Audio MIDI Setup for you. Tick **Device is online** under **IAC Driver**.
   - **Windows:** install [loopMIDI](https://www.tobias-erichsen.de/software/loopmidi.html) and add a port named `studio-one-mcp`.
4. It registers the server with Claude Code (all projects) and, if you want, Claude Desktop. Installed with `npx`, it registers `npx -y studio-one-mcp@<this version>`, pinned so the server always matches the device it installed; from a clone, it registers that checkout. It backs up the Desktop config before editing it. For any other client, it prints the JSON to paste.
5. It shows the one step you do in Studio One: **Preferences… (⌘,)** on a Mac, **Options** on Windows → **External Devices → Add… → studio-one-mcp → MCP Bridge**. Set **Receive From** to your virtual MIDI port, and **Send To** to None. Restart Studio One first if it was running.
6. It waits for Studio One to answer.

From a clone, `npm run setup` does the same thing. Use `--yes` to accept the defaults, `--dry-run` to see what it would do, and `--profile <dir>` to pick a profile.

If something doesn't work, run:

```sh
npx -y studio-one-mcp doctor   # from a clone also: npm run doctor
```

It checks every link in the chain and tells you how to fix the first broken one: Node, profile, Songs folder, device installed and current, edit-task extension installed and current, MIDI port, Studio One running, bridge loaded, bridge answering, the running bridge matching the installed one (Studio One loads it only at startup, so after an update it keeps running the old one until you restart), the edit task loaded in Studio One, and MCP client registration. `setup` treats the device and the extension as one install: if either is missing or out of date (for example after an update), it offers to reinstall both.

To remove the device and the extension: `npx -y studio-one-mcp uninstall`, then remove **MCP Bridge** under External Devices.

To update: `npx -y studio-one-mcp@latest setup`. It reinstalls the device and the extension and registers the new version. From a clone: `git pull`, then `setup` again. Either way, restart Studio One afterwards: it loads the device and the extension only at startup.

**Without the live bridge:** the `song_*` tools need nothing but the MCP registration. They read your `.song` files directly.

### Configuration

| Env var | Default |
|---|---|
| `STUDIO_ONE_SONGS` | `~/Documents/Studio One/Songs` (list separated by `:` on macOS, `;` on Windows) |
| `STUDIO_ONE_PROFILE` | newest `…/PreSonus/Studio One *` user folder |
| `STUDIO_ONE_TEMPLATES` | `~/Documents/Studio One/templates`, then each install's `templates` folder (list separated by `:` on macOS, `;` on Windows) |
| `STUDIO_ONE_MCP_MIDI_PORT` | first MIDI output whose name contains `IAC` |
| `STUDIO_ONE_MCP_HOME` | `~/Library/Application Support/studio-one-mcp` (the mailbox lives here) |

## How the live bridge works

**The bridge only answers while a song is open in Studio One.** On the Start page, or after the last song is closed, every `live_*` call times out and `doctor` reports "Bridge answers" as failed. Open any song first, before you suspect MIDI setup or a restart.

Studio One runs control-surface scripts in an embedded SpiderMonkey engine. Scripts can read and write files but cannot open sockets, so the bridge is a folder. Studio One 5 also gives scripts no usable timer, so the bridge is event-driven. After writing a request, the server presses MIDI note 119 on a virtual MIDI bus (the macOS IAC Driver). The device's surface file maps that note, as a trigger control, to a toggle on a component parameter, and the component answers on each change.

```mermaid
flowchart LR
  client["MCP client<br/>(Claude)"] <-->|stdio| server["studio-one-mcp<br/>server (Node)"]
  server -->|"1 write request.json"| mailbox[("mailbox folder<br/>request.json<br/>response.json<br/>status.json")]
  server -->|"2 press note 119"| iac["virtual MIDI bus<br/>(IAC Driver)"]
  subgraph s1 ["Studio One"]
    device["MCP Bridge device<br/>(control-surface script)"]
    doc["song, mixer, transport,<br/>commands"]
    task["MCP Edit task<br/>(extension)"]
  end
  iac -->|"3 note wakes the script"| device
  mailbox -->|"4 read request"| device
  device <-->|"5 run the op"| doc
  device -.->|"note edits only"| task
  device -->|"6 write response.json"| mailbox
  mailbox -->|"7 read response"| server
```

```
status.json    device → client   session id and heartbeat; refreshed whenever the bridge runs
request.json   client → device   {id, op, args}, written atomically (tmp + rename)
response.json  device → client   {id, ok, result | error}
```

One request, step by step:

```mermaid
sequenceDiagram
  autonumber
  participant C as MCP client
  participant S as studio-one-mcp server
  participant M as mailbox folder
  participant B as IAC Driver (MIDI)
  participant D as MCP Bridge device in Studio One
  C->>S: tool call, e.g. live_set_channel
  S->>M: read status.json (is the bridge loaded?)
  S->>M: write request.json {id, op, args} (tmp file, then rename)
  loop every 150 ms until answered (5 s timeout)
    S->>B: note 119 (the doorbell)
    B->>D: trigger toggles the bridgeTick parameter
  end
  D->>M: refresh status.json (heartbeat)
  D->>M: read request.json
  Note over D: a new id? run the op in Studio One. An id already answered is skipped, so repeat presses are harmless.
  D->>M: write response.json {id, ok, result | error}
  loop every 20 ms
    S->>M: read response.json
  end
  Note over S: the response id matches the request id
  S->>C: result, or the error as a tool error
```

The client re-sends the press every 150 ms until a response arrives. The component answers each request id once, and the client sends one request at a time (the mailbox has a single slot).

For note edits (`live_edit_notes`) there is one more hop inside Studio One, described under [Editing notes](#editing-notes): the device writes the operations to `edit-request.json`, runs the **MCP Edit** command, and reads `edit-result.json` before it writes its response.

Two rules for anything that runs inside Studio One, both learned on 5.5.2:

- The bridge only answers while the Mac's display is on. When the display sleeps, Studio One stops delivering the wake-up message to scripts and every tool reports that Studio One did not answer. Wake it with `caffeinate -u -t 2` (on the lock screen it goes dark again after about 10 seconds, so repeat it).
- Never `throw`. An exception raised while Studio One is calling into a script becomes a modal **Scripting Error** dialog, even when the code catches it. While that dialog is open, some edits (mute, solo) silently do not apply. The device scripts return errors as values, and a test enforces it.
- Never call a member of a host object without first checking that it exists. A TypeError on a host object raises the same dialog.
- The same goes for code sent through `live_eval`. A `throw` there popped the dialog in testing, the first time in a session, even though the bridge catches it and reports the error.

### Editing notes

A control-surface script can read notes but not change them. Studio One's own Musical Functions (Transpose, Velocity, Quantize…) are *edit tasks*: scripts that Studio One hands the selected notes and a set of editing functions. studio-one-mcp installs one of its own, **MCP Edit**, as a user extension: a folder in the profile's `Extensions` with a ZIP `.package` inside (a loose `Scripts` folder is not scanned). It shows up as the command `Musical Functions/MCP Edit`. For `live_edit_notes`, the bridge writes the operations to `mailbox/edit-request.json`, selects the track's parts, runs that command, and reads `mailbox/edit-result.json`. The task asks for no dialog, so none opens, and it applies only a fixed set of operations, never code from the mailbox.

Studio One's Humanize, Length and Apply Scale open dialogs, so the MCP Edit task does what they do itself. They are scripts in Studio One's `musicedit.package` built from the same editing functions (`moveEvent`, `resizeEvent`, `modifyVelocity`, `modifyPitch`), and the task follows their rules. **humanize** moves notes on a quarter early and makes them louder, and moves notes on an eighth late and makes them softer. Everything else gets half the effect. The ranges are a start range in beats, a velocity range and an optional length range. With none given it uses Studio One's defaults, ±1/64 note and ±15% velocity. The random numbers come from a seed, and the seed used is returned, so a result can be repeated. **legato** has Length's three overlap modes: `legato` only lengthens, `overlapCorrection` only shortens notes that run into the next, and `both` does either. Notes that start within a sixteenth of each other form a chord and end together, and a pitch repeated inside a chord ends where it starts again. Each part is handled on its own. **scale** snaps out-of-key notes to the nearest tone (a tie goes down), or up, or down. `smart` is Apply Scale's intelligent mode, which keeps two neighbouring notes of different pitch from landing on the same tone. The scale can be a root and a type, a list of pitch classes, or the song's key. The song's key is read live from the transport's `KeySignature` parameters (`root`, `scale`, `list`, `name`); `live_key` reads and sets the same key. When the song has no key, the task uses the editor's scale, `context.musicalScale`, the one Apply Scale uses.

`live_edit_notes` cannot start from nothing: Studio One disables Musical Functions while the selected part has no notes, and an edit task's `add` goes into the first selected note's part. So `live_create_part` and `live_add_notes` run in the MCP Track Edit task instead (below). There, `MusicPartFunctions.addMusicPart(start, end, track)` makes the part (start and end are `MediaTime`s; other argument orders silently do nothing), and `MusicFunctions` has the same `createEvent` / `insertEvent` / `modifyPitch` / `modifyVelocity` / `resizeEvent` / `moveEvent` set that an edit task gets, with `moveEvent` taking beats from the start of the part.

The extension carries a second task, **MCP Track Edit** (`Track/MCP Track Edit`), for what a control-surface script cannot change on tracks: routing a channel's output (through the same `connectChannel` that Studio One's "Add Bus for Selected Channels" uses), moving tracks into folders, and renaming events. It works the same way, through `track-edit-request.json` and `track-edit-result.json`, and needs no selection. Its song-structure operations are in `McpTrackOps.js`: track order, instrument tracks, plug-ins and FX sends, single events, arranger sections, markers and time signatures. Everything one run of the task changes is one undo step. Studio One reads the package each time the task runs, so a reinstall takes effect without a restart (the bridge device itself still needs one).

What these found out about Studio One 5.5.2, in short:

- The Marker Track and Arranger Track are the first two tracks the song's own track iterator gives, and their events are the markers and sections, with names. Event times are numbers in each event's own time format (seconds, samples or quarter-note beats), converted through a `MediaTime`.
- A track leaves a folder for the top level right *after* that folder, and a top-level track does not move at all, so reordering goes through a temporary folder made at the target place.
- `DeviceEditFunctions.insertDevice` (what Studio One's own Insert FX task uses) puts plug-ins on the undo stack; the insert folder's own `insertDeviceClass` does not. Into a channel's Sends it makes an FX channel with a send. A send to an existing bus has no scripted route, so `live_add_send` with `to` adds it in the song file: it saves, closes, edits and reopens the song.
- Commands that open a dialog take its values as arguments (`findCommand(...).arguments` lists them, e.g. `Bar, Numerator, Denominator` for Insert Time Signature). Given as **numbers** they run without the dialog; given as strings the dialog opens and blocks the bridge until someone closes it.
- Edit/Paste goes to the editor's focus track, not the selected one; the task focuses the target first.
- There is no scripted way to add automation envelope points, so `live_write_automation` records them the way a person would, in Write mode. Points that already exist are moved, deleted or thinned in the song file instead (`live_edit_envelope`).
- With an arranger section selected, Edit/Copy takes the section *and* everything under it, and Edit/Paste inserts that at the playhead; Edit/Delete and Cut take only the section. Edit/Delete Time in Loop removes a range from every track, section and marker.
- `live_time_edit` sets the loop locators to the range, runs Edit/Delete Time in Loop or Edit/Insert Silence in Loop (no dialog), and puts the loop back. Studio One can also make a range from the playhead (Edit/Create Range from Cursor, then Range End to Cursor), and Edit/Delete Time and Insert Silence on that range were each one undo step on an instrument part.
- Ripple edit mode (Edit/Toggle Ripple Edit) cannot be read by a script, so it is set with a `State` argument of 1 or 0 and never reported as read. Studio One's own "VO Delete" macro does the same around Edit/Delete.
- Crossfades and fades go through `AudioFunctions` in the MCP Track Edit task, with the calls Studio One's own scripts make: `createCrossFade(left, right)` fits the crossfade to the overlap (the Create Crossfades task), `createCrossFades([left, right], seconds)` gives it a length, and `createFadeIn` / `createFadeOut(event, type, length, bend)` set each side. A crossfade is the left event's fade-out over the right event's fade-in, so removing one sets both to 0.
- Shared copies share one clip object: after Edit/Duplicate Shared, both parts' `clip` was the same object; after a plain Duplicate it was not. Audio events cut from one recording can share a clip too, so `shared` says which kind each group is. `makeIndependent` called from the bridge added no undo step and changed nothing visible, so **separate** runs Event/Separate Shared Copies, Studio One's own task, on the selected event.

### Loading sounds

Studio One 5.5 has no script call that loads a preset into an instrument: Load Preset and Import Preset open file dialogs, and a control-surface script reaches only the mixer. So `live_load_sounds` and `song_load_sounds` edit the saved `.song` file. `live_load_sounds` stops the transport, saves the song, checks every request against the saved file, keeps it as `<song> before-sounds.song.bak`, closes the song, writes the new file and opens it again. Undo history does not survive that.

- **A preset** (`preset: "Mai Rhodorgan"`, `"Poly/Blade Brass"` or a `.preset` path; `instrument_presets` lists them) replaces the instrument's saved state with the preset's `data.fxpreset`, which is the same XML.
- **Another instrument.** If the preset is for a different instrument with the same audio outputs, the track's instrument becomes that one. Tracks and mixer channels point at an instrument by UID, so only its class changes and the track keeps its notes, name, colour and routing. Presence and Mai Tai (one stereo output each) are known; other changes are refused. This is the way out for **Presence tracks that play nothing**: Presence needs its *Presence XT Core* sound set, and without it every Presence preset is silent. Load a Mai Tai preset into the track instead.
- **Impact kits** live in sound sets whose index cannot be read from outside Studio One, so they cannot be browsed. Copy one from a track in another song that has it (`from_song`, `from_track`). By default every pad is put on Impact's first output, the only one a new Impact track has a mixer channel for (`pad_outputs: "keep"` leaves them). `copy_pads` copies a pad to another note, e.g. a tambourine on 48 to 70, where a shaker pattern plays.

A track that is silent may also just be muted; check `live_channels` first. A full kit is louder than an empty Impact was, so check `live_meters` after loading.

### Instrument outputs

An instrument with several outputs, such as Impact with 16 stereo and 16 mono, starts with one mixer channel, for its first output. Studio One's own Activate Output lives in `AudioSynthEditFunctions`, which `root.createFunctions()` does not return to a script, and no command does it (so-9jm.1). So `live_enable_outputs` and `song_enable_outputs` edit the saved `.song` file, the same pass as `live_load_sounds`, and keep the old file as `<song> before-outputs.song.bak`. `song_instrument_outputs` lists the outputs first.

Each output to turn on is a port number from 1, a label (`"Impact St 2"`, `"Impact M 1"`), or `"all"`. An output that is already on is left alone. The edit copies what Studio One 5.5.2 wrote in a song with eight Impact outputs on. In `audiosynthfolder.xml` the output's `flags` gets its lowest bit set (`flags="1"`) and the new channel's UID joins the instrument's `synthChannels`. `audiomixer.xml` gains an `AudioSynthChannel` with `synthPort` (from 0), Mono or Stereo as the port is, labelled with the output's name and routed where the instrument's first channel goes. Each console bank in `mixerconsole.xml` lists the UID after the instrument's own channels. A label another channel already has gets the instrument's name added, as in `Impact St 2 (Impact 2)`, because routes and sends find a channel by its label.

For Impact, `pads` sends the pad on a note to an output that is on, e.g. `{ "note": 36, "output": "Impact St 2" }` for a kick on its own channel. Loading a kit with `live_load_sounds` puts every pad back on output 1 unless `pad_outputs` is `keep`.

This has not yet been run against Studio One. The file shape was checked against songs Studio One wrote, but whether Studio One opens a song with a hand-added channel, and whether Impact's mono outputs are numbered after the 16 stereo ones in a pad's `output`, are still to be confirmed on the Mac.

### Plug-in presets

`live_plugin_preset` loads a preset onto a plug-in by name and stores a plug-in's settings as a new preset. Studio One 5.5 has no script call for either: the survey (so-9jm.1) found that a slot's Load Preset and Store Preset commands open dialogs, and no script method takes a preset. Both therefore go through the `.song` file, the third route. A saved song keeps each plug-in's state as a file of its own, at `Presets/Channels/<channel>/<n> - <name>.fxpreset` for inserts and `Presets/Synths/…` for instruments. A `.preset` file is a zip that holds the same state as `data.fxpreset`, along with a `metainfo.xml`.

- **load** (`channel` and `slot` for an insert, numbered as `live_inserts` numbers them; or `track` for its instrument) does the same pass as `live_load_sounds`. It stops the transport, saves the song, checks the preset against the saved file, keeps the file as `<song> before-preset.song.bak`, closes the song, writes the preset's state over the slot's state and sets the name the insert shows, then opens the song again. Undo history does not survive that. An insert takes only a preset for the plug-in already in it, in the format the song keeps it in. Anything else is refused before the song is closed. Replacing an insert with a different plug-in is so-9jm.6. An instrument can change class, as in `live_load_sounds`.
- **save** saves the song if it has changes. It then writes the plug-in's state from the song file to `<user presets>/<vendor>/<plug-in>/[folder/]<name>.preset`, where `<user presets>` is `~/Documents/Studio One/Presets` or the first `STUDIO_ONE_PRESETS` root. The vendor folder is the one the plug-in's existing presets are in. If there are none, it is PreSonus for a native plug-in and "Other" for anything else. The `metainfo.xml` copies one of the plug-in's existing presets where there is one, and is built from the song's class information where there is not. `instrument_presets` lists the result and `load` takes it back; the survey saw Studio One's own preset list pick up files in that folder. An existing preset of that name is only replaced with `overwrite: true`.

The tool was built and tested against synthetic songs on Linux; it has not yet been run against Studio One itself, and no third-party (VST, AU) plug-in has been tried. Those keep whatever state format the song gives them. `live_plugin_snapshot` still holds settings without saving or reopening the song.

### FX chains and Multi Instruments

FX chains are `.multipreset` files in `<presets>/PreSonus/FX Chains/`, and Multi Instruments are `.instrument` files in `<presets>/PreSonus/Multi Instrument/`. Both are zips: a `metainfo.xml`, a `presetparts.xml` with one part per plug-in, and each plug-in's state. `fx_chains` reads them from disk (user presets first, then the factory ones) and names each one by its path under that folder without the extension, which is how Studio One's own preset lists know it.

- **Loading a chain** (`live_fx_chain` with `action: "load"`) runs in the MCP Track Edit task. It makes the same calls as Studio One's Insert FX script (`audioedit.package` on 5.5.2): a `Host:PresetParam` list of FX chains finds the chain by that path, and `DeviceEditFunctions.insertDevice(<channel's Inserts>, chain)` loads it after the inserts already there. One undo takes it off. The result lists the channel's inserts afterwards.
- **Adding a Multi Instrument** (`live_add_instrument_track` with `multi_instrument`) also runs in the edit task. It adds an instrument track, loads the preset with `MusicPartFunctions.addInstrument(preset)` and connects the track to it, as Studio One's Insert Instrument script does. One undo removes both.
- **Storing a chain** (`live_fx_chain` with `action: "save"`) goes through the song file, the third route. The Inserts rack's Store FX Chain command opens a dialog, and no script call stores one. The tool saves the song if it has changes. It then reads the channel's inserts from `Devices/audiomixer.xml` and their states from `Presets/Channels/<channel>/`, and writes `<user presets>/PreSonus/FX Chains/[folder/]<name>.multipreset`. Each part carries the attributes Studio One 5.5.2 writes: class, `DeviceSlot:ghostData`, device and slot ids, `DeviceSlot:bypass` for a bypassed insert, and the data file and its type. An existing chain of that name is only replaced with `overwrite: true`.

None of this has been run against Studio One yet, because so-9jm.3 was built on a machine without it. The load paths copy calls from Studio One's own scripts. The stored format copies the factory chains and one chain saved by Studio One 5.5.2, but no stored chain has been loaded back into Studio One. Whether Studio One's preset list picks up a newly stored chain without a restart is also unknown. The edit-task ops need the device reinstalled (`npm run install-device`) and Studio One restarted.

### Channel presets and the Fat Channel

Studio One 5.5's own channel-preset commands (Presets/Store Preset, Load Preset File, Import Preset, Export Preset) take no arguments and open file dialogs (so-d4c.1). So `live_channel_preset` uses the third route, the `.song` file plus a reopen.

- **Saving** (`action: "save"`) saves the open song if it has changes. It then reads the channel from `Devices/audiomixer.xml`: each pre-fader insert's block and its state file under `Presets/Channels/<channel>/`, the volume (`gain`) and pan on the channel, and input gain and polarity (`InputFX`) where the channel has Input Controls. It writes `<data folder>/channel-presets/[folder/]<name>.channelpreset`. The file is a zip laid out like an FX chain (`metainfo.xml`, `presetparts.xml`, `Data/*`, as `live_fx_chain` writes them), with one extra file, `channelpreset.xml`, which holds the settings and the insert blocks.
- **Loading** (`action: "load"`) replaces the channel's inserts with the preset's and sets its volume, pan and input settings. `inserts: false` or `settings: false` leaves that part alone. Each insert gets new UIDs, so the same preset can go on two channels of one song, and its state is written to `Presets/Channels/<new channel>/<n> - <plug-in>.<ext>`. The edit is made the way `live_plugin_preset` makes one: stop, save, close, write (the old file is kept as `<song> before-channel-preset.song.bak`) and reopen. Undo history is lost.
- **`action: "list"`** shows the saved presets, with the channel each came from, its plug-ins and its settings.

A preset leaves out sends, the output, mute and solo. Sends and the output point at other channels of one song by UID, and mute and solo are state rather than sound. Post-fader inserts are not carried either.

The Fat Channel is a single plug-in in 5.5.2's effect list, so `live_fat_channel` needs no new access to Studio One. It is built from the plug-in ops the bridge already has: `inserts` finds it, the Track Edit task's `addPlugin` adds it when `add: true` is passed, `setPluginParam` sets each entry of `set` (a string is display text, a number a raw value), `setInsertBypass` handles `bypassed`, and `pluginParams` reads it back. Parameter names come from Fat Channel presets and Studio One's remote-control map, as for `live_plugin_params`, and the result groups them by the part before the dot (`comp.threshold` goes under `comp`).

Neither tool has been run against Studio One yet, because so-d4c.8 was built on a machine without it. The preset's insert blocks are copied from the song as Studio One wrote them, but nobody has yet checked that a song edited this way opens with the copied plug-ins in their saved state. A `.channelpreset` is not a format Studio One knows. Its FX chain files are laid out as `live_fx_chain` writes them, but none has been copied into `FX Chains` and loaded as one.

### Editing the song file

Some changes have no script call, so they are made in the saved `.song`: sounds (above), a channel's output (`routes`), and a send to a bus or FX channel that already exists (`sends`, in dB, silent by default; a send that is already there has its level set). `song_mixer` lists the channels by label. A label that two channels share, a target that is not a bus, FX channel or output (`"main"` is the main out), or an edit that would make a loop is refused before anything is written.

The chord track is edited the same way: see [The chord track](#the-chord-track).

For a closed song use `song_mix_edit` / `song_load_sounds` / `song_chord_edit` / `song_note_edit` / `song_controller_edit` / `song_pattern_edit` / `song_pitch_name_edit`. For the open one, `live_reload_song` does the whole pass: it stops the transport, saves if there is anything to save, checks every edit against the saved file, keeps it as `<song> before-edit.song.bak`, closes the song, writes the file, opens it again and waits for it. With nothing to change it just reloads the song from disk.

**Closing a song from a script.** Run inside a bridge call, File/Close tears down the script that is running it, and Studio One 5.5.2 crashed (EXC_BAD_ACCESS in `jsengine`) doing exactly that right after a save. The bridge now hands song-closing commands to Studio One's `deferCommand`, which runs them after the call has returned. A Studio One still running an older bridge is refused rather than crashed: run `npm run install-device` and restart Studio One.

### Opening, creating and closing songs

Studio One's File/Open and File/New Song take no file argument and only open dialogs, and the `DocumentManager` that scripts can see has the active song but no list of open songs and no way to pick one. So these tools take the third route in the reachability order: work on the song file and let Studio One open it.

- `live_open_song` hands the `.song` to the OS (`open -a "Studio One 5"` on macOS, `start` on Windows) and waits until the bridge answers with that song. If the song is already open in another tab, Studio One brings it forward instead, so `live_switch_song` is the same call. Songs that were open stay open.
- `live_new_song` copies a template's song into `<Songs>/<title>/<title>.song` with `Document:Title` set to the new title, makes its `Media` folder and opens it. A template is a `.songtemplate` file next to the `.data` file it names, and that `.data` file is a zipped song; a plain `.song` works as a template too. A title whose song folder already exists is refused, so nothing is overwritten.
- `live_close_song` stops the transport, saves the song if it has changes, then closes it through the bridge's deferred `closeSong` (see above) and waits until it has gone. With `save: false` a song with unsaved changes is refused, because Studio One would stop on its "Save changes?" dialog and nothing can answer it. A song that has never been saved is refused for the same reason.

The tests run against a fake bridge. Opening and creating were checked against Studio One 5.5.2 only as far as the reachability survey went (so-ciz.1), not by running these tools.

### Song Setup and meta information

File/Document Setup takes no arguments and always opens the Song Setup dialog. The live `SongSetup` object under `ActiveDocument` holds only the dialog's defaults until the dialog opens (so-ciz.1). So `song_setup_edit` and `live_set_song_setup` take the third route: they edit the saved song, read it back, and for the open song they reopen it.

- **Read** (`song_setup`): the sample rate and the timecode settings come from `timeContext` in `Song/song.xml`, and the bit depth and meta information from `metainfo.xml`. The Start and End markers are given in beats, bar and seconds, and the song length comes from Root `length`. The popup, copyrighted and master-with-effects flags are on the `<Song>` element.
- **Start and end** move the Marker Track's Start and End markers. Moving End also sets Root `length` and `Media:Length`, which Studio One keeps equal to the End marker's time. The end must come after the start.
- **Timecode** is written as the song stores it: `frameType`, `frameOffset`, `timeOffset` and `barOffset`. Which `frameType` number stands for which frame rate has not been checked against the dialog. `frameType` is also written to `Media:FrameType`.
- **Meta information** covers the fields a saved song has been seen to hold: title (`Document:Title`), artist, artist page, genre, year (`Media:*`) and creator (`Document:Creator`). The dialog's other fields (album, composer, songwriter, arranger, copyright, description, keywords, comment) are not written. No saved song here had them filled, so the names they are saved under are not known. `song_setup` lists any other meta attribute a file has under `otherMetadata`.
- **The sample rate** is refused (see below).

The tests use `test/fixtures/ccprobe.song`, saved by Studio One 5.5.2, and a fake bridge. Nobody has yet checked in Studio One that it loads each edited value.

### The chord track

`song_read` and `song_chords` read a saved song's chord track (each chord with its bar, beat, seconds and length) and its key signatures. `song_chords` with `analyze` also estimates the key and one chord per bar, or per half bar, from the instrument notes. Drum tracks are left out by name ("Kick", "5 Snare 1", "Hihat"…), or you can name the tracks to use.

`song_chord_edit` writes the chord track of a closed song and keeps the old file as `<song> before-chords.song.bak`. `live_reload_song` does the same for the open song with `chords` or `chords_from_notes`. Give chords by name and position (`{ "chord": "Am7", "at": "5.3" }`; each runs to the next one, and the last to the end of its bar), or `from_notes` to write the estimate, or `clear`. Chord roots are spelled in the song's key: Bb, not A#, in C minor. Slash chords are read but not written yet.

Studio One 5.5 writes no chord track into a song until one is used, so the file needs one first: open it with View > Open Chord Track, add any chord, and save. The tool says so when it is missing.

The format and the estimation are ported from [studio-one-file](https://github.com/halkawasemi/studio-one-file) by halkawasemi (MIT), with the author's blessing ([#5](https://github.com/NeanderthalMan/studio-one-mcp/issues/5)): `ChordEvent` start and length are beats; `root` is a circle-of-fifths index (pitch class = 7 × root mod 12, so -2 is Bb), the same index `KeySignatureMap` uses; `intervals` holds 12 slots from the root, with `FF` marking a chord tone; `type` is 0 for the major family, 1 minor, 4 sus2 and 5 sus4. The key is estimated with Krumhansl–Schmuckler profiles.

Scripts cannot reach the chord track of the open song. On Studio One 5.5.2 there is no document object for it, `ChordFunctions.createEvent` makes no chord event of any kind, and the arrange editor's model has no chords, so the chord track is edited only through the saved file as above.

### The song key

`live_key` reads and sets the key on the transport, through its `KeySignature` parameters (`root`, `scale`, `list`, `name`). Setting is choosing an entry of `list`, which is one undo step. Studio One does not say which entry is which key. The order the tool uses comes from one point seen live (entry 2 is A♭ major, entry 26 is no key) and from the shape of the parameters: 13 major keys, G♭ to F♯ by fifths (entries 0 to 12), then 13 minor keys, E♭ minor to D♯ minor (13 to 25). Keys outside those are respelled, so C♯ major is set as D♭ major. Until that order is confirmed on every entry, the tool checks the key Studio One shows after setting, and if it is not the key asked for, sets the old one back and fails. `index` sets an entry directly. This is the key the transport shows. Key changes later in the song are read from the saved file with `song_chords`.

### Watching for changes

`live_changes` takes a snapshot of the song on every call (tracks and their events, the mixer, plug-ins, tempo, loop, markers and sections), keeps it in the studio-one-mcp data folder per song, and reports the difference from the previous one. The first call for a song only takes a look. Changes are net (a fader moved and moved back is no change) and do not say who made them.

Studio One 5.5.2 can also notify scripts of changes (`Host.Signals.advise`), and a live feed built on that was tried and dropped: it crashed Studio One three times. Reading a parameter's text while a song was closing crashed it at once; unsubscribing from an object that was already gone crashed it about a minute later; and unsubscribing while Studio One quit crashed it at quit. A close does send the DocumentManager's `activeDocumentChanged` before tearing the song down, but there is no such notice before quitting, so there is no safe moment to let go. Comparing snapshots touches none of that.

### Undo

Changing a mixer parameter and setting it back (volume, monitor, a plug-in parameter, automation mode) is recorded as one undo step that changes nothing, and it is recorded late, on top of edits made after it. So an Undo right after such a change can remove that invisible step instead of the edit you just made. Check the song after undoing, and undo again until your edit is gone. The live tests do exactly that, and they stop and redo if an undo changes the song's track or channel count unexpectedly.

`live_undo` reports each step in `undid` ("Mixtool removed from Guitar"). Studio One 5.5.2 does not give scripts the step titles its History window shows, so the text comes from comparing the song before and after; a step the comparison cannot see, such as a plug-in parameter, is reported as that. Right after `live_add_plugin`, one `live_undo` always takes the plug-in off: if a late mixer step is on top instead, it is redone and the plug-in is removed directly. This holds as long as nothing else was edited through these tools and no visible change was made in Studio One in between.

### Finding where a tool lives

`node scripts/b7e-tool.js <tool>` prints everywhere one tool is put together, as `file:line`: the `server.tool(...)` block in `src/server.js`, the `src/` functions it reaches, the bridge ops it calls and their `case` lines in `device/StudioOneMCP/BridgeCore.js` (or the edit-task op in `McpTrackOps.js`), its entry in the hard-coded tool list in `test/server.test.js`, and its README row. A tool missing from the test list or the README is printed as `MISSING`. It takes several names, globs (`'song_*'`) or prefixes; `--op <name>` goes the other way, from a bridge op to the tools that reach it (calls whose op is not a literal are marked `UNRESOLVED`); with no argument it lists every tool with its line. `--brief` drops the block, `--json` prints the same data as JSON, `--dir <path>` picks another checkout. An unknown name exits 1 with suggestions. It only reads files, so it needs neither Studio One nor a Mac. It exists because adding a tool means touching the server, the bridge, the test list and this README, and the test list is only found by running the suite red.

## Testing

```sh
npm test            # unit and end-to-end tests; no Studio One needed
npm run test:live   # against a running Studio One with the bridge installed
```

The unit tests run the real device scripts and the edit task under `node:vm` against a fake Studio One host (`test/helpers/s1host.js`). The live tests change only what they restore, and check the song afterwards (tracks, channels and the track selection are compared at the end of the run). They never record, save or bounce.

- Set and set back: one channel's mute, solo, volume, monitor and automation mode; a plug-in parameter (directly and through a snapshot); a send level; the metronome's click and precount length; the tempo, playhead and loop; takes (next/previous and go-to).
- Edits that are then undone: a split, an added track, an added and duplicated take, a bus, and note edits (a transpose, a velocity and a quantize) through the edit task; a track moved, a plug-in added, an instrument track added, an event moved with gain and a fade, an event copied, a section added and renamed, a named marker added and renamed. Undo runs until the edit is gone (see [Undo](#undo)).
- A time signature inserted at bar 9 and removed again.
- Not in the live suite: `live_add_send` (not reliably undone) and `live_write_automation` (it plays the song). Both were checked by hand on a scratch song, the automation by saving and reading the envelope back.
- A marker is added at 3.25 s and deleted; a track's events are muted and unmuted; a track is muted and muted again (track mute is not on the undo stack); a scratch track is added, renamed, recoloured and removed.
- Some tests need something in the song and skip without it: a PreSonus plug-in on a channel, a send, a track with takes, an instrument track with notes, and two saved arranger sections.

File/Save is only checked, never run. Record modes and bouncing are not in the live suite: record modes cannot be read back to restore them, and every bounce leaves a file in the song folder.

Security: anything that can write to the mailbox folder, which means anything running as your user, can drive Studio One through it. With `--allow-eval`, it can also run arbitrary script inside Studio One. Keep the folder local, and leave eval off unless you are exploring.

### Controllers and pitch bend

Studio One's scripts can edit notes but have no call that creates controller events, so `song_controller_edit` and `live_edit_controllers` write them into the part's own file inside the song (`Performances/<track>/<part>(n).musicx`). For the open song, `live_edit_controllers` takes the `live_reload_song` route: save, close, write, reopen. Undo history is lost, and the old file is kept as `<song> before-controllers.song.bak`.

Each shape writes one lane: a CC number (1 mod wheel, 7 volume, 11 expression, 64 sustain…) or `pitchbend`:

- `ramp`: a swell or fade from `from` to `to` between two song positions (`curve` linear, exp, log or scurve).
- `vibrato`: on every note at least `min_length` beats long, starting `delay` beats in, fading in over `fade_in`, at `rate` cycles a beat, back to rest at the note end. It goes on CC1 by default, or on pitch bend.
- `scoop`: steps down `semitones` at each note start and bends up to pitch over `beats`.
- `fall`: bends down `semitones` over the last `beats` of each note, then resets.
- `points`: the values you give, at the positions you give.

`remove` deletes every point of a lane between `from` and `to` (song positions; an end left out reaches the edge of the part, so `{ "controller": 11 }` empties the lane). It runs before the shapes, so `remove` plus `points` over the same stretch changes those points rather than adding to them.

Scoops and falls take `notes: "phrase-start"` / `"phrase-end"` to touch only notes after or before a gap. Every note shape also filters by `pitch` and `from`/`to`. Values are 0–127; pitch bend is in semitones over `bend_range` (the instrument's bend range, default 2). A shape replaces whatever its lane held over the stretch it covers, so running it again does not stack. The notes and every other lane are kept byte for byte, and the part is read back before the song is written.

The format comes from `ccprobe.song` (`test/fixtures/`), which Studio One 5.5.2 saved from a MIDI file with known controller values. The `.musicx` is UBJSON, `{ timeFormat, events: [notes], envelopes: [lanes] }`. A lane looks like `{ identity: "Control/<n>", title, [stepcount], [bipolar], [autoreset], events: [{ start?, value }] }`:

- Pitch bend is `Control/128`.
- `start` is in clip beats, like the notes, and is left out when it is 0.
- `value` runs 0–1: a CC value is v/127, and pitch bend is the 14-bit bend divided by 16383, so centre is 0.50003.
- Studio One draws straight lines between points and writes a MIDI step as two points at one beat.
- Sustain and pitch bend lanes start with a reset point at beat -0.0005.

### Notes in the song file

`live_add_notes` and `live_edit_notes` change the open song's notes through the bridge. `song_note_edit` does it in the saved file, with no Studio One running, in the part's own `Performances/<track>/<part>(n).musicx`. For the open song, pass the same edits to `live_reload_song` as `notes` (one entry per track or part), and controller edits as `controllers`. They are checked against the saved file first; then the song is saved, closed, written and reopened, undo history is lost, and the old file is kept as `<song> before-edit.song.bak`.

`song_part_notes` lists each part's notes with an id. `song_note_edit` takes `add` (`at` a song position, `pitch`, `length` in beats, `velocity` 1–127, default 100), `delete` (ids) and `update` (an id and any of `at`, `pitch`, `length`, `velocity`). Ids belong to a part, so with more than one part on the track, give `part` for deletes and updates; an add without it goes to the part whose span holds its position. A note has to start inside a part. Ids are never renumbered and a new note gets the largest id plus one. Notes stay sorted by start. Every note the edit does not touch keeps its bytes, and the part is read back before the song is written. Parts that share their notes change together.

The note format and the editing rules are ported from [studio-one-file](https://github.com/halkawasemi/studio-one-file) (`songfile/musicx.py`, `songfile/editing.py`). A note is `{ start?, pitch, noteId, length, velocity }` in that key order. `start` and `length` are clip beats (`start` is left out at 0), and `velocity` runs 0–1 (a float32 of v/127). Songs saved by Studio One 4 have no `noteId`, so their notes are numbered in file order and stay without one.

### Patterns

Studio One 5.5.2 lets a script turn a selected part into a pattern (`live_command` "Instrument Parts/Convert Part to Pattern", and back), but nothing past that: a pattern event has no sequence iterator, the Pattern/* commands work only while the pattern editor has focus and take no arguments, and there are no pattern functions in an edit task (so-97c.1). So `song_pattern_edit` writes patterns into the saved song, and `live_reload_song` does the same for the open one with `patterns` (save, close, write, reopen; undo history is lost).

Each edit names an instrument `track` and either `create: { at, name? }` for a new pattern part or `part` (counted from 1 in time order, as `song_patterns` lists them) for an existing one. `steps` (default 16), `step_length` in beats (0.25 is a 16th) and `melodic` apply to every variation. `variations` is the whole list, in order: each entry can set `title`, its own `steps` / `step_length` / `melodic`, and `notes` (`step` from 1, `pitch`, `velocity` 1–127 default 100, `muted`). Entry n keeps the id, title and notes of the variation n that was there unless it gives new ones, and variations past the end are deleted. `active` picks the variation the part plays (a number or a title), and `length` sets the part's length in beats; the part loops its variation to fill it. A new part is one pass of its variation long unless `length` says otherwise.

In the file, the part is a `MusicPatternPart` in `Song/song.xml`, its clip is a `MusicPatternClip` in the media pool's "Pattern" folder, and its variations are XML in `Performances/<track>/<name>(n).pattern`. The format was read from the factory "House Techno" template that ships with Studio One 5.5.2. Patterns written this way were checked in Studio One 5.5.2. "Instrument Parts/Convert Pattern to Part" turned both variations of a written pattern into notes on the written steps, pitches and velocities (muted steps make no note), and a save from Studio One kept every variation, step, velocity, mute, step count, step length and the active variation. Studio One adds a `noteId` to each step when it saves. Playback was not listened to. The old file is kept as `<song> before-patterns.song.bak` (`before-edit` through `live_reload_song`).

### Pitch names (drum maps)

> **Studio One 5.5.2 does not load the names these tools write** (checked 2026-12-28, so-97c.9). `drum_mode` works: the editor opens in Drum View. The rows are unnamed, Studio One reads no names for the track, and its next save removes the list from the file. That was the same for a track with no instrument and for one playing Mojito, with and without the template's `triggerMode` and `color` attributes. The names on the factory template's Impact tracks come from Impact itself, not from the saved list. Finding where Studio One keeps names you set yourself is so-97c.11. What follows describes what the tools do to the file.

Studio One 5 has no separate drum map. Drum View and the editor's keyboard show the track's pitch names. A script can read them (`MusicPartFunctions.createPitchNameList(track)`, which is the bridge's `pitchNames` op and `live_pitch_names`). It can also fill a detached list from a `.pitchlist` file, but nothing a script can call puts names on a track (so-97c.1). So `song_pitch_name_edit` writes them into the saved song. `live_edit_pitch_names` and `live_reload_song` with `pitch_names` do the same for the open song (save, close, write, reopen; undo history is lost).

An edit names an instrument `track` and gives any of the following. `set` replaces the track's names with a set's, either a name from `pitch_name_sets` such as "GM Drums" or a `.pitchlist` path. `clear` removes them. `names` sets pitches one by one on top of those: `pitch` is a number or a note name like "C1", and `name` "" removes a name. `drum_mode` opens the track's editor in Drum View or the piano roll. Sets are the `.pitchlist` files in Studio One's preset folders ("Pitch Names" under each preset root; `STUDIO_ONE_PITCH_NAMES` overrides them). The factory one is GM Drums, and a copy of it is built in, so it is there without Studio One installed.

While the file holds names for a track, every note and pattern tool takes them as a pitch: `song_note_edit`, `song_pattern_edit`, `live_add_notes`, `live_create_part`, and `notes` / `patterns` in `live_reload_song`. Matching ignores case, spaces and punctuation, and a unique part of a name is enough. "Kick", "Snare", "Hat", "Open Hat", "Clap", "Crash" and "Ride" also find the GM names ("Bass Drum", "Acoustic Snare", "Closed HiHat"...). A name that matches more than one pitch is refused with the candidates. Note names such as "C1" and "F#1" always work (60 is C3). `live_add_notes` and `live_create_part` look names up in what the track shows now, or in its last save when the device predates `pitchNames`. In `live_reload_song`, pitch-name edits run before notes and patterns, so one call can apply GM Drums and write a beat with "Kick" and "Snare".

In the file, the names are a `<Music.PitchNameList x:id="pitchNameFallbacks">` of `<Music.PitchName pitch="36" name="Bass Drum" color="…"/>` inside the track's `<Attributes x:id="attributes" drumMode="1" …>` in `Song/song.xml`. A track that was never opened in an editor has no such element, so one is added before its events. The format was read from the factory "House Techno" templates of Studio One 5.5.2, whose drum tracks carry it. The old file is kept as `<song> before-pitchnames.song.bak` (`before-edit` through `live_reload_song`).

### Plug-in state in the song file

A saved song keeps each plug-in's state as a file of its own, named by the slot's `presetPath`. For a VST3 plug-in that file is a `.vstpreset`. `song_plugin_state` reads it for a track's instrument (`track`) or an insert (`channel` and `slot`). When the state is text, it lists every parameter with its block path, key and value. `song_plugin_state_edit` sets those parameters (`set: [{ path, key, value, occurrence? }]`) in a closed song, and `live_reload_song` does the same for the open one with `plugin_state`. Only Toontrack EZdrummer 3, EZbass and EZkeys 2 are edited this way. Their state is a plain-text list of `key value` lines in `name { … }` blocks, and a value is written exactly as given, in the state's own units and quoting.

Most plug-ins keep their state as opaque binary. Kontakt is one. For those, `song_plugin_transplant` (and `live_reload_song` with `transplant`) replaces the whole state with the same plug-in's state from another song (`from: { song, track }` or `{ song, channel, slot }`) or from a `.vstpreset` file (`from: { file }`). That carries a sound built in one song into another. The class ids have to match, because a state made for another plug-in will not load. `force` writes it anyway. The state file keeps its name, and the slot's preset name in Studio One is not changed. Every edit keeps the old song as `<song> before-plugin.song.bak` (`before-edit` through `live_reload_song`).

The container and the Toontrack format are ported from [studio-one-file](https://github.com/halkawasemi/studio-one-file) (`songfile/vstpreset.py`, and `ToontrackDriver` in `songfile/preset_drivers.py`). A `.vstpreset` is a 48-byte header (`VST3`, the class id as 32 hex characters, and the chunk list's offset), then the chunks (`Comp`, `Cont`, `Info`), then the chunk list. A rebuild keeps every chunk it does not replace byte for byte. EZdrummer and EZbass wrap the text in a JUCE `VstW` header with two big-endian lengths covering it. An edit moves both lengths by the same number of bytes, and a wrapper whose lengths do not match that layout is refused rather than guessed at. Their drivers for other plug-ins (MODO BASS, Omnisphere, Scaler, Vital, UJAM, Waves, Falcon) are not ported. The fixtures are synthetic, built from the format as studio-one-file verified it, because no song with these plug-ins is checked in.

### Automation envelope points

Studio One 5.5.2 gives scripts no way to reach the points of an automation envelope (see [What scripts cannot reach](#what-scripts-cannot-reach-studio-one-55)). The survey for so-hhn.1 tried the routes in order: a control-surface script through the bridge, then an edit task in the extension. Neither can read, move or thin a single point, so `song_envelope_edit` and `live_edit_envelope` take the third route and edit the envelope's own file inside the song, `Envelopes/<channel>/<parameter>.envelopex`. For the open song, `live_edit_envelope` goes the `live_reload_song` way: save, close, write, reopen. Undo history is lost, and the old file is kept as `<song> before-envelope.song.bak`.

`song_envelopes` lists each envelope's points, numbered from 1, with the position in beats, bars and seconds and the value as stored. An edit picks points by those numbers (`points`) or by song positions (`from`/`to`), then does one of three things:

- `move`: `shift` moves the points by that many beats, `value` sets them to a value, and `value_by` nudges their values (held to 0–1). A point may not pass one that stays put, because Studio One keeps points in time order. Pick both, or move less.
- `delete`: removes the picked points.
- `thin`: removes points that lie within `tolerance` (default 0.005, in value units) of the straight line through the points kept around them (Ramer–Douglas–Peucker, measured vertically). It works on every point unless you pick some, and it always keeps the first and last point of each run you pick. It is meant for the dense passes that Write mode and `live_write_automation` leave behind.

Points the edit leaves alone keep their bytes exactly as Studio One wrote them. A moved point has only its start or value replaced, and the envelope is read back before the song is written.

The format comes from a song Studio One 5.5.2 saved after a Write-mode volume pass. Its bytes are in `test/envelopes.test.js`. The file is UBJSON, `{ [bipolar], events: [{ start?, value }] }`:

- `start` is left out when it is 0, and is written as a full float64. It is taken to be quarter-note beats, as in the `.musicx` lanes and the song's events. The sample song ran at 120 bpm, which cannot tell beats from seconds, so this is inferred rather than checked against a song at another tempo.
- `value` runs 0–1 and is stored as a float32 inside a float64. Pan is bipolar, with 0.5 at centre. Volume values are given as stored, not in dB.
- Studio One draws straight lines between points, and writes a step as two points at one position.

### Importing audio files and loops

Studio One 5.5.2 gives scripts no way to put a file on a track. The survey for so-ooa.1 tried the routes in order. Song/Import File declares no arguments, so it always opens its file dialog. In the edit task and the bridge, `AudioFunctions` can add tracks and empty events but nothing there takes a file, and `createFunctions` returns null for the media pool. So `song_import_audio` and `live_import_audio` take the third route and write the song file:

- `Song/mediapool.xml` gets an `<AudioClip>` in the pool's Audio folder, with the file's URL and its `format` (`frameCount`, `sampleRate`, `numChannels`, `bitDepth`), read from the file's own WAV or AIFF header. The URL is `file://` and the plain path. Studio One does not decode percent-encoding, so a `%20` would make it look for a file with those characters in its name. If the pool already has a clip for that file, it is reused and its `useCount` goes up.
- `Song/song.xml` gets an `<AudioEvent clipID start length name>` on the named audio track, in its active take when it has takes. `start` is in quarter-note beats. `length` is the file's duration in seconds, marked by `timeFormat="0"`, which is how Studio One saves an event whose clip has no file tempo. A clip already in the pool with a file tempo is stretched to the song, so its event is sized in the clip's own beats (`timeFormat="2"`), and the result says `stretchedFromBpm`. A clip with more than one tempo of its own is refused.

The song refers to the file where it is, the way it does when you drag one in from outside the song folder. Media/Copy External Files gathers it into the song's Media folder. The edited song is read back before it is written. The tool returns where the event landed, how long it is, the file's format, and which events on the track it overlaps.

For the open song, `live_import_audio` goes the `live_reload_song` way: save, close, write, reopen. Undo history is lost, and the old file is kept as `<song> before-import.song.bak`. With `create: true`, a track that is not there yet is made live first through Track/Add Audio Track, mono or stereo to match the file, and renamed. It is made live because a new track needs a mixer channel that only Studio One makes. The track is then saved with the song before the event is written. For the same reason, `song_import_audio` on a closed song needs the track to exist already.

Loops: a WAV or AIFF loop from the Browser, a sound set or Musicloops imports like any other file. Two kinds are refused. A packed `.audioloop` holds its audio inside its own container, which would have to be unpacked to a WAV first. A `.musicloop` is notes and an instrument, not audio, so its notes go on an instrument track through `live_add_notes`. Loops that live only inside a sound set's package have no file of their own to give, so they cannot be imported this way either.

This was checked in Studio One 5.5.2 on a Mac (so-ooa.6), with `live_import_audio` on a copy of a scratch song. At 90 bpm a mono 24-bit WAV went onto an existing track at bar 9, a stereo 16-bit one onto a track made with `create: true` at bar 17, and a 48 kHz float one onto an existing track at bar 25 of the 44.1 kHz song. Each song opened, and each event was at its bar with the audio's full length. The channel meters showed signal inside each event and silence after it, and silence before the two that were measured there. File names with spaces, `%20`, `#`, `&`, quotes and accents were found. AIFF files, a song with a tempo change and Windows were not tried.

The check found two faults in the first version. It percent-encoded the URL, so a file with a space in its path came up under Locate Missing Files, and that dialog blocks the bridge. It also gave the length in beats, which Studio One turns into seconds at 120 bpm whatever the song's tempo is, so 4.1 s of audio at 90 bpm became a 3.075 s event. A song imported into by that version keeps the bad URL: import the file again, and delete the old event.

### MIDI files

Studio One's own MIDI file import and export cannot be run without a dialog. The so-ooa.1 survey found that Song/Import File declares no arguments and opens its file dialog, Event/Export Selection opens a dialog, and 5.5.2 has no Export MIDI File command. Opening a `.mid` through the operating system makes Studio One start a new song from it, which does not put it into the song you have open. So `live_import_midi` and `song_export_midi` read and write the Standard MIDI File in Node (`src/midifile.js`). Studio One is reached the way the reachability order puts first: the bridge, through the edit tasks it already drives.

- **Import** (`live_import_midi`) parses the file and puts each MIDI track that has notes on the instrument track of the same name, as one part. Type 0 files, or any file with `split_channels`, get one track per MIDI channel, named `<name> chN`. The part starts at `position`, where the file's beat 0 lands, and runs to the end of the bar in which its last note ends, counting bars in the file's first time signature. Parts are made with the same MCP Track Edit op as `live_create_part`, and notes beyond the first 200 go in through `live_add_notes`' op. A track the song lacks is added with `instrument`, as `live_add_instrument_track` does. Without an instrument the tool refuses before it changes anything. `into` sends every note to one existing track. The song's tempo and time signature stay as they are. The file's tempo and time signature come back in the result, ready for `live_tempo` and `live_time_signature`. Part boundaries are turned into seconds with the tempo map from the song's last save, so save first if you have changed the tempo since. Each part, and each added track, is one undo step.
- **Export** (`song_export_midi`) reads the notes from the saved song (`song_read` decodes them from `Performances/*.musicx`) and writes a type 1 file at 480 ticks per quarter note. The first track holds the song title, the tempo map and the time signatures, and each instrument track that follows is named after its Studio One track. A tempo ramp is written as a step. Notes hidden past a part's edges are left out, as Studio One leaves them unheard. Muted parts are also left out unless `include_muted` is set. `from`/`to` keep the notes that start in that range, and the file then starts at `from`, with the tempo and time signature in effect there. For the open song, unsaved edits are not in the file unless `save: true` saves first. By default the file is `<song folder>/<title>.mid`, and the tool will not overwrite an existing file unless `overwrite` is set.

Neither tool has been run against Studio One yet: so-ooa.3 was built on a machine without it. The import calls only the bridge ops that `live_create_part`, `live_add_notes` and `live_add_instrument_track` already use. The export reads only saved songs and writes a file.

## Format notes (`.song`)

These were verified on songs saved by Studio One 5.5.2:

- Events and markers with `timeFormat="2"` are in **quarter-note beats**. An audio event's `length` equals the clip's `frameCount / sampleRate × bpm / 60`.
- `TempoMapSegment@tempo` is **seconds per quarter note**, so 0.5 means 120 bpm.
- The transport's position and loop points are in **seconds**.
- Mixer `gain` is linear amplitude, and `pan` runs from 0 to 1 with 0.5 as centre.
- A track's takes are `Layers`, and `MediaTrack@activeLayer` picks the one that plays.
- Tracks link to mixer channels through `UID x:id="channelID"`, which matches the channel's `uniqueID`.
- Insert slots are the unnamed `<Attributes name="FXnn">` children of `Inserts`. Siblings with an `x:id` (`Presets`, `Combinator`) are rack state.
- `KeySignatureMap` holds `<Attributes root="0" scale="" start="0"/>` in a song whose key was never set. `root` is the number of sharps (negative for flats), and `scale` is empty until a key is chosen.
- There is no `ChordTrack` element until the chord track is used. Its format is under [The chord track](#the-chord-track).

## What scripts cannot reach (Studio One 5.5)

Each feature area was surveyed on Studio One 5.5.2 (December 2026) in this order: a call from the control-surface script (the bridge), a call from an edit task in the extension, then a `.song` edit plus `live_reload_song`. The items below matched none of these, so there is no tool for them. The bead id is the tracker issue that holds the evidence.

A command with no declared arguments (`findCommand(...).arguments` is empty) always opens its dialog, so "opens a dialog" below means there are no values to pass instead. Some items are marked as needing a saved sample song. For those, no song on the Mac had the feature, so the `.song` format is unknown and may turn out to be writable.

### Not reachable at all

| Item | Why | Bead |
|---|---|---|
| Audio to MIDI (chords, melody, groove from audio) | Only a drag-and-drop gesture. No command, edit task, script function or `.song` element runs detection. | so-qh6.12 |
| Track presets | Studio One 5.5 has none. They arrived in Studio One 6. | so-1jo.3 |
| Freeze and unfreeze tracks | Transform to Rendered Audio takes no arguments and gets its options from a dialog. A `.song` edit cannot render audio. `live_bounce` is the nearest route. | so-1jo.4 |
| Pipeline XT hardware inserts | Pipeline Mono and Stereo are not in this install's plug-in list (edition). | so-d4c.9 |
| Arpeggiator, Chorder, Repeater (Note FX) | `addNoteFX` returns null and the Note FX menu lists only Input Filter. The bundle is installed, so an edition or licence gate looks likely. The Note FX tools refuse them by name with that reason, and work on any Note FX the install offers. | so-i6d |
| Video track | Professional only. This install has no Video commands, and `ActiveDocument/Video` is null. | so-ciz.6 |
| Scratch Pads | Professional only. The commands are absent at runtime. | so-ciz.5 |
| Project page (mastering, album sequencing, DDP) | Professional only. New Project, Make DDP Image and Switch To Project are absent. | so-tzz.2 |
| Show page (setlists, players) | Professional only. New Show, Setlist, Player and Switch To Show are absent. | so-tzz.3 |
| Import Song Data | Professional only. The command is absent. | so-ooa.2 |

The Professional-only items were never probed on a Professional install, so whether a script could reach them there is unknown.

### Parts of partly reachable features

| Item | Why | Bead |
|---|---|---|
| Building a Multi Instrument from separate instruments | Bridge: no call combines instruments. Edit task: the script kinds that do it inside Studio One (`AudioSynthEditFunctions` with Activate Output and MoveToCombinatorAction, and `SynthCombinatorGraphEditFunctions`) exist in `studioapp`, but `root.createFunctions()` returns null for both. `.song` edit: no saved song on the Mac holds a Multi Instrument, and an `.instrument` keeps the combined instruments in an `.fxpack` whose format is unknown. Loading a Multi Instrument preset works (`live_add_instrument_track` with `multi_instrument`). | so-9jm.1, so-9jm.3 |
| Melodyne pitch data (notes, pitches) | Scripts get no ARA host interface. The `.song` keeps it in Celemony's opaque binary `ARA/ModelData/aramodel.dat`. Applying and removing Melodyne do work. | so-qh6.8 |
| Strip Silence threshold and settings | The command takes no arguments. Its settings live in the Strip Silence panel, which scripts cannot reach, so it runs with the panel's last settings. | so-qh6.4 |
| Gain-envelope points on audio events | Points are added only through the editor model with a mouse event. No function or event member exposes them. Toggling, bypassing and resetting work. The `.song` format needs a saved sample song. | so-qh6.5 |
| Event FX parameters, and removing one Event FX | An event's FX chain sits under no mixer channel, so no script path reaches its plug-ins. There is no remove function either. Adding, rendering and restoring work, and a preset chosen at insert time is how to set it. | so-qh6.7 |
| Shuffle edit mode | Studio One 5.5 has no shuffle command or parameter. Ripple and No Overlap exist. | so-qh6.10 |
| Envelope points, live (create, read, move, thin) | `EnvelopeFunctions.createEvent` makes no point type. The editor's envelope calls need a mouse hit, and `track.envelopes` exposes only `isEmpty()`. Writing in Write mode (`live_write_automation`) remains, and existing points are read, moved, deleted and thinned in the `.song` (`song_envelopes`, `song_envelope_edit`, `live_edit_envelope`). | so-hhn.2, so-hhn.3 |
| Export Mixdown and Export Stems | Bridge: neither command declares arguments, so no numbers can stand in for the dialog. The dialog also asks for a folder and file name, which no number can give, and the last settings kept in `Studio One.settings` (`SongRenderer`, `StemRenderer`) only prefill it. Edit task: no function set (`createFunctions`) renders or exports. `SongRenderer` and `StemRenderer` are classes inside Studio One that scripts cannot create. `.song` edit: a song file cannot start a render. `live_bounce` writes per-track files, but they carry no master-bus processing. Event/Mixdown Selection might render a full mix without a dialog, but nobody has tried it: a dialog it opened would block the bridge until someone closed it at the Mac. | so-ooa.1, so-ooa.4 |
| Studio One's own MIDI file import and export | Import File and Export Selection open dialogs, and no Export MIDI File command exists. `live_import_midi` and `song_export_midi` convert MIDI files in Node and go through the note tools and the saved song instead (see [MIDI files](#midi-files)). | so-ooa.3 |
| Importing an audio file live | Import File opens a file dialog, and no script function takes a file. A `.song` edit plus reload is the route (`song_import_audio`, `live_import_audio`). | so-ooa.2 |
| Packed `.audioloop` loops and package-only sound-set loops | An `.audioloop` keeps its audio inside its own container, which would have to be unpacked to a WAV first. A sound-set loop with no file of its own has no path to give. WAV and AIFF loops import. | so-ooa.2 |
| Audio buffer size | It is stored only in `AudioEngine.settings`, which Studio One rewrites itself while running. There is no live object, so it is set only in Options. | so-ciz.7 |
| Changing the audio device live | There is no audio-device object for scripts, so the device can only be read from `AudioEngine.settings`. Editing that file with Studio One closed has not been verified. | so-d4c.10 |
| Changing the song's sample rate | The Song Setup dialog also converts the song's media. Editing the file would leave the media at the old rate, so `song_setup_edit` and `live_set_song_setup` refuse it. Everything else in Song Setup goes through them. | so-ciz.3 |
| Song Setup meta fields other than title, artist, artist page, genre, year and creator | No saved song here has album, composer, songwriter, arranger, copyright, description, keywords or comment filled in, so the attribute names they are saved under are unknown. They need a saved sample song. | so-ciz.3 |
| Control Link and MIDI learn, unattended | Assign Current Parameter binds the last control a person moved. The format of a mapping in `surfacemanager.xml` needs a saved sample song. | so-ciz.7 |
| New Song through Studio One | File/New Song takes no arguments and opens its dialog. `live_new_song` copies a template's zipped song and opens it instead. | so-ciz.2 |
| Switching between open songs | DocumentManager has no document list and no setter. `live_switch_song` reopens the song's path, which brings it forward. | so-ciz.2 |
| Live media pool, and Remove Unused Files | The live MediaPool object has no parameters. Remove Unused Files deletes files and may ask for confirmation, so it is not safe unattended. Clean-up goes through the saved pool. | so-ciz.4 |
| Pattern steps, length and variations, live | There are no pattern functions, and the Pattern commands work only while the editor has focus. Converting between part and pattern works. They go through `song_pattern_edit` plus `live_reload_song`. | so-97c.4 |
| Applying a pitch-name set to a track, live | `loadFromFile` fills only a detached list. Reading a track's names works (`live_pitch_names`). Writing them into the song does not work either: Studio One drops the list (so-97c.11). | so-97c.6 |
| Chord events, live | There is no live route. They go through `song_chord_edit` plus `live_reload_song`. Key and scale are reachable live. | so-97c.3 |
| Controller and pitch-bend events, live | No call creates controller events. They go through the part's `.musicx` file (see [Controllers and pitch bend](#controllers-and-pitch-bend)). | so-23qmu |
| Building a Multi Instrument, and storing an FX chain | The combinator function sets return null, and Store FX Chain opens a dialog. Listing and loading both work. | so-9jm.3 |
| Channel presets, live | Studio One's channel-preset commands open dialogs, and the Inserts folder's `insertDevicePreset` and `load` take arguments of unknown type, so they were not called. `live_channel_preset` goes through the song file and a reopen (see [Channel presets and the Fat Channel](#channel-presets-and-the-fat-channel)). The Fat Channel is reachable live through `live_fat_channel`. | so-d4c.8 |
| Sidechain source | Enabling a plug-in's sidechain works, but no script-visible port can be connected to it. The `.song` format needs a saved sample song. | so-d4c.3 |
| Cue mixes and the listen bus, live | No parameter or command enables a cue mix or sets a cue level. The `.song` slot format needs a saved sample song. | so-d4c.7 |
| A live send to an existing bus, without reopening | MixerEditFunctions has no addSend or send target, and the send slot has no destination parameter. `live_add_send` with `to` is the route: it saves, closes, edits and reopens the song, as `live_reload_song` with `sends` does. | so-1rqwl |
| Track timebase and play mode, live | Both can be read but not set: assigning `timeFormat` is ignored, and no set call exists. The `.song` route needs a saved sample song. Delay and layers work live. | so-1hh.1 |
| Creating an edit group | Group Selected Tracks opens a name dialog. Suspending works live. The `.song` format needs a saved sample song. | so-1jo.5 |
| Removing a Note FX, checked | No edit function removes one, and undo removes a fresh insert. `live_remove_note_fx` uses the slot's `Device/Remove` command, which removed an audio insert in the mixer survey (so-9jm.1), but it has not yet been run on a Note FX, and whether undo restores it is unknown. | so-i6d |

## Prior art

- [tiwadara/StudioOneMcp](https://github.com/tiwadara/StudioOneMcp) drives Studio One through MIDI, Mackie Control and UI automation. It is write-only.
- [Alari81/studio-control](https://github.com/Alari81/studio-control) proved the file-mailbox device pattern on Studio Pro 8. It uses a different, noncommercial license, and no code from it is included here.
- [halkawasemi/studio-one-file](https://github.com/halkawasemi/studio-one-file) reads and edits `.song` files directly. Parts of it are ported to JavaScript under its MIT license, copyright (c) 2026 halkawasemi, with the author's permission ([#5](https://github.com/NeanderthalMan/studio-one-mcp/issues/5)): the chord-track format and key and chord estimation (`src/chords.js`), the note format and editing rules (`src/notefile.js`), and the VST3 preset container and Toontrack state editing (`src/pluginstate.js`). No Python is bundled. `NOTICE` lists the ported files.
- [CSources/Studio-Pro-Scripting-API-Reference](https://github.com/CSources/Studio-Pro-Scripting-API-Reference) is a community reference for the scripting API.

Studio One is a trademark of PreSonus Audio Electronics / Fender. This project is not affiliated with either.

## License

MIT
