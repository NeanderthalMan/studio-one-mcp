// studio-one-mcp bridge core, shared by the device and component scripts.
//
// Studio One's script engine has no sockets, so the bridge talks to the outside
// world through a mailbox folder (path set in BridgeConfig.js at install time):
//
//   status.json    written by us: {protocol, session, startedAt, heartbeat, component}
//   request.json   written by the client (atomically): {id, op, args}
//   response.json  written by us: {id, session, ok, result | error, ms}
//   claim.json     written by us: {id, session} of the request being run
//
// Runs in the component script, the only one of the two with a Host object.
// Studio One 5 has no usable script timer, so the bridge is event-driven: after
// writing request.json the client sends a MIDI CC that the surface maps to the
// component's bridgeTick parameter, and each change calls tick().

const kProtocol = 1;
const kHeartbeatMs = 2000;

function newSession() {
    let s = "";
    for (let i = 0; i < 4; i++)
        s += ("00000000" + Math.floor(Math.random() * 4294967296).toString(16)).slice(-8);
    return s;
}

// JSON-safe view of anything, including host objects that JSON.stringify chokes on.
function describe(value, depth) {
    if (depth === undefined) depth = 2;
    if (value === null || value === undefined) return value === undefined ? "<undefined>" : null;
    const t = typeof value;
    if (t === "number" || t === "boolean" || t === "string") return value;
    if (t === "function") return "<function>";
    if (Array.isArray(value)) return depth <= 0 ? "<array " + value.length + ">" : value.slice(0, 200).map(v => describe(v, depth - 1));
    try {
        const json = JSON.stringify(value);
        if (json !== undefined && json !== "{}") return JSON.parse(json);
    } catch (_) {}
    if (depth <= 0) return "<object>";
    const out = {};
    let keys = [];
    try { keys = Object.getOwnPropertyNames(value); } catch (_) {}
    try { for (const k in value) if (keys.indexOf(k) < 0) keys.push(k); } catch (_) {}
    for (const k of keys.slice(0, 200)) {
        try { out[k] = describe(value[k], depth - 1); } catch (e) { out[k] = "<error " + e + ">"; }
    }
    if (!keys.length) { try { out["<string>"] = String(value); } catch (_) {} }
    return out;
}

class Mailbox {
    constructor(dirUrl) { this.dir = dirUrl.slice(-1) === "/" ? dirUrl : dirUrl + "/"; }
    url(name) { return Host.Url(this.dir + name); }
    read(name) {
        let f = null;
        try {
            if (!Host.IO.File(this.url(name)).exists()) return null;
            f = Host.IO.openTextFile(this.url(name), "utf-8");
            if (!f) return null;
            // The client always writes a single line of JSON.
            const text = f.readLine();
            return typeof text === "string" && text ? JSON.parse(text.replace(/^﻿/, "")) : null;
        } catch (_) {
            return null; // half-written or not JSON yet; try again next tick
        } finally { if (f) f.close(); }
    }
    write(name, value) {
        let f = null;
        try {
            f = Host.IO.createTextFile(this.url(name), "utf-8");
            if (!f) return false;
            f.writeString(JSON.stringify(value) + "\n");
            return true;
        } finally { if (f) f.close(); }
    }
}

class Bridge {
    constructor(config, component) {
        this.config = config;
        this.component = component;
        this.mailbox = new Mailbox(config.mailbox);
        this.session = newSession();
        this.startedAt = Date.now();
        this.lastId = null;
        this.lastBeat = 0;
        this.clocks = {};       // tick counts per clock source, for diagnostics
        this.clockErrors = {};
        this.beat(true);
    }

    close() {
        try { this.mailbox.write("status.json", { protocol: kProtocol, session: this.session, closed: true, heartbeat: Date.now() }); } catch (_) {}
    }

    beat(force) {
        const now = Date.now();
        if (!force && now - this.lastBeat < kHeartbeatMs) return;
        this.lastBeat = now;
        this.mailbox.write("status.json", {
            protocol: kProtocol, session: this.session, startedAt: this.startedAt, heartbeat: now,
            allowEval: !!this.config.allowEval, clocks: this.clocks, clockErrors: this.clockErrors,
        });
    }

    tick(source) {
        if (source) this.clocks[source] = (this.clocks[source] || 0) + 1;
        const now = Date.now();
        this.beat(false);
        const req = this.mailbox.read("request.json");
        if (!req || typeof req.id !== "string" || req.id === this.lastId) return;
        this.lastId = req.id;
        // Studio One can run more than one bridge on the same mailbox: the MCP
        // Bridge device added twice (on Windows a loopMIDI port shows up as a
        // WinMidi and an emulated DirectMusic port), each woken by the same
        // nudge. The first to see a request claims it before running it, so an
        // edit is applied once however many bridges there are.
        const claim = this.mailbox.read("claim.json");
        if (claim && claim.id === req.id && claim.session !== this.session) return;
        this.mailbox.write("claim.json", { id: req.id, session: this.session });
        let result;
        try {
            result = this.handle(req.op, req.args || {});
        } catch (e) {
            result = fail(e && e.message || e); // only reachable for plain-JS errors
        }
        const reply = isFail(result)
            ? { id: req.id, session: this.session, ok: false, error: result.bridgeError }
            : { id: req.id, session: this.session, ok: true, result: result };
        reply.ms = Date.now() - now;
        this.mailbox.write("response.json", reply);
    }

    // ---- operations -------------------------------------------------------------
    //
    // Nothing in the device scripts uses `throw`: failures are fail() values.
    // Studio One turns exceptions raised while it is calling into a script (and
    // any TypeError on a host object, caught or not) into a modal "Scripting
    // Error" dialog, and while one is open some edits (mute, solo) silently do
    // not apply. So also: check that a host member exists before calling it.

    handle(op, args) {
        switch (op) {
            case "ping": return { pong: true, session: this.session, time: Date.now(), build: this.config.build || null, features: ["closeSong", "instrumentParams", "noteFx", "channelSettings", "songKey", "timeEdit", "setSongKey"] };
            case "channels": return this.fromComponent(c => c.channels());
            case "setChannel": return this.fromComponent(c => c.setChannel(args));
            case "command": return this.command(args);
            case "closeSong": return this.closeSong(args);
            case "editorCommand": return this.editorCommand(args);
            case "listCommands": return this.listCommands(args);
            case "song": return this.song();
            case "tracks": return this.tracks(args);
            case "selectTrack": return this.selectTrack(args);
            case "notes": return this.notes(args);
            case "editNotes": return this.editNotes(args);
            case "songKey": return this.songKey();
            case "setSongKey": return this.setSongKey(args);
            case "trackTask": return this.trackTask(args);
            case "plugins": return this.plugins(args);
            case "addPlugin": return this.addPlugin(args);
            case "metronome": return this.metronome(args);
            case "transport": return this.transport(args);
            case "setTransport": return this.setTransport(args);
            case "markers": return this.markers();
            case "addMarker": return this.addMarker(args);
            case "deleteMarker": return this.deleteMarker(args);
            case "selectEvents": return this.selectEvents(args);
            case "setLoop": return this.setLoop(args);
            case "timeEdit": return this.timeEdit(args);
            case "takes": return this.takes(args);
            case "save": return this.run("File", args.newVersion ? "Save New Version" : "Save");
            case "undo": return this.repeat("Edit", "Undo", args.steps);
            case "redo": return this.repeat("Edit", "Redo", args.steps);
            case "trackState": return this.trackState(args);
            case "editEvents": return this.editEvents(args);
            case "addTrack": return this.addTrack(args);
            case "meters": return this.fromComponent(c => c.meters());
            case "inserts": return this.fromComponent(c => c.inserts(args));
            case "setInsertBypass": return this.fromComponent(c => c.setInsertBypass(args));
            case "sends": return this.fromComponent(c => c.sends(args));
            case "setSend": return this.fromComponent(c => c.setSend(args));
            case "setChannelLabel": return this.fromComponent(c => c.setChannelLabel(args));
            case "setChannelColor": return this.fromComponent(c => c.setChannelColor(args));
            case "setAutomation": return this.fromComponent(c => c.setAutomation(args));
            case "pluginParams": return this.fromComponent(c => c.pluginParams(args));
            case "setPluginParam": return this.fromComponent(c => c.setPluginParam(args));
            case "noteFx": return this.noteFx(args);
            case "noteFxParams": return this.noteFxParams(args);
            case "setNoteFxParam": return this.setNoteFxParam(args);
            case "setNoteFxBypass": return this.setNoteFxBypass(args);
            case "removeNoteFx": return this.removeNoteFx(args);
            case "channelInput": return this.channelInput(args);
            case "setChannelInput": return this.setChannelInput(args);
            case "sendSettings": return this.sendSettings(args);
            case "setSendSettings": return this.setSendSettings(args);
            case "trackInput": return this.trackInput(args);
            case "inputMeters": return this.inputMeters();
            case "trackDelay": return this.trackDelay(args);
            case "pitchNames": return this.pitchNames(args);
            case "instrumentParams": return this.fromComponent(c => c.instrumentParams(args));
            case "setInstrumentParam": return this.fromComponent(c => c.setInstrumentParam(args));
            case "eval": return this.evaluate(args);
            default: return fail("unknown op: " + op);
        }
    }

    // Component methods report failure as { error } (see BridgeComponent.js).
    fromComponent(fn) {
        if (!this.component) return fail("mixer not available (no control-surface component)");
        const r = fn(this.component);
        if (r && !Array.isArray(r) && typeof r.error === "string") return fail(r.error);
        return r;
    }

    // An edit command sent to the song's arrangement editor itself. Edit/Copy and
    // Edit/Paste through Host.GUI.Commands go to whichever view has the keyboard
    // focus: after a song was reopened, Paste "ran" and pasted nothing (5.5.2).
    // The editor object takes them whatever is focused.
    editorCommand(args) {
        if (!args.category || !args.name) return fail("category and name are required");
        const ed = docObject("Editor");
        if (!ed || !has(ed, "interpretCommand", "function")) return this.command(args);
        return { executed: !!ed.interpretCommand(String(args.category), String(args.name)), via: "editor" };
    }

    // checkOnly asks whether the command is currently enabled without running it
    // (the same query Studio One makes to grey out menu items).
    //
    // A command that closes the song (File/Close, Revert, Quit) is deferred:
    // run inside this call it tears down the script context we are running in,
    // and Studio One 5.5.2 crashed (EXC_BAD_ACCESS in jsengine) on File/Close
    // right after a save (mp-4st). deferCommand queues it for the host to run
    // once this call has returned, the way Studio One's own ATOM script does.
    command(args) {
        if (!args.category || !args.name) return fail("category and name are required");
        const cmds = Host.GUI.Commands;
        if (!cmds.findCommand(String(args.category), String(args.name)))
            return fail("unknown command: " + args.category + "/" + args.name + " (see listCommands)");
        if (args.checkOnly) return { enabled: !!cmds.interpretCommand(args.category, args.name, true) };
        if (args.defer || closesSong(args.category, args.name)) {
            if (!has(cmds, "deferCommand", "function"))
                return fail(args.category + "/" + args.name + " cannot be run safely from a script here (no deferCommand); do it in Studio One");
            if (!cmds.interpretCommand(args.category, args.name, true)) return { executed: false, deferred: true };
            const queued = args.args
                ? cmds.deferCommand(args.category, args.name, false, Host.Attributes(args.args))
                : cmds.deferCommand(args.category, args.name);
            return { executed: !!queued, deferred: true };
        }
        const ok = args.args
            ? cmds.interpretCommand(args.category, args.name, false, Host.Attributes(args.args))
            : cmds.interpretCommand(args.category, args.name);
        return { executed: !!ok };
    }

    // Close the active song after this call returns (see command()). The client
    // tells it has closed from status.json, which onExit marks closed.
    closeSong(args) {
        const r = this.command({ category: "File", name: "Close", defer: true });
        if (isFail(r)) return r;
        if (!r.executed) return fail("File/Close is not available right now (a dialog may be open)");
        return r;
    }

    listCommands(args) {
        const it = Host.GUI.Commands.newCommandIterator();
        const out = [];
        const filter = args.filter ? String(args.filter).toLowerCase() : null;
        while (it && !it.done()) {
            const c = it.next();
            if (!c) break;
            const entry = { category: String(c.category), name: String(c.name) };
            if (filter && (entry.category + " " + entry.name).toLowerCase().indexOf(filter) < 0) continue;
            if (args.withState) entry.enabled = !!Host.GUI.Commands.interpretCommand(entry.category, entry.name, true);
            out.push(entry);
        }
        return out;
    }

    // ---- song, tracks, transport (document object model) ----------------------

    transportPanel() {
        const tp = docObject("Environment/TransportPanel");
        return tp && has(tp, "findParameter", "function") ? tp : null;
    }

    transportState() {
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        const param = n => tp.findParameter(n) || null;
        const val = n => { const p = param(n); return p ? p.value : null; };
        const time = n => { const p = param(n); return p ? { seconds: p.value, display: String(p.string) } : null; };
        return {
            playing: !!val("start"), recording: !!val("record"), loop: !!val("loop"),
            precount: !!val("precount"), preroll: !!val("preroll"),
            tempo: val("tempo"),
            position: time("primaryTime"),
            timeFormat: param("primaryTimeFormat") ? String(param("primaryTimeFormat").string) : null,
            loopRange: { start: time("loopStart"), end: time("loopEnd") },
            // Auto Punch records between the loop locators. "punchIn" is punch-in;
            // "punch" is on whenever any autopunch is (5.5.2), so punch-out alone
            // cannot be told apart once punch-in is on.
            autopunch: param("punchIn") ? { punchIn: !!val("punchIn"), any: !!val("punch") } : null,
        };
    }

    // Track edits through the "MCP Track Edit" task (device/EditTasks): routing,
    // folders, event names. Request in track-edit-request.json, result in
    // track-edit-result.json; the task needs no selection.
    trackTask(args) {
        if (!Array.isArray(args.ops) || !args.ops.length) return fail("ops: one or more track edit operations");
        if (!Host.GUI.Commands.findCommand("Track", "MCP Track Edit")) return fail("the MCP Track Edit task is not installed: reinstall the device, then restart Studio One");
        const id = newSession();
        this.mailbox.write("track-edit-result.json", { id: null });
        this.mailbox.write("track-edit-request.json", { id: id, ops: args.ops });
        const r = this.run("Track", "MCP Track Edit");
        if (isFail(r)) return r;
        const res = this.mailbox.read("track-edit-result.json");
        if (!res || res.id !== id) return fail("the track edit task did not report back");
        if (res.error) return fail(res.error);
        return { results: res.results };
    }

    song() {
        const transport = this.transportState();
        if (isFail(transport)) return transport;
        const dm = appObject("DocumentManager");
        const doc = dm && has(dm, "activeDocument", "object") ? dm.activeDocument : null;
        const list = trackList();
        const path = doc && has(doc, "path", "object") && has(doc.path, "url", "string") ? doc.path.url : null;
        return {
            title: doc ? String(doc.title) : null,
            fileUrl: path,
            transport: transport,
            trackCount: list ? uniqueTracks(list).length : null,
            selectedTracks: list ? selectedTracks(list).map(t => String(t.name)) : [],
        };
    }

    tracks(args) {
        const list = trackList();
        if (!list) return fail("no song open");
        const withEvents = args.events !== false;
        const maxEvents = args.maxEvents === undefined ? 50 : args.maxEvents;
        const filter = args.name ? String(args.name).toLowerCase() : null;
        const selected = selectedTracks(list);
        const out = [];
        let slots = null; // the instrument rack, read once and only if an instrument track is listed
        for (const t of uniqueTracks(list)) {
            const name = String(t.name);
            if (filter && name.toLowerCase().indexOf(filter) < 0) continue;
            const entry = {
                index: has(t, "trackIndex", "number") ? t.trackIndex : out.length,
                name: name,
                mediaType: has(t, "mediaType", "string") ? t.mediaType : null,
                color: has(t, "color", "number") ? "#" + ("000000" + (t.color & 0xffffff).toString(16)).slice(-6) : null,
                channel: t.channel && has(t.channel, "label", "string") ? t.channel.label : null,
                takes: t.layers && has(t.layers, "count", "number") ? t.layers.count : null,
                delay: has(t, "delay", "number") ? t.delay : null, // ms, the inspector's Delay
                selected: selected.indexOf(t) >= 0,
            };
            if (entry.mediaType === "Music") {
                if (!slots) slots = synthSlots();
                entry.instrument = trackInstrument(t, slots);
            }
            if (withEvents) {
                const events = trackEvents(t);
                entry.eventCount = events.length;
                entry.events = events.slice(0, maxEvents);
            }
            out.push(entry);
        }
        // Several tracks playing one instrument instance all sound through its channel.
        for (const e of out) {
            if (!e.instrument || e.instrument.number === null) continue;
            const others = out.filter(o => o !== e && o.instrument && o.instrument.number === e.instrument.number).map(o => o.name);
            if (others.length) e.instrument.sharedWith = others;
        }
        return out;
    }

    // Metronome settings: the document's Environment/Metronome parameters
    // (clickOn, precount, preroll, bars = precount length 1..16), read and set.
    metronome(args) {
        const m = docObject("Environment/Metronome");
        if (!m || !has(m, "findParameter", "function")) return fail("metronome not available (no song open?)");
        const fields = { click: "clickOn", precount: "precount", preroll: "preroll", precountBars: "bars" };
        for (const key in fields) {
            if (args[key] === undefined) continue;
            const p = m.findParameter(fields[key]);
            if (!p || !has(p, "setValue", "function")) return fail(key + " not available");
            const v = typeof args[key] === "boolean" ? (args[key] ? 1 : 0) : args[key];
            if (typeof v !== "number" || v < p.min || v > p.max) return fail(key + " must be from " + p.min + " to " + p.max);
            p.setValue(v, true);
        }
        const out = {};
        for (const key in fields) {
            const p = m.findParameter(fields[key]);
            out[key] = p ? (key === "precountBars" ? p.value : !!p.value) : null;
        }
        return out;
    }

    // Notes of an instrument track's parts. A part's createSequenceIterator()
    // walks its notes with done()/next() (its createIterator() gives nothing):
    // pitch, velocity 0..1, startTime/endTime in song seconds, startTime.musical
    // in quarter-note beats. Read-only: editing notes needs an edit task.
    notes(args) {
        const list = trackList();
        if (!list) return fail("no song open");
        const matches = uniqueTracks(list).filter(t => String(t.name) === String(args.track));
        if (matches.length !== 1) return fail(matches.length ? "track name is ambiguous: " + args.track : "no track named " + args.track);
        const t = matches[0];
        const max = args.maxNotes === undefined ? 500 : args.maxNotes;
        const parts = [];
        let total = 0;
        let skipped = 0;
        const it = has(t, "createIterator", "function") ? t.createIterator() : null;
        let ev;
        while (it && (ev = it.next())) {
            if (!has(ev, "createSequenceIterator", "function")) continue;
            const part = { name: has(ev, "name", "string") ? ev.name : "", start: seconds(ev.startTime), end: seconds(ev.endTime), muted: !!ev.isMuted, notes: [], noteCount: 0 };
            const ni = ev.createSequenceIterator();
            while (ni && has(ni, "done", "function") && !ni.done()) {
                const n = ni.next();
                if (!n) break;
                part.noteCount++;
                if (total >= max) { skipped++; continue; }
                total++;
                const start = seconds(n.startTime), end = seconds(n.endTime);
                part.notes.push({
                    pitch: has(n, "pitch", "number") ? n.pitch : null,
                    velocity: has(n, "velocity", "number") ? Math.round(n.velocity * 127) : null,
                    start: start, end: end,
                    length: start !== null && end !== null ? Math.round((end - start) * 1000) / 1000 : null,
                    beat: n.startTime && has(n.startTime, "musical", "number") ? Math.round(n.startTime.musical * 1000) / 1000 : null,
                    muted: !!n.isMuted,
                });
            }
            parts.push(part);
        }
        const mediaType = has(t, "mediaType", "string") ? t.mediaType : null;
        return { track: String(t.name), mediaType: mediaType, parts: parts, truncated: skipped > 0 };
    }

    // ---- plug-ins by name ------------------------------------------------------
    //
    // Studio One's plug-in picker (Host:PlugInMenuParam, as its Add Tracks script
    // uses) lists installed effects: set a category, step through the values, read
    // each name from .string, and getSelectedClass() gives the class id. A channel's
    // Inserts folder takes that id in insertDeviceClass (checked on 5.5.2: it adds
    // the plug-in). Added this way it is not on the undo stack, and scripts have no
    // way to remove a plug-in, so removing one is by hand.

    // category: "AudioEffect" (default), "AudioSynth" (instruments) or
    // "MusicEffect" (Note FX: the category Studio One's own Insert Note FX task uses).
    pluginMenu(category) {
        if (!Host.Classes || !has(Host.Classes, "createInstance", "function")) return null;
        const menu = Host.Classes.createInstance("Host:PlugInMenuParam");
        if (!menu || !has(menu, "setCategory", "function") || !has(menu, "setValue", "function") || !has(menu, "getSelectedClass", "function")) return null;
        menu.setCategory(category || "AudioEffect");
        return menu;
    }

    plugins(args) {
        const menu = this.pluginMenu(PLUGIN_CATEGORIES[args.kind] || "AudioEffect");
        if (!menu) return fail("the plug-in list is not available");
        const names = [];
        for (let i = menu.min; i <= menu.max; i++) {
            menu.setValue(i, true);
            const n = String(menu.string);
            if (names.indexOf(n) < 0) names.push(n);
        }
        const f = args.filter ? String(args.filter).toLowerCase() : null;
        return { plugins: f ? names.filter(n => n.toLowerCase().indexOf(f) >= 0) : names };
    }

    // kind: 1 (default) the song's channels (tracks, buses, FX), 0 the hardware
    // input channels of Song Setup ("Channel 1".., "Main L/R"), as 5.5.2 lists them.
    mixerChannel(label, kind) {
        const list = consoleChannels(kind === undefined ? 1 : kind);
        if (!list) return fail("the mixer console is not available");
        const hits = list.filter(c => c.label === label);
        if (hits.length !== 1) return fail(hits.length ? "channel name is ambiguous: " + label : "no " + (kind === 0 ? "input channel" : "channel") + " named " + label);
        return hits[0];
    }

    // ---- channel input controls, send settings, track input, track delay ------
    //
    // Seen on 5.5.2 (so-d4c.1, so-1jo.1 surveys, 2026-12-14), all through the
    // mixer console's channel objects rather than the surface bank:
    //  - channel.find("InputFX"): "gain" (-24..+24 dB), "invertPhaseL/R" (0/1),
    //    on track channels and hardware input channels alike;
    //  - channel.find("Sends").find("Send01"), Send02…: "prefader" (0/1), "pan"
    //    (0..1, "<C>" at the centre), "level", "bypass";
    //  - channel.recordUnit.selectPort(port), port from
    //    Environment.getPortList("Audio", 1): the track's audio input;
    //  - hardware input channels' "level1"/"level2" meters (display "-60.00" at silence);
    //  - track.delay (ms) and setTrackDelay(track, ms) on the track root's
    //    AudioFunctions, one undo step.

    // { channel?, hardware? }: input gain and polarity of one channel or of all.
    channelInput(args) {
        const kind = args.hardware ? 0 : 1;
        let list;
        if (args.channel !== undefined) {
            const ch = this.mixerChannel(String(args.channel), kind);
            if (isFail(ch)) return ch;
            list = [ch];
        } else {
            list = consoleChannels(kind);
            if (!list) return fail("the mixer console is not available");
        }
        const out = [];
        for (const ch of list) {
            const v = inputView(ch);
            if (v) out.push(v);
            else if (args.channel !== undefined) return fail(args.channel + " has no input controls");
        }
        return out;
    }

    // { channel, hardware?, gain? (dB), invertL?, invertR? }
    setChannelInput(args) {
        const ch = this.mixerChannel(String(args.channel), args.hardware ? 0 : 1);
        if (isFail(ch)) return ch;
        const ifx = has(ch, "find", "function") ? ch.find("InputFX") : null;
        if (!ifx || !has(ifx, "findParameter", "function")) return fail(args.channel + " has no input controls");
        const before = inputView(ch);
        const set = { gain: args.gain, invertPhaseL: args.invertL, invertPhaseR: args.invertR };
        for (const name in set) {
            if (set[name] === undefined) continue;
            const p = ifx.findParameter(name);
            if (!p || !has(p, "setValue", "function")) return fail(args.channel + " has no " + name + " control");
            const v = typeof set[name] === "boolean" ? (set[name] ? 1 : 0) : set[name];
            if (typeof v !== "number" || v < p.min || v > p.max) return fail(name + " must be from " + p.min + " to " + p.max);
            p.setValue(v, true);
        }
        return { channel: String(args.channel), before: before, after: inputView(ch) };
    }

    // { channel? }: [{ channel, sends: [{ position, key, prefader, pan, panText, level, bypassed }] }]
    sendSettings(args) {
        let list;
        if (args.channel !== undefined) {
            const ch = this.mixerChannel(String(args.channel));
            if (isFail(ch)) return ch;
            list = [ch];
        } else {
            list = consoleChannels(1);
            if (!list) return fail("the mixer console is not available");
        }
        const out = [];
        for (const ch of list) {
            const slots = sendSlots(ch);
            if (args.channel !== undefined || slots.length) out.push({ channel: String(ch.label), sends: slots.map(sendView) });
        }
        return out;
    }

    // { channel, position (0-based, in Send01.. order), prefader?, pan? }
    // pan: { side: "L"|"R"|"C", amount: 0..100 } as Studio One displays a send's pan.
    // The send pan's display was seen mirrored against a channel pan (0.25 read
    // "R50"), so the side is checked against the display after setting and the
    // value mirrored if it came out on the other side.
    setSendSettings(args) {
        const ch = this.mixerChannel(String(args.channel));
        if (isFail(ch)) return ch;
        const slots = sendSlots(ch);
        const s = slots[args.position];
        if (!s) return fail("no send " + args.position + " on " + args.channel + (slots.length ? " (0.." + (slots.length - 1) + ")" : " (it has no sends)"));
        const before = sendView(s);
        if (args.prefader !== undefined) {
            const p = s.node.findParameter("prefader");
            if (!p || !has(p, "setValue", "function")) return fail("this send has no pre/post fader switch");
            p.setValue(args.prefader ? 1 : 0, true);
        }
        if (args.pan !== undefined) {
            const p = s.node.findParameter("pan");
            if (!p || !has(p, "setValue", "function")) return fail("this send has no pan");
            const side = args.pan && args.pan.side;
            const amount = args.pan && args.pan.amount;
            if (["L", "R", "C"].indexOf(side) < 0 || typeof amount !== "number" || amount < 0 || amount > 100) return fail("pan: side L, R or C and amount 0..100");
            const off = side === "C" ? 0 : amount / 200;
            let v = side === "L" ? 0.5 - off : 0.5 + off;
            p.setValue(v, true);
            const shown = panSide(p.string);
            if (off > 0 && shown && shown !== side) p.setValue(1 - v, true);
        }
        return { channel: String(args.channel), position: args.position, before: before, after: sendView(sendSlots(ch)[args.position]) };
    }

    // { track, input? }: a track's audio input; with input (a port label from
    // the list), sets it. Returns before/after and the inputs to choose from.
    trackInput(args) {
        const t = this.oneTrack(args.track);
        if (isFail(t)) return t;
        if (!has(t, "mediaType", "string") || t.mediaType !== "Audio") return fail(args.track + " is not an audio track (only audio tracks have an audio input)");
        const label = t.channel && has(t.channel, "label", "string") ? t.channel.label : null;
        const ch = label ? this.mixerChannel(label) : fail(args.track + " has no mixer channel");
        if (isFail(ch)) return ch;
        const unit = has(ch, "recordUnit", "object") ? ch.recordUnit : null;
        const ports = audioInputPorts();
        if (!ports) return fail("the song's audio inputs are not available");
        const before = paramString(ch, "recordPort");
        const out = { track: String(args.track), channel: label, before: before, inputs: ports.map(p => p.label) };
        if (args.input === undefined) return out;
        const want = String(args.input);
        const port = ports.filter(p => p.label === want)[0] || ports.filter(p => p.label.toLowerCase() === want.toLowerCase())[0];
        if (!port) return fail("no input named " + want + " (inputs: " + out.inputs.join(", ") + ")");
        if (!unit || !has(unit, "selectPort", "function")) return fail("this Studio One cannot set a track's input from a script");
        unit.selectPort(port.port);
        out.after = paramString(ch, "recordPort");
        return out;
    }

    // Peak of each hardware input channel, in dB as displayed (-60 is the floor).
    inputMeters() {
        const list = consoleChannels(0);
        if (!list) return fail("the mixer console is not available");
        return list.map(c => ({ label: String(c.label), left: meterDb(c, "level1"), right: meterDb(c, "level2") }));
    }

    // { track, ms? }: the track's delay in ms; with ms, sets it (one undo step).
    trackDelay(args) {
        const t = this.oneTrack(args.track);
        if (isFail(t)) return t;
        if (!has(t, "delay", "number")) return fail(args.track + " has no track delay");
        const before = t.delay;
        if (args.ms === undefined) return { track: String(args.track), delay: before };
        if (typeof args.ms !== "number" || !isFinite(args.ms)) return fail("ms must be a number");
        const root = has(t, "getRoot", "function") ? t.getRoot() : null;
        if (!root || !has(root, "createFunctions", "function")) return fail("this Studio One cannot set a track's delay from a script");
        let fns = null;
        for (const name of ["AudioFunctions", "AutomationFunctions", "MusicPartFunctions"]) {
            const f = root.createFunctions(name);
            if (f && has(f, "setTrackDelay", "function")) { fns = f; break; }
        }
        if (!fns) return fail("this Studio One cannot set a track's delay from a script");
        fns.setTrackDelay(t, args.ms);
        return { track: String(args.track), before: before, after: t.delay };
    }

    // { track }: the pitch names the track shows (its drum map), [{ pitch, name }]
    // for each named pitch. MusicPartFunctions.createPitchNameList(track) is what
    // Studio One's own ExplodePitches.js reads; "" means the pitch has no name
    // (so-97c.1). Read-only: nothing a script can call puts names on a track.
    pitchNames(args) {
        const t = this.oneTrack(args.track);
        if (isFail(t)) return t;
        const root = has(t, "getRoot", "function") ? t.getRoot() : null;
        const fns = root && has(root, "createFunctions", "function") ? root.createFunctions("MusicPartFunctions") : null;
        if (!fns || !has(fns, "createPitchNameList", "function")) return fail("this Studio One cannot read pitch names from a script");
        const list = fns.createPitchNameList(t);
        if (!list || !has(list, "getPitchName", "function")) return fail(args.track + " has no pitch names (not an instrument track?)");
        const names = [];
        for (let p = 0; p < 128; p++) {
            const n = list.getPitchName(p);
            if (n !== undefined && n !== null && String(n) !== "") names.push({ pitch: p, name: String(n) });
        }
        return { track: String(args.track), names: names };
    }

    oneTrack(name) {
        const list = trackList();
        if (!list) return fail("no song open");
        const hits = uniqueTracks(list).filter(t => String(t.name) === String(name));
        if (hits.length !== 1) return fail(hits.length ? "track name is ambiguous: " + name : "no track named " + name);
        return hits[0];
    }

    addPlugin(args) {
        const menu = this.pluginMenu();
        if (!menu) return fail("the plug-in list is not available");
        const want = String(args.plugin || "");
        let exact = -1, loose = -1;
        for (let i = menu.min; i <= menu.max; i++) {
            menu.setValue(i, true);
            const n = String(menu.string);
            if (n === want && exact < 0) exact = i;
            if (n.toLowerCase() === want.toLowerCase() && loose < 0) loose = i;
        }
        const at = exact >= 0 ? exact : loose;
        if (at < 0) return fail("no plug-in named " + want + " (live_plugins lists them)");
        menu.setValue(at, true);
        const name = String(menu.string);
        const cls = menu.getSelectedClass();
        const ch = this.mixerChannel(args.channel);
        if (isFail(ch)) return ch;
        const ins = has(ch, "find", "function") ? ch.find("Inserts") : null;
        if (!ins || !has(ins, "insertDeviceClass", "function")) return fail(args.channel + " has no insert rack to add to");
        if (!ins.insertDeviceClass(cls)) return fail("Studio One did not add " + name);
        const rack = this.fromComponent(c => c.inserts({ channel: args.channel }));
        return { channel: args.channel, added: name, inserts: isFail(rack) || !rack.length ? null : rack[0].inserts };
    }

    // ---- Note FX on instrument tracks -------------------------------------------
    //
    // Seen on 5.5.2 (so-97c.1, 2026-12-14): an instrument track's channel has an
    // Inserts folder titled "Note FX" (channel.find("Inserts"), also
    // channel.Inserts): the track's Note FX rack. Its slots are found by name,
    // Slot01, Slot02…, each with "deviceName" and "bypass" parameters and a
    // "Device" child that holds the plug-in's parameters, as an audio insert's
    // does. Adding one goes through the MCP Track Edit task (addNoteFx), which
    // puts it on the undo stack. Slots are numbered from 0 in rack order, like
    // live_inserts numbers an audio channel's.

    // { track, rack, slots } for the instrument track `name`, or a failure.
    noteFxRack(name) {
        const list = trackList();
        if (!list) return fail("no song open");
        const hits = uniqueTracks(list).filter(t => String(t.name) === String(name));
        if (hits.length !== 1) return fail(hits.length ? "track name is ambiguous: " + name : "no track named " + name);
        const t = hits[0];
        if (!has(t, "mediaType", "string") || t.mediaType !== "Music") return fail(name + " is not an instrument track (only instrument tracks have Note FX)");
        const rack = noteFxFolder(t);
        if (!rack) return fail(name + " has no Note FX rack");
        return { track: t, rack: rack, slots: noteFxSlots(rack) };
    }

    // { track, slot } -> the rack plus that slot, or a failure.
    noteFxSlot(args) {
        const r = this.noteFxRack(args.track);
        if (isFail(r)) return r;
        const s = r.slots.filter(x => x.slot === args.slot)[0];
        if (!s) return fail("no Note FX in slot " + args.slot + " on " + args.track + (r.slots.length ? " (slots 0.." + (r.slots.length - 1) + ")" : " (its Note FX rack is empty)"));
        return { rack: r.rack, slots: r.slots, slot: s };
    }

    // { track? }: one instrument track's Note FX, or every instrument track's.
    noteFx(args) {
        if (args.track !== undefined) {
            const r = this.noteFxRack(args.track);
            if (isFail(r)) return r;
            return [{ track: String(args.track), inserts: r.slots.map(slotView) }];
        }
        const list = trackList();
        if (!list) return fail("no song open");
        const out = [];
        for (const t of uniqueTracks(list)) {
            if (!has(t, "mediaType", "string") || t.mediaType !== "Music") continue;
            const rack = noteFxFolder(t);
            if (rack) out.push({ track: String(t.name), inserts: noteFxSlots(rack).map(slotView) });
        }
        return out;
    }

    noteFxDevice(args) {
        const r = this.noteFxSlot(args);
        if (isFail(r)) return r;
        const dev = has(r.slot.node, "find", "function") ? r.slot.node.find("Device") : null;
        if (!dev || !has(dev, "findParameter", "function")) return fail("cannot reach the Note FX in slot " + args.slot + " on " + args.track);
        return { name: r.slot.name, device: dev };
    }

    // { track, slot, names }: as pluginParams, for a Note FX.
    noteFxParams(args) {
        const plug = this.noteFxDevice(args);
        if (isFail(plug)) return plug;
        const names = Array.isArray(args.names) ? args.names : [];
        const params = [];
        const missing = [];
        for (const n of names) {
            const p = plug.device.findParameter(String(n));
            if (p) params.push(paramView(p));
            else missing.push(String(n));
        }
        return { track: args.track, slot: args.slot, plugin: plug.name, params: params, missing: missing };
    }

    // { track, slot, param, and one of text | normalized | value }.
    setNoteFxParam(args) {
        const plug = this.noteFxDevice(args);
        if (isFail(plug)) return plug;
        const p = plug.device.findParameter(String(args.param));
        if (!p) return fail("no parameter " + args.param + " on " + plug.name + " (live_plugin_params lists them)");
        const before = paramView(p);
        const err = applyParam(p, args, String(args.param));
        if (err) return fail(err);
        return { track: args.track, slot: args.slot, plugin: plug.name, param: String(args.param), before: before, after: paramView(p) };
    }

    // { track, slot, bypassed }: the slot's own "bypass" parameter.
    setNoteFxBypass(args) {
        const r = this.noteFxSlot(args);
        if (isFail(r)) return r;
        const p = has(r.slot.node, "findParameter", "function") ? r.slot.node.findParameter("bypass") : null;
        if (!p || !has(p, "setValue", "function")) return fail("the Note FX in slot " + args.slot + " on " + args.track + " has no bypass switch");
        const before = !!p.value;
        p.setValue(args.bypassed ? 1 : 0, true);
        return { track: args.track, slot: args.slot, plugin: r.slot.name, before: before, after: !!p.value };
    }

    // { track, slot }: the slot's Device/Remove command, which removed an audio
    // insert in the mixer survey (so-9jm.1). Nothing else is run around it: a
    // check-only sweep of many commands just before it was followed by a modal
    // dialog there. The server lists the rack again to see whether it went.
    removeNoteFx(args) {
        const r = this.noteFxSlot(args);
        if (isFail(r)) return r;
        if (!has(r.slot.node, "interpretCommand", "function")) return fail("this Studio One has no way to remove a Note FX from a script; live_undo right after adding one removes it");
        const done = r.slot.node.interpretCommand("Device", "Remove");
        return { track: args.track, slot: args.slot, plugin: r.slot.name, executed: !!done };
    }

    // Note edits through the "MCP Edit" task (device/EditTasks): the request goes
    // to edit-request.json, the track's parts are selected, the task's command
    // runs and writes edit-result.json. The selection is restored.
    editNotes(args) {
        if (!Array.isArray(args.ops) || !args.ops.length) return fail("ops: one or more edit operations");
        if (!Host.GUI.Commands.findCommand("Musical Functions", "MCP Edit")) return fail("the MCP Edit task is not installed: reinstall the device, then restart Studio One");
        const id = newSession();
        this.mailbox.write("edit-result.json", { id: null });
        this.mailbox.write("edit-request.json", { id: id, ops: args.ops });
        const r = this.withTrack(args.track, () => {
            const sel = this.command({ category: "Edit", name: "Select All on Tracks" });
            if (isFail(sel)) return sel;
            const done = this.run("Musical Functions", "MCP Edit");
            this.command({ category: "Edit", name: "Deselect All" });
            return done;
        });
        if (isFail(r)) return r;
        const res = this.mailbox.read("edit-result.json");
        if (!res || res.id !== id) return fail("the edit task did not report back (is the track's part empty of notes and not selectable?)");
        if (res.error) return fail(res.error);
        const after = this.notes({ track: args.track });
        return { track: args.track, applied: res.applied, errors: res.errors, notesBefore: res.notesBefore, parts: isFail(after) ? null : after.parts };
    }

    // The song key: the transport's KeySignature display (so-97c.3). Its
    // parameters on 5.5.2: root, scale (0 none, 1 Major, 2 Minor), list (0..26,
    // 26 = "-", no key) and name (the key as text, A-flat with a flat sign).
    // live_key and live_edit_notes' scale op use it.
    keySignature() {
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        const ks = has(tp, "find", "function") ? tp.find("KeySignature") : null;
        if (!ks || !has(ks, "findParameter", "function")) return fail("no key signature in this Studio One's transport");
        return ks;
    }

    songKey() {
        const ks = this.keySignature();
        if (isFail(ks)) return ks;
        const view = n => { const p = ks.findParameter(n); return p ? { value: p.value, text: String(p.string) } : null; };
        return { root: view("root"), scale: view("scale"), list: view("list"), name: view("name") };
    }

    // { list }: choose that entry of the key list (setValue(2, true) set A-flat
    // major on 5.5.2, one undo step). Which entry is which key is the MCP
    // server's business (src/key.js); this only sets it and reads it back.
    setSongKey(args) {
        const ks = this.keySignature();
        if (isFail(ks)) return ks;
        const p = ks.findParameter("list");
        if (!p || !has(p, "setValue", "function")) return fail("the key list cannot be set from a script");
        const min = typeof p.min === "number" ? p.min : 0;
        const max = typeof p.max === "number" ? p.max : 26;
        if (typeof args.list !== "number" || Math.floor(args.list) !== args.list || args.list < min || args.list > max) return fail("list must be a whole number from " + min + " to " + max);
        const before = this.songKey();
        p.setValue(args.list, true);
        return { before: before, after: this.songKey() };
    }

    selectTrack(args) {
        const list = trackList();
        if (!list) return fail("no song open");
        if (!has(list, "selectTrack", "function")) return fail("track selection not available");
        const matches = uniqueTracks(list).filter(t => String(t.name) === String(args.name));
        if (matches.length !== 1) return fail(matches.length ? "track name is ambiguous: " + args.name : "no track named " + args.name);
        if (args.exclusive !== false && has(list, "unselectAll", "function")) list.unselectAll();
        list.selectTrack(matches[0], true, false);
        return { selected: selectedTracks(list).map(t => String(t.name)) };
    }

    // Transport buttons map onto Studio One commands (see listCommands "Transport").
    transport(args) {
        const actions = {
            play: "Start", stop: "Stop", record: "Record", togglePlay: "Toggle Start",
            returnToZero: "Return to Zero", rewind: "Rewind Bar", forward: "Forward Bar",
            loopStart: "Goto Loop Start", loopEnd: "Goto Loop End", toggleLoop: "Toggle Loop",
            toggleClick: "Click", togglePrecount: "Precount", togglePreroll: "Preroll",
            locateSelection: "Locate Selection",
        };
        const name = actions[args.action];
        if (!name) return fail("action must be one of " + Object.keys(actions).join(", "));
        const r = this.command({ category: "Transport", name: name });
        if (isFail(r)) return r;
        const state = this.transportState();
        return { action: args.action, executed: r.executed, transport: isFail(state) ? null : state };
    }

    // Tempo (bpm) and position (seconds) are transport-panel parameters; loop,
    // precount and preroll are toggled through their commands when they differ.
    setTransport(args) {
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        if (args.tempo !== undefined) {
            const p = tp.findParameter("tempo");
            if (!p || !has(p, "setValue", "function")) return fail("tempo parameter not available");
            if (typeof args.tempo !== "number" || args.tempo < p.min || args.tempo > p.max) return fail("tempo must be a number from " + p.min + " to " + p.max);
            p.setValue(args.tempo, true);
        }
        if (args.positionSeconds !== undefined) {
            const p = tp.findParameter("primaryTime");
            if (!p || !has(p, "setValue", "function")) return fail("position parameter not available");
            if (typeof args.positionSeconds !== "number" || args.positionSeconds < 0) return fail("positionSeconds must be a number >= 0");
            p.setValue(args.positionSeconds, true);
        }
        if (args.positionBars !== undefined) {
            const r = setTime(tp.findParameter("primaryTime"), args.positionBars);
            if (isFail(r)) return r;
        }
        const toggles = { loop: "Toggle Loop", precount: "Precount", preroll: "Preroll" };
        for (const key in toggles) {
            if (args[key] === undefined) continue;
            const state = this.transportState();
            if (isFail(state)) return state;
            if (!!args[key] !== state[key]) {
                const r = this.command({ category: "Transport", name: toggles[key] });
                if (isFail(r)) return r;
            }
        }
        return this.transportState();
    }

    // ---- markers --------------------------------------------------------------
    //
    // The marker track is not reachable from scripts, but its commands are:
    // "Recall Marker N" is enabled for each existing marker and moves the playhead
    // there. So positions are read by recalling each marker in turn and putting
    // the playhead back. Names are not exposed (the MCP server adds them from the
    // saved .song). Only markers 1-20 have recall commands.

    markerPositions() {
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        const pt = tp.findParameter("primaryTime");
        if (!pt || !has(pt, "setValue", "function")) return fail("position parameter not available");
        const state = this.transportState();
        if (state.playing) return fail("stop playback first: reading markers moves the playhead");
        const C = Host.GUI.Commands;
        const home = pt.value;
        const out = [];
        for (let n = 1; n <= 20; n++) {
            const name = "Recall Marker " + n;
            if (!C.findCommand("Marker", name)) break;
            if (!C.interpretCommand("Marker", name, true)) continue;
            C.interpretCommand("Marker", name);
            out.push({ number: n, seconds: pt.value, display: String(pt.string) });
        }
        pt.setValue(home, true);
        return out;
    }

    markers() {
        const list = this.markerPositions();
        return isFail(list) ? list : { markers: list };
    }

    addMarker(args) {
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        const pt = tp.findParameter("primaryTime");
        const home = pt.value;
        const at = args.seconds === undefined ? home : args.seconds;
        if (typeof at !== "number" || at < 0) return fail("seconds must be a number >= 0");
        pt.setValue(at, true);
        const r = this.command({ category: "Marker", name: "Insert" });
        pt.setValue(home, true);
        if (isFail(r)) return r;
        const list = this.markerPositions();
        return isFail(list) ? list : { added: r.executed, seconds: at, markers: list };
    }

    deleteMarker(args) {
        const list = this.markerPositions();
        if (isFail(list)) return list;
        const target = args.number !== undefined
            ? list.find(m => m.number === args.number)
            : list.find(m => typeof args.seconds === "number" && Math.abs(m.seconds - args.seconds) < 0.001);
        if (!target) return fail("no marker " + (args.number !== undefined ? "number " + args.number : "at " + args.seconds + "s"));
        const pt = this.transportPanel().findParameter("primaryTime");
        const home = pt.value;
        this.command({ category: "Marker", name: "Recall Marker " + target.number });
        const r = this.command({ category: "Marker", name: "Delete" });
        pt.setValue(home, true);
        if (isFail(r)) return r;
        const after = this.markerPositions();
        return isFail(after) ? after : { deleted: target, markers: after };
    }

    // ---- event selection ------------------------------------------------------
    //
    // Studio One's event commands (Event/Mute Events, Edit/Split at Cursor,
    // Track/Activate Next Layer...) act on the selection. This selects every
    // event on the named tracks (or on all tracks) so live_command can follow.

    selectEvents(args) {
        const list = trackList();
        if (!list) return fail("no song open");
        const C = Host.GUI.Commands;
        this.command({ category: "Edit", name: "Deselect All" });
        if (args.none) return { selectedTracks: selectedTracks(list).map(t => String(t.name)), events: "none" };
        if (args.all) {
            const r = this.command({ category: "Edit", name: "Select All" });
            if (isFail(r)) return r;
        } else {
            const names = Array.isArray(args.tracks) ? args.tracks : [args.track];
            if (!names.length || names.some(n => typeof n !== "string")) return fail("track (or tracks, or all) is required");
            for (let i = 0; i < names.length; i++) {
                const r = this.selectTrack({ name: names[i], exclusive: i === 0 });
                if (isFail(r)) return r;
            }
            const r = this.command({ category: "Edit", name: "Select All on Tracks" });
            if (isFail(r)) return r;
        }
        return {
            selectedTracks: selectedTracks(list).map(t => String(t.name)),
            eventCommandsEnabled: !!C.interpretCommand("Event", "Mute Events", true),
        };
    }

    // ---- more editing tools ---------------------------------------------------

    run(category, name) {
        const r = this.command({ category: category, name: name });
        if (isFail(r)) return r;
        if (!r.executed) return fail(category + "/" + name + " is not available right now");
        return r;
    }

    repeat(category, name, steps) {
        const n = steps === undefined ? 1 : steps;
        if (typeof n !== "number" || n < 1 || n > 50) return fail("steps must be 1 to 50");
        let done = 0;
        for (let i = 0; i < n; i++) {
            const r = this.command({ category: category, name: name });
            if (isFail(r)) return r;
            if (!r.executed) break;
            done++;
        }
        return { done: done };
    }

    // Delete Time or Insert Silence between start and end (seconds or bars) on
    // every track, with markers and arranger sections: Edit/Delete Time in Loop and
    // Edit/Insert Silence in Loop take their range from the loop locators (Delete
    // Time in Loop was seen to cut every track, section and marker on 5.5.2). The
    // locators are set for the command and put back; neither opens a dialog.
    timeEdit(args) {
        const names = { deleteTime: "Delete Time in Loop", insertSilence: "Insert Silence in Loop" };
        const name = names[args.action];
        if (!name) return fail("action must be deleteTime or insertSilence");
        if (args.start === undefined || args.end === undefined) return fail("start and end are required (seconds or bars)");
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        const ls = tp.findParameter("loopStart"), le = tp.findParameter("loopEnd");
        if (!ls || !le || !has(ls, "setValue", "function") || !has(le, "setValue", "function")) return fail("the loop locators are not available");
        if (this.transportState().playing) return fail("stop playback first");
        const was = { start: ls.value, end: le.value };
        // Start, end, start again: whichever locator Studio One holds back while the
        // other is in the way is right on the second pass.
        const setRange = (s, e) => {
            for (const [p, v] of [[ls, s], [le, e], [ls, s]]) { const r = setTime(p, v); if (r) return r; }
            return null;
        };
        const restore = () => { ls.setValue(was.start, true); le.setValue(was.end, true); ls.setValue(was.start, true); };
        const bad = setRange(args.start, args.end);
        if (bad) { restore(); return bad; }
        const start = ls.value, end = le.value;
        if (!(end > start)) { restore(); return fail("end must be after start"); }
        const r = this.run("Edit", name);
        restore();
        if (isFail(r)) return r;
        const round = x => Math.round(x * 1000) / 1000;
        return { action: args.action, start: round(start), end: round(end), length: round(end - start) };
    }

    // start/end: seconds (number) or a bar position string like "9.1.1.0".
    setLoop(args) {
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        if (args.start !== undefined) { const r = setTime(tp.findParameter("loopStart"), args.start); if (isFail(r)) return r; }
        if (args.end !== undefined) { const r = setTime(tp.findParameter("loopEnd"), args.end); if (isFail(r)) return r; }
        if (args.enable !== undefined) {
            const state = this.transportState();
            if (!!args.enable !== state.loop) { const r = this.run("Transport", "Toggle Loop"); if (isFail(r)) return r; }
        }
        return this.transportState();
    }

    // Run fn with only the named track selected, then put the selection back.
    withTrack(name, fn) {
        const list = trackList();
        if (!list) return fail("no song open");
        const before = selectedTracks(list);
        const sel = this.selectTrack({ name: name });
        if (isFail(sel)) return sel;
        const result = fn(list);
        if (has(list, "unselectAll", "function")) list.unselectAll();
        for (const t of before) list.selectTrack(t, true, false);
        return result;
    }

    trackInfo(name) {
        const found = this.tracks({ name: name, maxEvents: 20 });
        if (isFail(found)) return found;
        return found.find(t => t.name === name) || null;
    }

    // Takes (layers). Scripts see only how many there are, not which is active, so
    // goto walks: "previous" count-1 times reaches take 1 (takes do not wrap), then
    // "next" take-1 times. add (new empty take, made active) and duplicate (copy of
    // the active take) are one undo step each, no dialog (5.5.2).
    takes(args) {
        const actions = { list: null, next: "Activate Next Layer", previous: "Activate Previous Layer", unpack: "Unpack Layers to Tracks", goto: null, add: "Add Layer", duplicate: "Duplicate Layer", retrospective: "Recall Retrospective Recording" };
        const action = args.action || "list";
        if (!(action in actions)) return fail("action must be one of " + Object.keys(actions).join(", "));
        if (action === "goto") {
            const info = this.trackInfo(args.track);
            if (!info) return fail("no track named " + args.track);
            const count = info.takes || 1;
            if (typeof args.take !== "number" || args.take < 1 || args.take > count) return fail("take must be 1 to " + count);
            const r = this.withTrack(args.track, () => {
                for (let i = 1; i < count; i++) this.command({ category: "Track", name: actions.previous });
                for (let i = 1; i < args.take; i++) this.command({ category: "Track", name: actions.next });
                return { ok: true };
            });
            if (isFail(r)) return r;
        } else if (action !== "list") {
            const r = this.withTrack(args.track, () => this.run("Track", actions[action]));
            if (isFail(r)) return r;
        } else if (!this.trackInfo(args.track)) {
            return fail("no track named " + args.track);
        }
        const t = this.trackInfo(args.track);
        const out = { track: args.track, action: action, takes: t ? t.takes : null, activeEvents: t ? t.events.map(e => e.name) : [] };
        if (action === "goto") out.active = args.take;
        return out;
    }

    trackState(args) {
        const actions = { arm: "Arm", monitor: "Monitor", mute: "Mute", solo: "Solo", hide: "Hide", duplicate: "Duplicate", showAll: null };
        if (!(args.action in actions)) return fail("action must be one of " + Object.keys(actions).join(", "));
        if (args.action === "showAll") return this.run("Edit", "Show All Tracks");
        const r = this.withTrack(args.track, () => this.run("Track", actions[args.action]));
        if (isFail(r)) return r;
        const ch = this.component && has(this.component, "channels", "function") ? this.component.channels() : null;
        const t = this.trackInfo(args.track);
        const channel = Array.isArray(ch) && t ? ch.find(c => c.label === t.channel) || null : null;
        return { track: args.track, action: args.action, channel: channel };
    }

    // Selection-based clip edits on one track; the playhead is restored.
    editEvents(args) {
        const actions = {
            mute: ["Event", "Mute Events"], unmute: ["Event", "Unmute Events"], toggleMute: ["Event", "Toggle Mute"],
            quantize: ["Event", "Quantize"], transposeUp: ["Event", "Transpose Events Up"], transposeDown: ["Event", "Transpose Events Down"],
            split: ["Edit", "Split at Cursor"], trimStart: ["Event", "Trim Start to Cursor"], trimEnd: ["Event", "Trim End to Cursor"],
            merge: ["Event", "Merge Events"], delete: ["Edit", "Delete"],
        };
        const cmd = actions[args.action];
        if (!cmd) return fail("action must be one of " + Object.keys(actions).join(", "));
        const atCursor = ["split", "trimStart", "trimEnd"].indexOf(args.action) >= 0;
        if (atCursor && args.at === undefined) return fail(args.action + " needs at (seconds or bars)");
        const tp = this.transportPanel();
        if (!tp) return fail("no song open");
        const pt = tp.findParameter("primaryTime");
        const home = pt.value;
        if (atCursor) { const r = setTime(pt, args.at); if (isFail(r)) return r; }
        const r = this.withTrack(args.track, () => {
            const sel = this.command({ category: "Edit", name: "Select All on Tracks" });
            if (isFail(sel)) return sel;
            const done = this.run(cmd[0], cmd[1]);
            this.command({ category: "Edit", name: "Deselect All" });
            return done;
        });
        pt.setValue(home, true);
        if (isFail(r)) return r;
        const t = this.trackInfo(args.track);
        return { track: args.track, action: args.action, events: t ? t.events : [] };
    }

    addTrack(args) {
        const types = {
            audioMono: "Add Audio Track (mono)", audioStereo: "Add Audio Track (stereo)",
            instrument: "Add Instrument Track", folder: "Add Folder Track", automation: "Add Automation Track",
        };
        const name = types[args.type || "audioMono"];
        if (!name) return fail("type must be one of " + Object.keys(types).join(", "));
        const list = trackList();
        if (!list) return fail("no song open");
        const before = uniqueTracks(list);
        const r = this.run("Track", name);
        if (isFail(r)) return r;
        const added = uniqueTracks(list).filter(t => before.indexOf(t) < 0).map(t => String(t.name));
        return { added: added, trackCount: uniqueTracks(list).length };
    }

    // Arbitrary script, for exploring the host object model. Off unless the
    // installer was run with --allow-eval. Errors in the script are reported,
    // but a TypeError on a host object still raises Studio One's dialog.
    evaluate(args) {
        if (!this.config.allowEval) return fail("eval is disabled; reinstall the device with --allow-eval");
        let value;
        try {
            const fn = new Function("Host", "PreSonus", "component", "describe", String(args.code));
            value = fn(Host, PreSonus, this.component, describe);
        } catch (e) {
            return fail(e && e.message || e);
        }
        return describe(value, args.depth === undefined ? 2 : args.depth);
    }
}

// ---- helpers for the document object model --------------------------------------

// Commands that close the song, and with it this script (see command()).
function closesSong(category, name) {
    const c = String(category).toLowerCase();
    if (c !== "file" && c !== "application") return false;
    return /^(close|revert|quit|exit)\b/i.test(String(name));
}

function fail(message) { return { bridgeError: String(message) }; }
function isFail(value) { return !!value && typeof value === "object" && typeof value.bridgeError === "string"; }

function has(obj, key, type) {
    try { return obj !== null && obj !== undefined && typeof obj[key] === type; } catch (_) { return false; }
}

function appObject(name) {
    try { return Host.Objects.getObjectByUrl("://studioapp/" + name) || null; } catch (_) { return null; }
}

function docObject(path) {
    try { return Host.Objects.getObjectByUrl("://hostapp/DocumentManager/ActiveDocument/" + path) || null; } catch (_) { return null; }
}

function trackList() {
    const tl = docObject("TrackList");
    const list = tl && has(tl, "mainTrackList", "object") ? tl.mainTrackList : null;
    return list && has(list, "getTrack", "function") && has(list, "numTracks", "number") ? list : null;
}

// A track with takes shows up once per visible lane; they are the same object.
function uniqueTracks(list) {
    const out = [];
    for (let i = 0; i < list.numTracks; i++) {
        const t = list.getTrack(i);
        if (t && out.indexOf(t) < 0) out.push(t);
    }
    return out;
}

// The instrument rack (Environment/Synths) in order: [{ number, name, preset }].
// Seen on 5.5.2: its slots are found by name, Inst01, Inst02…; a slot's
// "deviceName" parameter is the instance name ("Mai Tai 2"), and its Presets
// child's "presetName" is the preset ("default*" once edited). numChildren
// counts more than the slots, so names are tried up to a bound.
function synthSlots() {
    const folder = docObject("Environment/Synths");
    const out = [];
    if (!folder || !has(folder, "find", "function")) return out;
    for (let i = 1; i <= 128; i++) {
        const slot = folder.find("Inst" + (i < 10 ? "0" : "") + i);
        if (!slot) continue;
        out.push({ number: out.length + 1, name: paramString(slot, "deviceName"), preset: paramString(has(slot, "find", "function") ? slot.find("Presets") : null, "presetName") });
    }
    return out;
}

function paramString(obj, name) {
    const p = obj && has(obj, "findParameter", "function") ? obj.findParameter(name) : null;
    return p && p.string !== undefined && p.string !== null && String(p.string) !== "" ? String(p.string) : null;
}

// Plug-in categories of Host:PlugInMenuParam, by live_plugins kind.
const PLUGIN_CATEGORIES = { effect: "AudioEffect", instrument: "AudioSynth", note: "MusicEffect" };

// A plug-in parameter as the tools show it: value, display text, range, normalised.
function paramView(p) {
    return {
        name: p.name,
        value: p.value,
        text: typeof p.string === "string" ? p.string : null,
        min: p.min,
        max: p.max,
        normalized: has(p, "getNormalized", "function") ? p.getNormalized() : null,
    };
}

// Set a plug-in parameter from exactly one of args.text (display text, e.g.
// "4.0:1", "C3"), args.normalized (0..1) or args.value (raw). Returns null, or
// why it was not set.
function applyParam(p, args, name) {
    if (args.text !== undefined) {
        if (!has(p, "fromString", "function")) return "parameter " + name + " does not take text";
        p.fromString(String(args.text), true);
    } else if (args.normalized !== undefined) {
        if (typeof args.normalized !== "number" || args.normalized < 0 || args.normalized > 1) return "normalized must be 0..1";
        if (!has(p, "setNormalized", "function")) return "parameter " + name + " has no normalised value";
        p.setNormalized(args.normalized, true);
    } else if (args.value !== undefined) {
        if (!has(p, "setValue", "function")) return "parameter " + name + " cannot be set";
        p.setValue(args.value, true);
    } else {
        return "give one of text, normalized or value";
    }
    return null;
}

// An instrument track's Note FX rack (its channel's "Inserts" folder), or null.
function noteFxFolder(track) {
    const ch = track && has(track, "channel", "object") ? track.channel : null;
    if (!ch) return null;
    const rack = has(ch, "find", "function") ? ch.find("Inserts") : (has(ch, "Inserts", "object") ? ch.Inserts : null);
    return rack && has(rack, "find", "function") ? rack : null;
}

// The rack's slots in order: [{ slot (from 0), key ("Slot01"), name, bypassed, node }].
// Found by name; a slot removed from the middle may leave a gap in the keys.
function noteFxSlots(rack) {
    const out = [];
    for (let i = 1; i <= 32; i++) {
        const key = "Slot" + (i < 10 ? "0" : "") + i;
        const node = rack.find(key);
        if (!node) continue;
        const bp = has(node, "findParameter", "function") ? node.findParameter("bypass") : null;
        out.push({ slot: out.length, key: key, name: paramString(node, "deviceName"), bypassed: bp ? !!bp.value : null, node: node });
    }
    return out;
}

function slotView(s) { return { slot: s.slot, key: s.key, name: s.name, bypassed: s.bypassed }; }

// The mixer console's channels of one kind (0 hardware inputs, 1 song channels)
// as an array, or null.
function consoleChannels(kind) {
    const con = docObject("Environment/MixerConsole");
    if (!con || !has(con, "getChannelList", "function")) return null;
    const list = con.getChannelList(kind);
    if (!list || !has(list, "getChannel", "function")) return null;
    const out = [];
    for (let i = 0; i < list.numChannels; i++) {
        const c = list.getChannel(i);
        if (c) out.push(c);
    }
    return out;
}

function paramValue(obj, name) {
    const p = obj && has(obj, "findParameter", "function") ? obj.findParameter(name) : null;
    return p ? p.value : null;
}

// A channel's Input Controls (its InputFX child), or null if it has none.
function inputView(ch) {
    const ifx = has(ch, "find", "function") ? ch.find("InputFX") : null;
    if (!ifx || !has(ifx, "findParameter", "function")) return null;
    const l = paramValue(ifx, "invertPhaseL"), r = paramValue(ifx, "invertPhaseR");
    return {
        channel: String(ch.label),
        gainDb: paramValue(ifx, "gain"),
        gainText: paramString(ifx, "gain"),
        invertL: l === null ? null : !!l,
        invertR: r === null ? null : !!r,
    };
}

// A channel's send slots in order (Send01, Send02…, found by name).
function sendSlots(ch) {
    const folder = has(ch, "find", "function") ? ch.find("Sends") : null;
    const out = [];
    if (!folder || !has(folder, "find", "function")) return out;
    for (let i = 1; i <= 32; i++) {
        const key = "Send" + (i < 10 ? "0" : "") + i;
        const node = folder.find(key);
        if (node && has(node, "findParameter", "function")) out.push({ position: out.length, key: key, node: node });
    }
    return out;
}

function sendView(s) {
    const pre = paramValue(s.node, "prefader"), bp = paramValue(s.node, "bypass");
    const text = paramString(s.node, "pan");
    return {
        position: s.position, key: s.key,
        prefader: pre === null ? null : !!pre,
        pan: paramValue(s.node, "pan"), panText: text, panSide: panSide(text),
        levelText: paramString(s.node, "level"),
        bypassed: bp === null ? null : !!bp,
    };
}

// "L" | "R" | "C" from a pan display ("L50", "R25", "<C>", "C"), or null.
function panSide(text) {
    const s = String(text === null || text === undefined ? "" : text).toUpperCase();
    if (/L\s*\d/.test(s) || /\d\s*L/.test(s)) return "L";
    if (/R\s*\d/.test(s) || /\d\s*R/.test(s)) return "R";
    if (/^<?\s*C\s*>?$/.test(s.trim())) return "C";
    return null;
}

// The song's audio inputs (Song Setup), [{ label, port }], or null. 1 is what
// Studio One's own scripts call Devices.kOutputPort; Devices is not defined here.
function audioInputPorts() {
    const env = docObject("Environment");
    if (!env || !has(env, "getPortList", "function")) return null;
    const pl = env.getPortList("Audio", 1);
    if (!pl || !has(pl, "getPort", "function") || !has(pl, "count", "number")) return null;
    const out = [];
    for (let i = 0; i < pl.count; i++) {
        const p = pl.getPort(i);
        if (p && p.label !== undefined && p.label !== null) out.push({ label: String(p.label), port: p });
    }
    return out;
}

// A meter parameter in dB: its display text ("-60.00") when numeric, else its value.
function meterDb(ch, name) {
    const p = has(ch, "findParameter", "function") ? ch.findParameter(name) : null;
    if (!p) return null;
    const d = parseFloat(String(p.string));
    return isNaN(d) ? (typeof p.value === "number" ? p.value : null) : d;
}

// The instrument an instrument track plays, from its note channel (5.5.2):
// "outputPort" reads "<instrument input> - <rack number> - <instance name>"
// ("CH 1 - 1 - AUSampler", "Synth Input - 4 - Mai Tai 2"), and
// "instrumentOutput" is the label of the instrument's audio channel (it follows
// a relabel), which is where the track sounds. null: connected to nothing.
function trackInstrument(track, slots) {
    const ch = track.channel || null;
    const port = paramString(ch, "outputPort");
    if (!port) return null;
    const m = /^(.+?) - (\d+) - (.+)$/.exec(port);
    const name = m ? m[3] : port;
    const n = m ? Number(m[2]) : null;
    const slot = slots.filter(s => s.number === n && s.name === name)[0] || slots.filter(s => s.name === name)[0] || null;
    const preset = slot ? slot.preset : null;
    return {
        name: name,
        number: slot ? slot.number : n,
        preset: preset ? preset.replace(/\*$/, "") : null,
        presetEdited: preset ? /\*$/.test(preset) : null,
        channel: paramString(ch, "instrumentOutput"),
        input: m ? m[1] : null,
    };
}

function selectedTracks(list) {
    const out = [];
    if (!has(list, "getSelectedTrack", "function") || !has(list, "numSelectedTracks", "number")) return out;
    for (let i = 0; i < list.numSelectedTracks; i++) {
        const t = list.getSelectedTrack(i);
        if (t && out.indexOf(t) < 0) out.push(t);
    }
    return out;
}

// A time parameter set from seconds (number) or a bar position string ("9.1.1.0").
function setTime(param, value) {
    if (!param || !has(param, "setValue", "function")) return fail("time parameter not available");
    if (typeof value === "number") {
        if (value < 0) return fail("time must be >= 0 seconds");
        param.setValue(value, true);
        return null;
    }
    if (typeof value === "string" && /^\d+(\.\d+){0,3}$/.test(value) && has(param, "fromString", "function")) {
        param.fromString(value);
        return null;
    }
    return fail("time must be seconds (number) or bars like \"9.1.1.0\"");
}

function seconds(time) {
    return time && has(time, "seconds", "number") ? Math.round(time.seconds * 1000) / 1000 : null;
}

function trackEvents(track) {
    const out = [];
    if (!has(track, "createIterator", "function")) return out;
    const it = track.createIterator();
    let ev;
    while (it && (ev = it.next())) {
        const start = seconds(ev.startTime), end = seconds(ev.endTime);
        out.push({
            name: has(ev, "name", "string") ? ev.name : "",
            start: start, end: end,
            length: start !== null && end !== null ? Math.round((end - start) * 1000) / 1000 : null,
            muted: !!ev.isMuted,
        });
    }
    return out;
}

function bridgeConfig() {
    const cfg = typeof BridgeConfig === "object" ? BridgeConfig : null;
    if (!cfg || typeof cfg.mailbox !== "string" || cfg.mailbox.indexOf("file:///") !== 0) {
        Host.Console.writeLine("studio-one-mcp: BridgeConfig.js missing or invalid; bridge disabled");
        return null;
    }
    return cfg;
}
