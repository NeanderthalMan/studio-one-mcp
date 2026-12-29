// More operations for the MCP Track Edit task (included by McpTrackEdit.js):
// track order, instrument tracks, plug-ins, Note FX and FX sends, events, arranger
// sections, markers and time signatures. Each op is mtoOps[name](context, op)
// and returns the fields of its result; failures are { error }.
//
// Seen on Studio One 5.5.2 (probed 2026-09-30):
//  - functions.root.createIterator() walks every track in song order, the global
//    Marker Track and Arranger Track first; their events are the markers and the
//    arranger sections, with names, live.
//  - Event times (start, length, offset) are numbers in the event's own
//    timeFormat (0 seconds, 1 samples, 2 quarter-note beats); a MediaTime from
//    functions.newMediaTime() converts: set .seconds, read .as(format).
//  - moveToFolder(root, track) takes a track out of a folder and puts it right
//    after that folder (its index argument is ignored at the root, and a track
//    already at the root does not move). So a track is reordered by moving it
//    into a temporary folder made at the target place, out again, and removing
//    the folder.
//  - DeviceEditFunctions.insertDevice(folder, classID) adds a plug-in to an
//    Inserts folder (undoable), an instrument to the Synths folder (undoable), or
//    an effect to a channel's Sends folder, which makes an FX channel with it and
//    a send there (that one did not come off with one undo).
//    It takes an FX chain preset in place of the class id (Insert FX does so).
//  - Everything one run of the task does is one undo step.
//  - A JavaScript error in here (a null member access) pops a modal Scripting
//    Error dialog even under try/catch, so every lookup is checked.

var mtoOps = {};

function mtoFn(obj, key) { return !!obj && typeof obj[key] === "function"; }

// Every track, global ones included, in song order.
function mtoAllTracks(context) {
	var out = [];
	var root = context.functions ? context.functions.root : null;
	if (!mtoFn(root, "createIterator")) return out;
	var it = root.createIterator();
	while (it && mtoFn(it, "done") && !it.done()) {
		var t = it.next();
		if (!t) break;
		out.push(t);
	}
	return out;
}

function mtoTrack(context, name) {
	var all = mtoAllTracks(context), hit = null, n = 0;
	for (var i = 0; i < all.length; i++) if (all[i].name === name) { hit = all[i]; n++; }
	if (n !== 1) return { error: n ? "track name is ambiguous: " + name : "no track named " + name };
	return { track: hit };
}

function mtoGlobalTrack(context, name) {
	var all = mtoAllTracks(context);
	for (var i = 0; i < all.length; i++) if (all[i].name === name && mtoFn(all[i], "createIterator")) return all[i];
	return null;
}

function mtoEventStart(ev) { return ev && ev.startTime && typeof ev.startTime.seconds === "number" ? ev.startTime.seconds : 0; }

// A track's events in time order.
function mtoEvents(track) {
	var out = [];
	if (!mtoFn(track, "createIterator")) return out;
	var it = track.createIterator(), ev;
	while (it && mtoFn(it, "next") && (ev = it.next())) out.push(ev);
	out.sort(function (a, b) { return mtoEventStart(a) - mtoEventStart(b); });
	return out;
}

function mtoRound(x) { return typeof x === "number" ? Math.round(x * 1000) / 1000 : null; }

function mtoSeconds(time) { return time && typeof time.seconds === "number" ? mtoRound(time.seconds) : null; }

// A MediaTime at `seconds`, or null.
function mtoTime(context, seconds) {
	var f = context.functions;
	if (!mtoFn(f, "newMediaTime") || typeof seconds !== "number" || seconds < 0) return null;
	var t = f.newMediaTime();
	if (!t) return null;
	t.seconds = seconds;
	return t;
}

// `seconds` as a number in an event's own time format, or null.
function mtoIn(context, seconds, format) {
	var t = mtoTime(context, seconds);
	return t && mtoFn(t, "as") ? t.as(typeof format === "number" ? format : 0) : null;
}

// op.event: 1-based number in time order, or an event name (first match).
function mtoPickEvent(list, which, what) {
	if (typeof which === "number") {
		if (which < 1 || which > list.length) return { error: what + " " + which + " does not exist (there are " + list.length + ")" };
		return { event: list[which - 1], number: which };
	}
	if (typeof which === "string") {
		for (var i = 0; i < list.length; i++) if (list[i].name === which) return { event: list[i], number: i + 1 };
		return { error: "no " + what + " named " + which };
	}
	return { error: what + " is required (number or name)" };
}

function mtoLevelDb(ev) {
	var vc = ev ? ev.volumeCurve : null;
	if (!vc || typeof vc.level !== "number" || vc.level <= 0) return null;
	return Math.round(2000 * Math.log(vc.level) / Math.LN10) / 100;
}

function mtoEventInfo(ev, number) {
	var vc = ev.volumeCurve;
	var start = mtoSeconds(ev.startTime), end = mtoSeconds(ev.endTime);
	var out = { number: number, name: typeof ev.name === "string" ? ev.name : "", start: start, end: end, length: start !== null && end !== null ? mtoRound(end - start) : null, muted: !!ev.isMuted };
	if (vc && typeof vc.level === "number") {
		out.gainDb = mtoLevelDb(ev);
		out.fadeIn = mtoRound(vc.fadeInLength);
		out.fadeOut = mtoRound(vc.fadeOutLength);
	}
	return out;
}

// ---- plug-ins by name (same list as the bridge's live_plugins) -------------------

function mtoPluginClass(name, category) {
	if (!Host.Classes || !mtoFn(Host.Classes, "createInstance")) return { error: "the plug-in list is not available" };
	var menu = Host.Classes.createInstance("Host:PlugInMenuParam");
	if (!menu || !mtoFn(menu, "setCategory") || !mtoFn(menu, "setValue") || !mtoFn(menu, "getSelectedClass")) return { error: "the plug-in list is not available" };
	menu.setCategory(category);
	var exact = -1, loose = -1, want = String(name || "");
	for (var i = menu.min; i <= menu.max; i++) {
		menu.setValue(i, true);
		var n = String(menu.string);
		if (n === want && exact < 0) exact = i;
		if (n.toLowerCase() === want.toLowerCase() && loose < 0) loose = i;
	}
	var at = exact >= 0 ? exact : loose;
	if (at < 0) return { error: "no " + (category === "AudioSynth" ? "instrument" : "plug-in") + " named " + want };
	menu.setValue(at, true);
	return { cls: menu.getSelectedClass(), name: String(menu.string) };
}

// A mixer channel by label. getChannelList(1) lists an instrument track's note
// channel and its instrument's audio channel under one label (the two labels are
// linked, so renaming cannot separate them). With folderName ("Inserts" or
// "Sends"), a label shared by several channels resolves to the one channel that
// has that folder: the instrument's audio channel.
function mtoChannel(context, label, folderName) {
	var root = context.functions ? context.functions.root : null;
	var env = root ? root.environment : null;
	var con = mtoFn(env, "find") ? env.find("MixerConsole") : null;
	if (!mtoFn(con, "getChannelList")) return { error: "the mixer console is not available" };
	var list = con.getChannelList(1);
	if (!list || !mtoFn(list, "getChannel")) return { error: "the mixer console is not available" };
	var hits = [];
	for (var i = 0; i < list.numChannels; i++) {
		var c = list.getChannel(i);
		if (c && c.label === label) hits.push(c);
	}
	if (hits.length > 1 && folderName) {
		var withFolder = [];
		for (var k = 0; k < hits.length; k++) if (mtoFn(hits[k], "find") && hits[k].find(folderName)) withFolder.push(hits[k]);
		if (withFolder.length === 1) return { channel: withFolder[0] };
	}
	if (hits.length !== 1) return { error: hits.length ? "channel name is ambiguous: " + label : "no channel named " + label };
	return { channel: hits[0] };
}

function mtoDeviceFunctions(context) {
	var root = context.functions ? context.functions.root : null;
	var dev = mtoFn(root, "createFunctions") ? root.createFunctions("DeviceEditFunctions") : null;
	return mtoFn(dev, "insertDevice") ? dev : null;
}

// { channel, plugin, folder: "Inserts" | "Sends" }
function mtoInsertInto(context, op, folderName) {
	var p = mtoPluginClass(op.plugin, "AudioEffect");
	if (p.error) return p;
	var c = mtoChannel(context, op.channel, folderName);
	if (c.error) return c;
	var folder = mtoFn(c.channel, "find") ? c.channel.find(folderName) : null;
	if (!folder) return { error: op.channel + " has no " + folderName.toLowerCase() + " to add to" };
	var dev = mtoDeviceFunctions(context);
	if (!dev) return { error: "insertDevice is not available" };
	var slot = dev.insertDevice(folder, p.cls);
	if (!slot) return { error: "Studio One did not add " + p.name };
	return { channel: op.channel, added: p.name };
}

mtoOps.addPlugin = function (context, op) { return mtoInsertInto(context, op, "Inserts"); };

// { channel, name }: take one insert off, through its slot's Device/Remove command
// (one undo step; seen on 5.5.2, so-1dj7z). Slots are FX01, FX02... in the order
// they were made, not in rack order, so the slot is found by its device name,
// which is unique in a rack ("Compressor", "Compressor 2"). The command runs after
// this task has returned: read the rack again to see it gone.
mtoOps.removePlugin = function (context, op) {
	var c = mtoChannel(context, op.channel, "Inserts");
	if (c.error) return c;
	var folder = mtoFn(c.channel, "find") ? c.channel.find("Inserts") : null;
	if (!mtoFn(folder, "find")) return { error: op.channel + " has no inserts" };
	var hits = [];
	for (var i = 1; i <= 64; i++) {
		var slot = folder.find("FX" + (i < 10 ? "0" : "") + i);
		var p = mtoFn(slot, "findParameter") ? slot.findParameter("deviceName") : null;
		if (p && String(p.string) === op.name) hits.push(slot);
	}
	if (hits.length !== 1) return { error: (hits.length ? "more than one insert is named " : "no insert named ") + op.name + " on " + op.channel };
	if (!mtoFn(hits[0], "interpretCommand") || !hits[0].interpretCommand("Device", "Remove", false)) return { error: "Studio One refused to remove " + op.name };
	return { channel: op.channel, removing: op.name };
};
mtoOps.addFxSend = function (context, op) { return mtoInsertInto(context, op, "Sends"); };

// ---- FX chains and Multi Instruments by preset -----------------------------
//
// Studio One's preset lists are Host:PresetParam objects filtered by meta info.
// Its own Insert FX and Add Tracks scripts (audioedit.package, trackedit.package
// on 5.5.2) list FX chains with Class:Vendor PreSonus / Class:Name "FX Chains" /
// Class:Category FXChain and one plug-in's presets with Class:ID; an entry's
// relativePath is its path under that list's folder without the extension
// ("Mixing/De-Esser", "Split/80s Dream"), and value 0 is "no preset". Insert FX
// passes the entry to DeviceEditFunctions.insertDevice(insertsFolder, preset) to
// load a chain; Insert Instrument passes a preset to
// MusicPartFunctions.addInstrument(preset) and connects the track to the slot.

var MTO_MULTI_INSTRUMENT = "{B9D410AD-E47D-495E-8AEE-10D2B2987CC7}";
var MTO_FX_CHAINS = ["Class:Vendor", "PreSonus", "Class:Name", "FX Chains", "Class:Category", "FXChain"];

// The entry whose relativePath is `path` (case-insensitive, extension and
// slashes forgiven), or { error }.
function mtoPreset(metaPairs, path, what) {
	if (!Host.Classes || !mtoFn(Host.Classes, "createInstance") || !mtoFn(Host, "Attributes")) return { error: "preset lists are not available" };
	var list = Host.Classes.createInstance("Host:PresetParam");
	if (!list || !mtoFn(list, "setMetaInfo") || !mtoFn(list, "getValueAt")) return { error: "preset lists are not available" };
	list.setMetaInfo(Host.Attributes(metaPairs));
	if (mtoFn(list, "shouldShowFolders")) list.shouldShowFolders(true);
	var norm = function (s) { return String(s || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\.(multipreset|instrument|preset)$/i, "").toLowerCase(); };
	var want = norm(path), i, p;
	if (!want) return { error: what + " needs a preset" };
	if (mtoFn(list, "selectRelativePath")) {
		list.selectRelativePath(String(path));
		p = list.value > 0 ? list.getValueAt(list.value) : null;
		if (p && norm(p.relativePath) === want) return { preset: p, path: String(p.relativePath) };
	}
	var ends = [], max = typeof list.max === "number" ? list.max : -1;
	for (i = 1; i <= max; i++) {
		p = list.getValueAt(i);
		if (!p || typeof p.relativePath !== "string") continue;
		var r = norm(p.relativePath);
		if (r === want) return { preset: p, path: p.relativePath };
		if (r.slice(-(want.length + 1)) === "/" + want) ends.push(p);
	}
	if (ends.length === 1) return { preset: ends[0], path: String(ends[0].relativePath) };
	if (ends.length > 1) {
		var names = [];
		for (i = 0; i < ends.length; i++) names.push(String(ends[i].relativePath));
		return { error: what + " " + path + " is ambiguous: " + names.join(", ") };
	}
	return { error: "Studio One lists no " + what + " " + path };
}

// { channel, chain }: an FX chain onto a channel's inserts, after any already there.
mtoOps.loadFxChain = function (context, op) {
	var p = mtoPreset(MTO_FX_CHAINS, op.chain, "FX chain");
	if (p.error) return p;
	var c = mtoChannel(context, op.channel, "Inserts");
	if (c.error) return c;
	var folder = mtoFn(c.channel, "find") ? c.channel.find("Inserts") : null;
	if (!folder) return { error: op.channel + " has no inserts to load into" };
	var dev = mtoDeviceFunctions(context);
	if (!dev) return { error: "insertDevice is not available" };
	if (!dev.insertDevice(folder, p.preset)) return { error: "Studio One did not load " + p.path };
	return { channel: op.channel, loaded: p.path };
};

// { name, preset }: an instrument track playing a new Multi Instrument from a preset.
mtoOps.addMultiInstrumentTrack = function (context, op) {
	var f = context.functions;
	var root = f ? f.root : null;
	if (!mtoFn(f, "addMediaTrack") || !root) return { error: "addMediaTrack is not available" };
	var p = mtoPreset(["Class:ID", MTO_MULTI_INSTRUMENT], op.preset, "Multi Instrument");
	if (p.error) return p;
	var fmt = Host.Engine && Host.Engine.TrackFormats && mtoFn(Host.Engine.TrackFormats, "findEqual") ? Host.Engine.TrackFormats.findEqual("Instrument") : null;
	var parts = mtoFn(root, "createFunctions") ? root.createFunctions("MusicPartFunctions") : null;
	if (!fmt || !mtoFn(parts, "addInstrument") || !mtoFn(parts, "connectTrackWithInstrument")) return { error: "instrument tracks cannot be made here" };
	var title = String(op.name || p.path.split("/").pop());
	var tl = context.mainTrackList;
	var at = tl && mtoFn(tl, "getInsertPosition") ? tl.getInsertPosition() : -1;
	f.executeImmediately = true;
	parts.executeImmediately = true;
	var track = f.addMediaTrack(at, title, fmt);
	var slot = track ? parts.addInstrument(p.preset) : null;
	var connected = slot ? parts.connectTrackWithInstrument(track, slot, -1, false) : 0;
	parts.executeImmediately = false;
	f.executeImmediately = false;
	if (!track) return { error: "Studio One did not add the track" };
	if (!slot) return { error: "the track was added but the Multi Instrument " + p.path + " was not", track: String(track.name) };
	return { track: String(track.name), preset: p.path, connected: !!connected, channel: track.channel && typeof track.channel.label === "string" ? track.channel.label : null };
};

// { name, instrument }: an instrument track playing a new instance of the instrument.
mtoOps.addInstrumentTrack = function (context, op) {
	var f = context.functions;
	var root = f ? f.root : null;
	if (!mtoFn(f, "addMediaTrack") || !root) return { error: "addMediaTrack is not available" };
	var p = mtoPluginClass(op.instrument, "AudioSynth");
	if (p.error) return p;
	var fmt = Host.Engine && Host.Engine.TrackFormats && mtoFn(Host.Engine.TrackFormats, "findEqual") ? Host.Engine.TrackFormats.findEqual("Instrument") : null;
	var synths = root.environment && mtoFn(root.environment, "find") ? root.environment.find("Synths") : null;
	var parts = mtoFn(root, "createFunctions") ? root.createFunctions("MusicPartFunctions") : null;
	var dev = mtoDeviceFunctions(context);
	if (!fmt || !synths || !dev || !mtoFn(parts, "connectTrackWithInstrument")) return { error: "instrument tracks cannot be made here" };
	var tl = context.mainTrackList;
	var at = tl && mtoFn(tl, "getInsertPosition") ? tl.getInsertPosition() : -1;
	f.executeImmediately = true;
	var track = f.addMediaTrack(at, String(op.name || p.name), fmt);
	var slot = track ? dev.insertDevice(synths, p.cls) : null;
	var connected = slot ? parts.connectTrackWithInstrument(track, slot, 0, false) : 0;
	f.executeImmediately = false;
	if (!track) return { error: "Studio One did not add the track" };
	if (!slot) return { error: "the track was added but " + p.name + " was not", track: String(track.name) };
	return { track: String(track.name), instrument: p.name, connected: !!connected, channel: track.channel && typeof track.channel.label === "string" ? track.channel.label : null };
};

// { track, plugin }: a Note FX (by name, from live_plugins kind "note") on an
// instrument track, through MusicPartFunctions.addNoteFX(track, false, classID),
// the call Studio One's own Insert Note FX task makes. Seen on 5.5.2 (so-97c.1):
// it returns the new slot ("Slot01"), and one undo removes it; for a Note FX this
// edition does not include it returns null and changes nothing.
mtoOps.addNoteFx = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	if (t.track.mediaType !== "Music") return { error: op.track + " is not an instrument track (only instrument tracks have Note FX)" };
	var p = mtoPluginClass(op.plugin, "MusicEffect");
	if (p.error) return { error: "no Note FX named " + op.plugin };
	var root = context.functions ? context.functions.root : null;
	var mp = mtoFn(root, "createFunctions") ? root.createFunctions("MusicPartFunctions") : null;
	if (!mtoFn(mp, "addNoteFX")) return { error: "Note FX cannot be added here" };
	mp.executeImmediately = true;
	var slot = mp.addNoteFX(t.track, false, String(p.cls));
	mp.executeImmediately = false;
	if (!slot) return { error: "Studio One did not add " + p.name + " (addNoteFX refused it: this Studio One edition may not include it)" };
	return { track: op.track, added: p.name, key: typeof slot.name === "string" ? slot.name : null };
};

// The instrument rack in order: [{ slot, number, name }]. Slots are found by name
// (Inst01, Inst02…) and their "deviceName" parameter is the instance name
// ("Mai Tai 2"), unique in a song. The number is the one an instrument track's
// "outputPort" shows ("Synth Input - 4 - Mai Tai 2"): in the songs checked
// (5.5.2, 2026-12-11) it was always the slot's position in this order.
function mtoSynthSlots(synths) {
	var out = [];
	if (!mtoFn(synths, "find")) return out;
	for (var i = 1; i <= 128; i++) {
		var slot = synths.find("Inst" + (i < 10 ? "0" : "") + i);
		if (!slot) continue;
		var p = mtoFn(slot, "findParameter") ? slot.findParameter("deviceName") : null;
		out.push({ slot: slot, number: out.length + 1, name: p && p.string !== undefined && p.string !== null ? String(p.string) : null, key: "Inst" + (i < 10 ? "0" : "") + i });
	}
	return out;
}

// The slot asked for: its rack number, its instance name, or the label of its
// audio channel (an AudioSynth channel ChannelNN belongs to slot InstNN; that
// held for every instrument track in the songs checked).
function mtoPickSlot(context, slots, which) {
	var s = String(which), i;
	if (/^\d+$/.test(s)) {
		for (i = 0; i < slots.length; i++) if (slots[i].number === Number(s)) return slots[i];
		return { error: "no instrument number " + s + " (the rack has " + slots.length + ")" };
	}
	for (i = 0; i < slots.length; i++) if (slots[i].name === s) return slots[i];
	var lower = [];
	for (i = 0; i < slots.length; i++) if (slots[i].name && slots[i].name.toLowerCase() === s.toLowerCase()) lower.push(slots[i]);
	if (lower.length === 1) return lower[0];
	var root = context.functions ? context.functions.root : null;
	var env = root ? root.environment : null;
	var con = mtoFn(env, "find") ? env.find("MixerConsole") : null;
	var list = mtoFn(con, "getChannelList") ? con.getChannelList(1) : null;
	var keys = [];
	if (list && mtoFn(list, "getChannel")) {
		for (i = 0; i < list.numChannels; i++) {
			var c = list.getChannel(i);
			if (c && c.channelType === "AudioSynth" && c.label === s && typeof c.name === "string" && /^Channel\d+$/.test(c.name)) keys.push("Inst" + c.name.slice(7));
		}
	}
	if (keys.length === 1) for (i = 0; i < slots.length; i++) if (slots[i].key === keys[0]) return slots[i];
	if (keys.length > 1) return { error: "instrument channel name is ambiguous: " + s };
	var names = [];
	for (i = 0; i < slots.length; i++) names.push(slots[i].number + " " + slots[i].name);
	return { error: "no instrument named " + s + (names.length ? " (the rack: " + names.join(", ") + ")" : " (the rack is empty)") };
}

// { track, instrument, port }: make an instrument track play another instrument
// already in the rack (by rack number, instance name or audio channel label), on
// its instrument input `port` (0, the first, by default).
mtoOps.setInstrument = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	if (t.track.mediaType !== "Music") return { error: op.track + " is not an instrument track" };
	if (op.instrument === undefined || op.instrument === null || String(op.instrument) === "") return { error: "instrument: a rack number, instrument name or instrument channel name" };
	var root = context.functions ? context.functions.root : null;
	var synths = root && root.environment && mtoFn(root.environment, "find") ? root.environment.find("Synths") : null;
	var parts = mtoFn(root, "createFunctions") ? root.createFunctions("MusicPartFunctions") : null;
	if (!synths || !mtoFn(parts, "connectTrackWithInstrument")) return { error: "instruments cannot be connected here" };
	var slot = mtoPickSlot(context, mtoSynthSlots(synths), op.instrument);
	if (slot.error) return slot;
	var port = typeof op.port === "number" && op.port >= 0 ? Math.floor(op.port) : 0;
	var ok = parts.connectTrackWithInstrument(t.track, slot.slot, port, false);
	return { track: op.track, instrument: slot.name, number: slot.number, port: port, connected: !!ok };
};

// ---- track order ------------------------------------------------------------------

// { track, before | after }: both at the song's top level (not inside a folder).
mtoOps.moveTrack = function (context, op) {
	var f = context.functions;
	var root = f ? f.root : null;
	if (!mtoFn(f, "moveToFolder") || !mtoFn(f, "addTrack") || !mtoFn(f, "removeTrack") || !root) return { error: "moving tracks is not available" };
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var refName = typeof op.before === "string" ? op.before : op.after;
	if (typeof refName !== "string") return { error: "moveTrack needs before or after (a track name)" };
	var ref = mtoTrack(context, refName);
	if (ref.error) return ref;
	if (ref.track === t.track) return { error: "a track cannot move next to itself" };
	if (t.track.parentFolderID || ref.track.parentFolderID) return { error: "only tracks at the top level (not inside a folder) can be reordered" };
	var all = mtoAllTracks(context);
	var at = all.indexOf(ref.track);
	if (at < 0) return { error: "no track named " + refName };
	f.executeImmediately = true;
	if (mtoFn(f, "beginMultiple")) f.beginMultiple("Move Track");
	var tmp = f.addTrack("FolderTrack", typeof op.before === "string" ? at : at + 1, "mcp-move");
	var ok = false;
	if (tmp) {
		f.moveToFolder(tmp, t.track);
		f.moveToFolder(root, t.track);
		f.removeTrack(tmp);
		ok = true;
	}
	if (mtoFn(f, "endMultiple")) f.endMultiple(false);
	f.executeImmediately = false;
	if (!ok) return { error: "Studio One did not make the temporary folder" };
	var order = [];
	var after = mtoAllTracks(context);
	for (var i = 0; i < after.length; i++) if (after[i].mediaType || after[i].isFolder) order.push(String(after[i].name));
	return { track: op.track, order: order };
};

// ---- events -------------------------------------------------------------------------

mtoOps.events = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var list = mtoEvents(t.track), out = [];
	for (var i = 0; i < list.length; i++) out.push(mtoEventInfo(list[i], i + 1));
	return { track: op.track, events: out };
};

// ---- instrument parts and notes -----------------------------------------------------
//
// Seen on Studio One 5.5.2 (probed 2026-10-24):
//  - MusicPartFunctions.addMusicPart(start, end, track) makes an empty part and
//    returns it; start and end are MediaTimes. Other argument orders do nothing.
//  - The MCP Edit task (Musical Functions) is disabled while the selected part has
//    no notes, and it adds into the first selected note's part. So notes for a new
//    or a particular part go in here: MusicFunctions has the same createEvent /
//    insertEvent / modify* set that an edit task gets, and moveEvent takes beats
//    from the start of the part.

function mtoMusicFunctions(context) {
	var root = context.functions ? context.functions.root : null;
	var mf = root && mtoFn(root, "createFunctions") ? root.createFunctions("MusicFunctions") : null;
	var need = ["createEvent", "insertEvent", "modifyPitch", "modifyVelocity", "resizeEvent", "moveEvent"];
	for (var i = 0; i < need.length; i++) if (!mtoFn(mf, need[i])) return null;
	return mf;
}

function mtoClamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }

// notes: [{ pitch, beat (from the part start), length (beats), velocity? }]. Returns { added, errors }.
function mtoInsertNotes(mf, part, notes) {
	var added = 0, errors = [];
	mf.executeImmediately = true;
	for (var i = 0; i < notes.length; i++) {
		var n = notes[i];
		if (!n || typeof n.pitch !== "number" || typeof n.beat !== "number" || n.beat < 0 || typeof n.length !== "number" || n.length <= 0) {
			errors.push("note " + (i + 1) + " needs pitch, beat >= 0 and length > 0");
			continue;
		}
		var note = mf.createEvent("Note");
		if (!note) { errors.push("Studio One did not make a note"); break; }
		mf.insertEvent(part, note);
		mf.modifyPitch(note, mtoClamp(Math.round(n.pitch), 0, 127));
		mf.modifyVelocity(note, mtoClamp(typeof n.velocity === "number" ? Math.round(n.velocity) : 100, 1, 127) / 127);
		mf.resizeEvent(note, n.length);
		mf.moveEvent(note, n.beat);
		added++;
	}
	mf.executeImmediately = false;
	return { added: added, errors: errors };
}

function mtoNoteList(op) { return op.notes && typeof op.notes.length === "number" ? op.notes : []; }

// { track, start, end (seconds), notes? }: an instrument part, filled with the notes if given.
mtoOps.createPart = function (context, op) {
	var f = context.functions;
	var root = f ? f.root : null;
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	if (t.track.mediaType && t.track.mediaType !== "Music") return { error: op.track + " is not an instrument track" };
	if (typeof op.start !== "number" || typeof op.end !== "number" || op.start < 0 || op.end <= op.start) return { error: "start and end are seconds, end after start" };
	var mp = root && mtoFn(root, "createFunctions") ? root.createFunctions("MusicPartFunctions") : null;
	if (!mtoFn(mp, "addMusicPart")) return { error: "parts cannot be made here" };
	var notes = mtoNoteList(op);
	var mf = notes.length ? mtoMusicFunctions(context) : null;
	if (notes.length && !mf) return { error: "notes cannot be added here" };
	var s = mtoTime(context, op.start), e = mtoTime(context, op.end);
	if (!s || !e) return { error: "no MediaTime" };
	mp.executeImmediately = true;
	var part = mp.addMusicPart(s, e, t.track);
	mp.executeImmediately = false;
	if (!part) return { error: "Studio One did not make the part" };
	var r = notes.length ? mtoInsertNotes(mf, part, notes) : { added: 0, errors: [] };
	var list = mtoEvents(t.track), number = 0;
	for (var i = 0; i < list.length; i++) if (list[i] === part) number = i + 1;
	return { part: mtoEventInfo(part, number), added: r.added, errors: r.errors };
};

// { track, part (number in time order or name), notes }: notes into that part, empty or not.
mtoOps.addNotes = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var pick = mtoPickEvent(mtoEvents(t.track), op.part, "part");
	if (pick.error) return pick;
	var notes = mtoNoteList(op);
	if (!notes.length) return { error: "notes: one or more { pitch, beat, length }" };
	var mf = mtoMusicFunctions(context);
	if (!mf) return { error: "notes cannot be added here" };
	var r = mtoInsertNotes(mf, pick.event, notes);
	return { part: mtoEventInfo(pick.event, pick.number), added: r.added, errors: r.errors };
};

// { track, event, to?, toTrack?, gainDb?, addGainDb?, fadeIn?, fadeOut? }: edits in that order.
mtoOps.editEvent = function (context, op) {
	var f = context.functions;
	var root = f ? f.root : null;
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var pick = mtoPickEvent(mtoEvents(t.track), op.event, "event");
	if (pick.error) return pick;
	var ev = pick.event;
	var before = mtoEventInfo(ev, pick.number);
	var done = [];
	f.executeImmediately = true;
	if (typeof op.to === "number") {
		var pos = mtoIn(context, op.to, ev.timeFormat);
		if (pos === null || !mtoFn(f, "moveEvent")) { f.executeImmediately = false; return { error: "cannot move to " + op.to }; }
		f.moveEvent(ev, pos);
		done.push("move");
	}
	var audio = null;
	var wantsAudio = typeof op.gainDb === "number" || typeof op.addGainDb === "number" || typeof op.fadeIn === "number" || typeof op.fadeOut === "number";
	if (wantsAudio) {
		audio = mtoFn(root, "createFunctions") ? root.createFunctions("AudioFunctions") : null;
		if (!ev.volumeCurve || !mtoFn(audio, "modifyVolume")) { f.executeImmediately = false; return { error: "gain and fades are for audio events" }; }
		audio.executeImmediately = true;
		var delta = typeof op.addGainDb === "number" ? op.addGainDb : (typeof op.gainDb === "number" ? op.gainDb - (mtoLevelDb(ev) || 0) : 0);
		if (delta) { audio.modifyVolume(ev, delta); done.push("gain"); }
		if (typeof op.fadeIn === "number" && mtoFn(audio, "createFadeIn")) { audio.createFadeIn(ev, ev.volumeCurve.fadeInType || 0, Math.max(0, op.fadeIn), ev.volumeCurve.fadeInBend || 0); done.push("fadeIn"); }
		if (typeof op.fadeOut === "number" && mtoFn(audio, "createFadeOut")) { audio.createFadeOut(ev, ev.volumeCurve.fadeOutType || 0, Math.max(0, op.fadeOut), ev.volumeCurve.fadeOutBend || 0); done.push("fadeOut"); }
		audio.executeImmediately = false;
	}
	if (typeof op.toTrack === "string") {
		var dst = mtoTrack(context, op.toTrack);
		if (dst.error) { f.executeImmediately = false; return dst; }
		if (!mtoFn(f, "transferEvent")) { f.executeImmediately = false; return { error: "transferEvent is not available" }; }
		f.transferEvent(ev, dst.track);
		done.push("toTrack");
	}
	f.executeImmediately = false;
	return { track: op.track, before: before, after: mtoEventInfo(ev, pick.number), done: done };
};

// { track, event }: select just that event, so Edit/Duplicate, Copy and Paste act on it.
mtoOps.selectEvent = function (context, op) {
	var f = context.functions, e = context.editor;
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var pick = mtoPickEvent(mtoEvents(t.track), op.event, "event");
	if (pick.error) return pick;
	var sf = mtoFn(e, "createSelectFunctions") ? e.createSelectFunctions(f) : null;
	if (!mtoFn(sf, "select")) return { error: "selecting events is not available" };
	sf.selectExclusive = true;
	sf.select(pick.event);
	return { selected: mtoEventInfo(pick.event, pick.number) };
};

// Which of a track's events (time order) a filter picks: events is a list of
// numbers and names (a name must match exactly one event, so a repeated take
// name cannot delete more than was meant), and from/to (seconds) keep events
// that START in [from, to). Both given: an event must pass both. Returns
// { picked: [{ event, number }] } or { error }.
function mtoFilterEvents(list, op) {
	var hasList = op.events && typeof op.events.length === "number";
	var hasRange = typeof op.from === "number" || typeof op.to === "number";
	if (!hasList && !hasRange) return { error: "a filter is required: events (numbers or names) and/or from/to (seconds)" };
	var want = null;
	if (hasList) {
		if (!op.events.length) return { error: "events is empty" };
		want = {};
		for (var i = 0; i < op.events.length; i++) {
			var w = op.events[i];
			if (typeof w === "string") {
				var hits = [];
				for (var j = 0; j < list.length; j++) if (list[j].name === w) hits.push(j + 1);
				if (!hits.length) return { error: "no event named " + w };
				if (hits.length > 1) return { error: "event name " + w + " matches events " + hits.join(", ") + "; give the number" };
				want[hits[0]] = true;
			} else {
				var p = mtoPickEvent(list, w, "event");
				if (p.error) return p;
				want[p.number] = true;
			}
		}
	}
	var from = typeof op.from === "number" ? op.from : -Infinity;
	var to = typeof op.to === "number" ? op.to : Infinity;
	if (!(to > from)) return { error: "to must be after from" };
	var picked = [];
	for (var k = 0; k < list.length; k++) {
		var s = mtoEventStart(list[k]);
		if (want && !want[k + 1]) continue;
		if (s < from - 0.0005 || s >= to - 0.0005) continue;
		picked.push({ event: list[k], number: k + 1 });
	}
	if (!picked.length) return { error: "no event on the track matches the filter" };
	return { picked: picked };
}

// { track, events?: [number | name], from?, to? }: select exactly the events the
// filter picks (and nothing else), so Event/Mute Events, Edit/Delete, trims and
// splits act on those alone.
mtoOps.selectEvents = function (context, op) {
	var f = context.functions, e = context.editor;
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var r = mtoFilterEvents(mtoEvents(t.track), op);
	if (r.error) return r;
	var sf = mtoFn(e, "createSelectFunctions") ? e.createSelectFunctions(f) : null;
	if (!mtoFn(sf, "select")) return { error: "selecting events is not available" };
	var out = [];
	for (var i = 0; i < r.picked.length; i++) {
		sf.selectExclusive = i === 0;
		sf.select(r.picked[i].event);
		out.push(mtoEventInfo(r.picked[i].event, r.picked[i].number));
	}
	return { selected: out };
};

// { track, events?, from?, to?, gainDb? | addGainDb? }: event gain (AudioFunctions
// .modifyVolume, which adds dB) on every audio event the filter picks, or on all
// of the track's events without one. gainDb sets each event to that gain; addGainDb
// adds to whatever each has. One task, so one undo step. Instrument parts have no
// volume curve and are skipped (listed in skipped), not an error unless nothing is left.
mtoOps.gainEvents = function (context, op) {
	var f = context.functions;
	var root = f ? f.root : null;
	var setting = typeof op.gainDb === "number", adding = typeof op.addGainDb === "number";
	if (setting === adding) return { error: "give one of gainDb or addGainDb" };
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var list = mtoEvents(t.track);
	var filtered = (op.events && typeof op.events.length === "number") || typeof op.from === "number" || typeof op.to === "number";
	var picked;
	if (filtered) {
		var r = mtoFilterEvents(list, op);
		if (r.error) return r;
		picked = r.picked;
	} else {
		if (!list.length) return { error: "track " + op.track + " has no events" };
		picked = [];
		for (var i = 0; i < list.length; i++) picked.push({ event: list[i], number: i + 1 });
	}
	var audioPicked = [], skipped = [];
	for (var j = 0; j < picked.length; j++) {
		if (picked[j].event.volumeCurve) audioPicked.push(picked[j]);
		else skipped.push(picked[j].number);
	}
	if (!audioPicked.length) return { error: "gain is for audio events; none of the picked events is audio" };
	var audio = mtoFn(root, "createFunctions") ? root.createFunctions("AudioFunctions") : null;
	if (!mtoFn(audio, "modifyVolume")) return { error: "event gain is not available" };
	var changed = [];
	audio.executeImmediately = true;
	for (var k = 0; k < audioPicked.length; k++) {
		var ev = audioPicked[k].event, n = audioPicked[k].number;
		var before = mtoLevelDb(ev);
		var delta = adding ? op.addGainDb : op.gainDb - (before || 0);
		if (delta) audio.modifyVolume(ev, delta);
		changed.push({ number: n, name: typeof ev.name === "string" ? ev.name : "", beforeDb: before, afterDb: mtoLevelDb(ev) });
	}
	audio.executeImmediately = false;
	return { track: op.track, changed: changed, skipped: skipped };
};

// ---- fades and crossfades (so-qh6.6) -------------------------------------------------
//
// From Studio One's own scripts (5.5.2): the Create Crossfades task calls
// AudioFunctions.createCrossFade(left, right) for each event that overlaps the next
// one, once per left event; the toolset calls createCrossFades([left, right],
// lengthSeconds) (0.010 there); Glue calls createFadeOut(event, type, length, bend)
// with the values from event.volumeCurve (fadeInType, fadeInLength, fadeInBend and
// the fadeOut ones). A crossfade is the left event's fade-out over the right
// event's fade-in, so removing one sets both lengths to 0.

function mtoEventEnd(ev) { return ev && ev.endTime && typeof ev.endTime.seconds === "number" ? ev.endTime.seconds : 0; }

// Picked by the filter, or every event on the track without one: [{ event, number }].
function mtoPickOrAll(list, op, trackName) {
	var filtered = (op.events && typeof op.events.length === "number") || typeof op.from === "number" || typeof op.to === "number";
	if (filtered) return mtoFilterEvents(list, op);
	if (!list.length) return { error: "track " + trackName + " has no events" };
	var picked = [];
	for (var i = 0; i < list.length; i++) picked.push({ event: list[i], number: i + 1 });
	return { picked: picked };
}

function mtoFadeInfo(ev, number) {
	var vc = ev.volumeCurve;
	var out = { number: number, name: typeof ev.name === "string" ? ev.name : "", start: mtoSeconds(ev.startTime), end: mtoSeconds(ev.endTime) };
	if (!vc) return out;
	out.fadeIn = mtoRound(vc.fadeInLength);
	out.fadeInType = typeof vc.fadeInType === "number" ? vc.fadeInType : null;
	out.fadeInBend = typeof vc.fadeInBend === "number" ? mtoRound(vc.fadeInBend) : null;
	out.fadeOut = mtoRound(vc.fadeOutLength);
	out.fadeOutType = typeof vc.fadeOutType === "number" ? vc.fadeOutType : null;
	out.fadeOutBend = typeof vc.fadeOutBend === "number" ? mtoRound(vc.fadeOutBend) : null;
	return out;
}

// Audio events among the picked ones, and the numbers of the others.
function mtoSplitAudio(picked) {
	var audio = [], skipped = [];
	for (var i = 0; i < picked.length; i++) {
		if (picked[i].event.volumeCurve) audio.push(picked[i]);
		else skipped.push(picked[i].number);
	}
	return { audio: audio, skipped: skipped };
}

// Each audio event paired with the first later-starting one that begins inside it
// (one partner per left event, as Studio One's own task does). Picked is in time order.
function mtoOverlaps(picked) {
	var pairs = [];
	for (var i = 0; i < picked.length; i++) {
		var a = picked[i].event, as = mtoEventStart(a), ae = mtoEventEnd(a);
		for (var j = i + 1; j < picked.length; j++) {
			var bs = mtoEventStart(picked[j].event);
			if (bs > as + 0.0005 && bs < ae - 0.0005) { pairs.push({ left: picked[i], right: picked[j], overlap: mtoRound(ae - bs) }); break; }
		}
	}
	return pairs;
}

function mtoPairInfo(p) {
	var l = p.left.event.volumeCurve, r = p.right.event.volumeCurve;
	var fo = l ? mtoRound(l.fadeOutLength) : null, fi = r ? mtoRound(r.fadeInLength) : null;
	return { left: p.left.number, right: p.right.number, overlap: p.overlap, leftFadeOut: fo, rightFadeIn: fi, crossfaded: !!(fo && fi) };
}

function mtoAudioFunctions(context, need) {
	var root = context.functions ? context.functions.root : null;
	var audio = mtoFn(root, "createFunctions") ? root.createFunctions("AudioFunctions") : null;
	for (var i = 0; i < need.length; i++) if (!mtoFn(audio, need[i])) return null;
	return audio;
}

// { track, events?, from?, to? }: fade lengths and shapes of the picked (or all)
// events, and which audio events overlap and whether that overlap is crossfaded.
mtoOps.fades = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var r = mtoPickOrAll(mtoEvents(t.track), op, op.track);
	if (r.error) return r;
	var s = mtoSplitAudio(r.picked), events = [], overlaps = [];
	for (var i = 0; i < s.audio.length; i++) events.push(mtoFadeInfo(s.audio[i].event, s.audio[i].number));
	var pairs = mtoOverlaps(s.audio);
	for (var k = 0; k < pairs.length; k++) overlaps.push(mtoPairInfo(pairs[k]));
	return { track: op.track, events: events, overlaps: overlaps, skipped: s.skipped };
};

// { track, events?, from?, to?, length?, type?, bend?, remove? }: crossfade every
// overlapping pair of picked audio events: with length (seconds) through
// createCrossFades([left, right], length), without it through createCrossFade(left,
// right), which fits the overlap. type/bend then reshape both sides. remove sets
// both fades of each pair to 0. One task, so one undo step.
mtoOps.crossfade = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var r = mtoPickOrAll(mtoEvents(t.track), op, op.track);
	if (r.error) return r;
	var s = mtoSplitAudio(r.picked);
	var pairs = mtoOverlaps(s.audio);
	if (!pairs.length) return { error: "no two picked audio events overlap (a crossfade needs the right event to start inside the left one)" };
	var withLength = typeof op.length === "number";
	if (withLength && !(op.length > 0)) return { error: "length must be more than 0 seconds" };
	var reshape = typeof op.type === "number" || typeof op.bend === "number";
	var need = ["createFadeIn", "createFadeOut"];
	if (!op.remove) need.push(withLength ? "createCrossFades" : "createCrossFade");
	var audio = mtoAudioFunctions(context, need);
	if (!audio) return { error: "crossfades are not available here" };
	audio.executeImmediately = true;
	for (var i = 0; i < pairs.length; i++) {
		var a = pairs[i].left.event, b = pairs[i].right.event;
		var av = a.volumeCurve, bv = b.volumeCurve;
		if (op.remove) {
			audio.createFadeOut(a, av.fadeOutType || 0, 0, av.fadeOutBend || 0);
			audio.createFadeIn(b, bv.fadeInType || 0, 0, bv.fadeInBend || 0);
			continue;
		}
		if (withLength) audio.createCrossFades([a, b], op.length);
		else audio.createCrossFade(a, b);
		if (reshape) {
			// Read the curves again: the crossfade has just set their lengths.
			var an = a.volumeCurve || av, bn = b.volumeCurve || bv;
			audio.createFadeOut(a, typeof op.type === "number" ? op.type : an.fadeOutType || 0, an.fadeOutLength || 0, typeof op.bend === "number" ? op.bend : an.fadeOutBend || 0);
			audio.createFadeIn(b, typeof op.type === "number" ? op.type : bn.fadeInType || 0, bn.fadeInLength || 0, typeof op.bend === "number" ? op.bend : bn.fadeInBend || 0);
		}
	}
	audio.executeImmediately = false;
	var out = [];
	for (var k = 0; k < pairs.length; k++) out.push(mtoPairInfo(pairs[k]));
	return { track: op.track, pairs: out, skipped: s.skipped };
};

// { track, events?, from?, to?, fadeIn?, fadeOut?, type?, bend? }: fade in and/or
// out (seconds) on every picked audio event; type/bend alone reshape the fades
// they have. One task, so one undo step. Instrument parts are skipped.
mtoOps.fadeEvents = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	var fin = typeof op.fadeIn === "number", fout = typeof op.fadeOut === "number";
	var reshape = typeof op.type === "number" || typeof op.bend === "number";
	if (!fin && !fout && !reshape) return { error: "give fadeIn, fadeOut (seconds), type or bend" };
	if ((fin && op.fadeIn < 0) || (fout && op.fadeOut < 0)) return { error: "fade lengths are seconds >= 0" };
	var r = mtoPickOrAll(mtoEvents(t.track), op, op.track);
	if (r.error) return r;
	var s = mtoSplitAudio(r.picked);
	if (!s.audio.length) return { error: "fades are for audio events; none of the picked events is audio" };
	var audio = mtoAudioFunctions(context, ["createFadeIn", "createFadeOut"]);
	if (!audio) return { error: "fades are not available here" };
	var changed = [];
	audio.executeImmediately = true;
	for (var i = 0; i < s.audio.length; i++) {
		var ev = s.audio[i].event, vc = ev.volumeCurve;
		var before = mtoFadeInfo(ev, s.audio[i].number);
		if (fin || reshape) audio.createFadeIn(ev, typeof op.type === "number" ? op.type : vc.fadeInType || 0, fin ? op.fadeIn : vc.fadeInLength || 0, typeof op.bend === "number" ? op.bend : vc.fadeInBend || 0);
		if (fout || reshape) audio.createFadeOut(ev, typeof op.type === "number" ? op.type : vc.fadeOutType || 0, fout ? op.fadeOut : vc.fadeOutLength || 0, typeof op.bend === "number" ? op.bend : vc.fadeOutBend || 0);
		changed.push({ before: before, after: mtoFadeInfo(ev, s.audio[i].number) });
	}
	audio.executeImmediately = false;
	return { track: op.track, changed: changed, skipped: s.skipped };
};

// ---- shared copies (so-qh6.11) -------------------------------------------------------
//
// Seen on 5.5.2 (so-qh6.1): after Edit/Duplicate Shared, the two parts' ev.clip
// was the same object; after a plain Duplicate it was not. Audio events cut from
// one recording (split, or the same file placed twice) may share a clip too.

// { track? }: groups of two or more events that share one clip, across every
// track, or only the groups with an event on track.
mtoOps.sharedCopies = function (context, op) {
	var all = mtoAllTracks(context), seen = [], groups = [];
	var only = typeof op.track === "string" ? op.track : null;
	if (only) { var t = mtoTrack(context, only); if (t.error) return t; }
	for (var i = 0; i < all.length; i++) {
		var tr = all[i];
		if (!tr.mediaType) continue;
		var list = mtoEvents(tr);
		for (var j = 0; j < list.length; j++) {
			var clip = list[j].clip;
			if (!clip) continue;
			var at = -1;
			for (var k = 0; k < seen.length; k++) if (seen[k] === clip) { at = k; break; }
			if (at < 0) { seen.push(clip); groups.push([]); at = seen.length - 1; }
			var info = mtoEventInfo(list[j], j + 1);
			groups[at].push({ track: String(tr.name), number: info.number, name: info.name, start: info.start, end: info.end, kind: tr.mediaType === "Music" ? "instrument" : "audio" });
		}
	}
	var out = [];
	for (var g = 0; g < groups.length; g++) {
		if (groups[g].length < 2) continue;
		var mine = !only;
		for (var m = 0; m < groups[g].length && !mine; m++) if (groups[g][m].track === only) mine = true;
		if (mine) out.push({ kind: groups[g][0].kind, events: groups[g] });
	}
	return { groups: out };
};

// { track }: make it the focus track, where Edit/Paste puts the clipboard (the
// track selection alone does not: pasting then made a new track).
mtoOps.focusTrack = function (context, op) {
	var t = mtoTrack(context, op.track);
	if (t.error) return t;
	if (!context.editor || !mtoFn(context.editor, "setFocusItem")) return { error: "the editor cannot focus a track" };
	context.editor.setFocusItem(t.track);
	return { focused: op.track };
};

// ---- arranger sections --------------------------------------------------------------

function mtoArranger(context) {
	var m = context.editor ? context.editor.model : null;
	var arr = m ? m.arranger : null;
	var track = mtoFn(arr, "getArrangerTrack") ? arr.getArrangerTrack() : null;
	return track ? { arranger: arr, track: track } : { error: "the arranger track is not available" };
}

function mtoSectionInfo(ev, number) {
	var start = mtoSeconds(ev.startTime), end = mtoSeconds(ev.endTime);
	return { number: number, name: typeof ev.name === "string" ? ev.name : "", start: start, end: end, length: start !== null && end !== null ? mtoRound(end - start) : null };
}

mtoOps.sections = function (context) {
	var a = mtoArranger(context);
	if (a.error) return a;
	var list = mtoEvents(a.track), out = [];
	for (var i = 0; i < list.length; i++) out.push(mtoSectionInfo(list[i], i + 1));
	return { sections: out };
};

// { start, end, name } in seconds. The new section shows up after the task returns.
mtoOps.addSection = function (context, op) {
	var f = context.functions;
	var a = mtoArranger(context);
	if (a.error) return a;
	var s = mtoTime(context, op.start), e = mtoTime(context, op.end);
	if (!s || !e || !(op.end > op.start)) return { error: "addSection needs start < end (seconds)" };
	if (!mtoFn(a.arranger, "addArrangerEvent")) return { error: "addArrangerEvent is not available" };
	f.executeImmediately = true;
	var ev = a.arranger.addArrangerEvent(a.track, s, e);
	if (ev && typeof op.name === "string" && op.name && mtoFn(f, "renameEvent")) f.renameEvent(ev, op.name);
	f.executeImmediately = false;
	if (!ev) return { error: "Studio One did not add the section" };
	return { added: typeof ev.name === "string" ? ev.name : "", start: op.start, end: op.end };
};

// { section (number or name), name?, start?, end? } (seconds; start moves, end resizes), or remove.
mtoOps.editSection = function (context, op) {
	var f = context.functions;
	var a = mtoArranger(context);
	if (a.error) return a;
	var pick = mtoPickEvent(mtoEvents(a.track), op.section, "section");
	if (pick.error) return pick;
	var ev = pick.event;
	var before = mtoSectionInfo(ev, pick.number);
	f.executeImmediately = true;
	if (op.remove) {
		var gone = mtoFn(f, "removeEvent") ? f.removeEvent(ev) : 0;
		f.executeImmediately = false;
		return gone ? { removed: before } : { error: "Studio One did not remove the section" };
	}
	if (typeof op.name === "string" && op.name && mtoFn(f, "renameEvent")) f.renameEvent(ev, op.name);
	if (typeof op.end === "number" && mtoFn(f, "resizeEvent")) {
		var endAt = mtoIn(context, op.end, ev.timeFormat);
		if (endAt === null || endAt <= ev.start) { f.executeImmediately = false; return { error: "end must be after the section's start" }; }
		f.resizeEvent(ev, ev.start, ev.offset, endAt - ev.start);
	}
	if (typeof op.start === "number" && mtoFn(f, "moveEvent")) {
		var startAt = mtoIn(context, op.start, ev.timeFormat);
		if (startAt === null) { f.executeImmediately = false; return { error: "cannot move to " + op.start }; }
		f.moveEvent(ev, startAt);
	}
	f.executeImmediately = false;
	return { before: before, after: mtoSectionInfo(ev, pick.number) };
};

// { section }: select just that section. Edit/Copy then takes the section with
// everything under it on every track, and Edit/Paste inserts it at the playhead
// (checked on 5.5.2); Edit/Delete and Cut take only the section itself.
mtoOps.selectSection = function (context, op) {
	var f = context.functions, e = context.editor;
	var a = mtoArranger(context);
	if (a.error) return a;
	var pick = mtoPickEvent(mtoEvents(a.track), op.section, "section");
	if (pick.error) return pick;
	var sf = mtoFn(e, "createSelectFunctions") ? e.createSelectFunctions(f) : null;
	if (!mtoFn(sf, "select")) return { error: "selecting sections is not available" };
	sf.selectExclusive = true;
	sf.select(pick.event);
	return { selected: mtoSectionInfo(pick.event, pick.number) };
};

// ---- markers and time signatures ----------------------------------------------------

function mtoMarkerInfo(ev, number) {
	var kinds = { 0: "marker", 2: "start", 3: "end" };
	return { number: number, name: typeof ev.name === "string" ? ev.name : "", seconds: mtoSeconds(ev.startTime), kind: kinds[ev.markerType] || "marker" };
}

mtoOps.markers = function (context) {
	var mt = mtoGlobalTrack(context, "Marker Track");
	if (!mt) return { error: "the marker track is not available" };
	var list = mtoEvents(mt), out = [];
	for (var i = 0; i < list.length; i++) out.push(mtoMarkerInfo(list[i], i + 1));
	return { markers: out };
};

// { marker: number (as live_markers numbers them) or name, name }
mtoOps.renameMarker = function (context, op) {
	var f = context.functions;
	var mt = mtoGlobalTrack(context, "Marker Track");
	if (!mt) return { error: "the marker track is not available" };
	var pick = mtoPickEvent(mtoEvents(mt), op.marker, "marker");
	if (pick.error) return pick;
	if (typeof op.name !== "string" || !op.name) return { error: "renameMarker needs name" };
	if (!mtoFn(f, "renameEvent")) return { error: "renameEvent is not available" };
	var before = mtoMarkerInfo(pick.event, pick.number);
	f.renameEvent(pick.event, op.name);
	return { before: before, name: op.name };
};

// { at: [seconds] }: the time signature in effect at each position.
mtoOps.signatures = function (context, op) {
	var mt = mtoGlobalTrack(context, "Marker Track");
	var first = mt ? mtoEvents(mt)[0] : null;
	var tc = first ? first.timeContext : null;
	if (!mtoFn(tc, "getTimeSignature")) return { error: "the time signature map is not available" };
	var at = op.at && typeof op.at.length === "number" ? op.at : [0];
	var out = [];
	for (var i = 0; i < at.length; i++) {
		var t = mtoTime(context, at[i]);
		var sig = t ? tc.getTimeSignature(t.musical) : null;
		out.push({ seconds: at[i], beat: t ? mtoRound(t.musical) : null, numerator: sig ? sig.numerator : null, denominator: sig ? sig.denominator : null });
	}
	return { signatures: out };
};
