// studio-one-mcp edit task ("Musical Functions/MCP Edit").
//
// Studio One hands an edit task the notes of the selected parts (context.iterator)
// and the editing functions its own Musical Functions use (context.functions).
// The bridge writes the operations to mailbox/edit-request.json, selects a
// track's parts, runs this task's command, and reads mailbox/edit-result.json.
// prepareEdit asks for no dialog, so none opens.
//
// Times are numbers in the notes' own time format (quarter-note beats, as
// note.startTime.time reads). Nothing here may throw or call an unchecked host
// member: in Studio One that pops a modal Scripting Error dialog.
include_file("McpEditConfig.js");

function mcpUrl(name) {
	return Host.Url(McpEditConfig.mailbox + name);
}

function mcpRead(name) {
	if (!Host.IO.File(mcpUrl(name)).exists()) return null;
	var f = Host.IO.openTextFile(mcpUrl(name), "utf-8");
	if (!f) return null;
	var text = f.readLine();
	f.close();
	if (typeof text !== "string" || !text) return null;
	var value = null;
	try { value = JSON.parse(text.replace(/^﻿/, "")); } catch (_) { value = null; }
	return value;
}

function mcpWrite(name, value) {
	var f = Host.IO.createTextFile(mcpUrl(name), "utf-8");
	if (!f) return;
	f.writeString(JSON.stringify(value) + "\n");
	f.close();
}

function mcpHas(obj, key) {
	return !!obj && typeof obj[key] === "function";
}

function mcpClamp(v, lo, hi) {
	return Math.max(lo, Math.min(hi, v));
}

function mcpStart(note) {
	return note.startTime && typeof note.startTime.time === "number" ? note.startTime.time : null;
}

function mcpLength(note) {
	var s = mcpStart(note);
	return s !== null && note.endTime && typeof note.endTime.time === "number" ? note.endTime.time - s : null;
}

// filter: { pitch, pitches: [], from, to } (beats; from inclusive, to exclusive)
function mcpMatch(note, filter) {
	if (!filter) return true;
	if (typeof filter.pitch === "number" && note.pitch !== filter.pitch) return false;
	if (filter.pitches && filter.pitches.indexOf && filter.pitches.indexOf(note.pitch) < 0) return false;
	var s = mcpStart(note);
	if (typeof filter.from === "number" && (s === null || s < filter.from - 1e-6)) return false;
	if (typeof filter.to === "number" && (s === null || s >= filter.to - 1e-6)) return false;
	return true;
}

// ---- musical functions (humanize, legato, scale) ----------------------------
// The behaviour follows Studio One's own Musical Functions (Humanize, Length in
// its Legato / Overlap Correction modes, Apply Scale), which are scripts built
// from the same editing functions this task holds. Rewritten here against the
// notes' beat times; no host scale or dialog is needed.

// Park-Miller generator: deterministic for a seed, no Math.imul (older engines).
function mcpRandom(seed) {
	var s = Math.floor(Math.abs(seed)) % 2147483647;
	if (s === 0) s = 1;
	return function () {
		s = (s * 16807) % 2147483647;
		return (s - 1) / 2147483646;
	};
}

function mcpNear(x, y) {
	return Math.abs(x - y) < 1e-6;
}

// One note's humanize offsets: { timing, velocity, length } in beats / 1..127.
// As Studio One's Humanize: notes on a quarter lean early and louder, notes on
// an eighth late and softer, everything else gets half the effect.
function mcpHumanizeOffsets(start, amounts, rnd) {
	var velo = 0.5 - rnd();
	var jit = 0.5 - rnd();
	if (start !== null && mcpNear(start, Math.round(start))) {
		velo += rnd() / 3;
		jit -= rnd() / 3;
	} else if (start !== null && mcpNear(start * 2, Math.round(start * 2))) {
		velo -= rnd() / 3;
		jit += rnd() / 3;
	} else {
		jit = 0.5 * jit;
		velo = 0.5 * velo;
	}
	jit = jit * 0.6 + 0.5; // -5/6..5/6 to 0..1
	velo = velo * 0.6 + 0.5;
	var len = rnd() * 2 - 1;
	return {
		timing: (jit * 2 - 1) * amounts.timing,
		velocity: (velo * 2 - 1) * amounts.velocity,
		length: len * amounts.length,
	};
}

// Lengths that make notes legato, as Studio One's Length dialog modes:
// "legato" (4) only lengthens, "overlapCorrection" (5) only shortens notes that
// run past the next start, "both" (6) does either. Notes starting within a
// sixteenth of each other (and closer than half their average length) are one
// chord and end together. items: [{ note, region, start, length, pitch }].
// Returns [{ note, length }] for the notes to resize.
function mcpLegatoLengths(items, overlap, mode) {
	var out = [];
	var groups = [];
	for (var i = 0; i < items.length; i++) {
		var g = null;
		for (var j = 0; j < groups.length; j++) if (groups[j].region === items[i].region) g = groups[j];
		if (!g) { g = { region: items[i].region, notes: [] }; groups.push(g); }
		g.notes.push(items[i]);
	}
	for (var gi = 0; gi < groups.length; gi++) {
		var notes = groups[gi].notes;
		notes.sort(function (a, b) { return a.start - b.start || a.pitch - b.pitch; });
		var chord = [];
		var avg = 0;
		for (var k = 0; k < notes.length; k++) {
			var e1 = notes[k];
			var next = k + 1 < notes.length ? notes[k + 1] : null;
			var start2 = next ? next.start : e1.start + e1.length;
			avg = (avg * chord.length + e1.length) / (chord.length + 1);
			chord.push(e1);
			var sameChord = false;
			if (next) {
				var diff = Math.abs(e1.start - start2);
				sameChord = diff < 0.25 && avg > diff * 2;
			}
			if (sameChord) continue;
			var e = chord.shift();
			while (e) {
				var nl = start2 - e.start + overlap;
				for (var c = 0; c < chord.length; c++) {
					// a pitch repeated within the chord ends where it starts again
					if (chord[c].pitch === e.pitch) { nl = chord[c].start - e.start + overlap; break; }
				}
				var allow = true;
				if (mode === "legato") allow = nl > e.length;
				else if (mode === "overlapCorrection") allow = e.start + e.length > start2 + overlap;
				if (allow && nl > 0 && !mcpNear(nl, e.length)) out.push({ note: e.note, length: nl });
				e = chord.shift();
			}
		}
	}
	return out;
}

// A scale as a contains(pitchClass) test: the op's pitchClasses, else the
// editor's scale (what Studio One's Apply Scale uses), else null.
function mcpScale(context, op) {
	if (op.pitchClasses && typeof op.pitchClasses.length === "number") {
		var set = {};
		var any = false;
		for (var i = 0; i < op.pitchClasses.length; i++) {
			var pc = op.pitchClasses[i];
			if (typeof pc === "number") { set[((Math.round(pc) % 12) + 12) % 12] = true; any = true; }
		}
		return any ? { source: "pitchClasses", contains: function (p) { return !!set[p]; } } : null;
	}
	var ms = context.musicalScale;
	if (!ms && context.editor && context.editor.model) ms = context.editor.model.musicalScale;
	if (!mcpHas(ms, "contains")) return null;
	var found = false;
	for (var p = 0; p < 12; p++) if (ms.contains(p)) found = true;
	return found ? { source: "editor", contains: function (q) { return !!ms.contains(q); } } : null;
}

function mcpInScale(scale, pitch) {
	return scale.contains(((pitch % 12) + 12) % 12);
}

// Next scale tone strictly below (down) or above a pitch.
function mcpSnapStep(pitch, down, scale) {
	var p = pitch;
	for (var i = 0; i < 12; i++) {
		p = down ? p - 1 : p + 1;
		if (mcpInScale(scale, p)) return p;
	}
	return pitch;
}

// Nearest scale tone; on a tie the lower one, as Studio One's snapPitchNearest.
function mcpSnapNearest(pitch, scale) {
	if (mcpInScale(scale, pitch)) return pitch;
	if (pitch <= 0) return mcpSnapStep(pitch, false, scale);
	if (pitch >= 127) return mcpSnapStep(pitch, true, scale);
	for (var d = 1; d < 12; d++) {
		if (mcpInScale(scale, pitch - d)) return pitch - d;
		if (mcpInScale(scale, pitch + d)) return pitch + d;
	}
	return pitch;
}

// New pitches for notes in time order: [{ note, pitch }] (only notes that move).
// direction nearest|up|down. smart: as Studio One's intelligent Apply Scale, try
// not to collapse two neighbouring notes of different pitch onto one tone.
function mcpScalePitches(items, scale, direction, smart) {
	var out = [];
	var prevPitch = null;
	var prevOriginal = null;
	for (var i = 0; i < items.length; i++) {
		var cur = items[i];
		var next = i + 1 < items.length ? items[i + 1] : null;
		if (mcpInScale(scale, cur.pitch)) {
			prevPitch = cur.pitch;
		} else {
			var snapped = direction === "up" ? mcpSnapStep(cur.pitch, false, scale)
				: direction === "down" ? mcpSnapStep(cur.pitch, true, scale)
				: mcpSnapNearest(cur.pitch, scale);
			if (smart) {
				var down = snapped < cur.pitch;
				if (prevPitch !== null && prevOriginal === cur.pitch) snapped = prevPitch;
				else if (prevPitch !== null && prevPitch === snapped) snapped = mcpSnapStep(cur.pitch, !down, scale);
				else if (next && mcpInScale(scale, next.pitch) && next.pitch === snapped) snapped = mcpSnapStep(cur.pitch, !down, scale);
			}
			if (snapped >= 0 && snapped <= 127 && snapped !== cur.pitch) out.push({ note: cur.note, pitch: snapped });
			prevPitch = snapped;
		}
		prevOriginal = cur.pitch;
	}
	return out;
}

function mcpItems(notes) {
	var items = [];
	for (var i = 0; i < notes.length; i++) {
		var s = mcpStart(notes[i]);
		var l = mcpLength(notes[i]);
		if (s === null || l === null) continue;
		items.push({ note: notes[i], region: notes[i].region || null, start: s, length: l, pitch: notes[i].pitch });
	}
	return items;
}

function mcpApply(context, ops) {
	var fns = context.functions;
	var notes = [];
	var it = context.iterator;
	while (it && mcpHas(it, "done") && !it.done()) {
		var n = it.next();
		if (!n) break;
		notes.push(n);
	}
	var applied = [];
	var errors = [];
	if (!fns) return { applied: applied, errors: ["no editing functions"], notesBefore: notes.length };
	for (var i = 0; i < ops.length; i++) {
		var op = ops[i] || {};
		var count = 0;
		var extra = null;
		var hit = [];
		for (var k = 0; k < notes.length; k++) if (mcpMatch(notes[k], op.filter)) hit.push(notes[k]);
		switch (op.op) {
			case "transpose":
				if (typeof op.semitones !== "number" || !mcpHas(fns, "modifyPitch")) { errors.push("transpose needs semitones"); break; }
				for (var a = 0; a < hit.length; a++) { fns.modifyPitch(hit[a], mcpClamp(hit[a].pitch + op.semitones, 0, 127)); count++; }
				break;
			case "velocity":
				if (!mcpHas(fns, "modifyVelocity")) { errors.push("velocity not available"); break; }
				for (var b = 0; b < hit.length; b++) {
					var v = typeof op.set === "number" ? op.set : (typeof op.add === "number" ? Math.round(hit[b].velocity * 127) + op.add : null);
					if (v === null) { errors.push("velocity needs set or add"); break; }
					fns.modifyVelocity(hit[b], mcpClamp(v, 1, 127) / 127);
					count++;
				}
				break;
			case "move":
				if (typeof op.beats !== "number" || !mcpHas(fns, "moveEvent")) { errors.push("move needs beats"); break; }
				for (var c = 0; c < hit.length; c++) { var s0 = mcpStart(hit[c]); if (s0 === null) continue; fns.moveEvent(hit[c], Math.max(0, s0 + op.beats)); count++; }
				break;
			case "length":
				if (!mcpHas(fns, "resizeEvent")) { errors.push("length not available"); break; }
				for (var d = 0; d < hit.length; d++) {
					var len = mcpLength(hit[d]);
					var nl = typeof op.set === "number" ? op.set
						: typeof op.scale === "number" && len !== null ? len * op.scale
						: typeof op.add === "number" && len !== null ? len + op.add : null;
					if (nl === null || nl <= 0) { errors.push("length needs set, scale or add (result > 0)"); break; }
					fns.resizeEvent(hit[d], nl);
					count++;
				}
				break;
			case "quantize":
				// grid in beats (the server turns "1/16" into 0.25); strength 0..1.
				if (typeof op.grid !== "number" || op.grid <= 0 || !mcpHas(fns, "moveEvent")) { errors.push("quantize needs grid (beats > 0)"); break; }
				var strength = typeof op.strength === "number" ? mcpClamp(op.strength, 0, 1) : 1;
				for (var q = 0; q < hit.length; q++) {
					var sq = mcpStart(hit[q]);
					if (sq === null) continue;
					var target = Math.round(sq / op.grid) * op.grid;
					if (Math.abs(target - sq) < 1e-9) continue;
					fns.moveEvent(hit[q], sq + (target - sq) * strength);
					count++;
				}
				break;
			case "delete":
				if (!op.filter) { errors.push("delete needs a filter (refusing to delete every note)"); break; }
				if (!mcpHas(fns, "deleteEvent")) { errors.push("delete not available"); break; }
				for (var e = 0; e < hit.length; e++) { fns.deleteEvent(hit[e]); count++; }
				break;
			case "add":
				var region = notes.length && notes[0].region ? notes[0].region : context.activeRegion;
				if (!region || !mcpHas(fns, "createEvent") || !mcpHas(fns, "insertEvent")) { errors.push("add: no part to add to"); break; }
				var list = op.notes && op.notes.length ? op.notes : [];
				fns.executeImmediately = true;
				for (var f = 0; f < list.length; f++) {
					var spec = list[f];
					if (typeof spec.pitch !== "number" || typeof spec.beat !== "number" || typeof spec.length !== "number" || spec.length <= 0) { errors.push("add: each note needs pitch, beat, length"); continue; }
					var note = fns.createEvent("Note");
					if (!note) { errors.push("add: could not create a note"); break; }
					fns.insertEvent(region, note);
					fns.modifyPitch(note, mcpClamp(spec.pitch, 0, 127));
					fns.modifyVelocity(note, mcpClamp(typeof spec.velocity === "number" ? spec.velocity : 100, 1, 127) / 127);
					if (mcpHas(fns, "freezeVelocity")) fns.freezeVelocity(note);
					fns.resizeEvent(note, spec.length);
					fns.moveEvent(note, spec.beat);
					count++;
				}
				break;
			case "fixedLength":
				if (typeof op.length !== "number" || op.length <= 0 || !mcpHas(fns, "resizeEvent")) { errors.push("fixedLength needs length (beats > 0)"); break; }
				for (var fl = 0; fl < hit.length; fl++) {
					var cur = mcpLength(hit[fl]);
					if (cur !== null && mcpNear(cur, op.length)) continue;
					fns.resizeEvent(hit[fl], op.length);
					count++;
				}
				break;
			case "humanize":
				if (!mcpHas(fns, "moveEvent") || !mcpHas(fns, "modifyVelocity") || !mcpHas(fns, "resizeEvent")) { errors.push("humanize not available"); break; }
				var given = typeof op.timing === "number" || typeof op.velocity === "number" || typeof op.length === "number";
				// Studio One's defaults when nothing is given: start +-1/64 note, velocity +-15%.
				var amounts = {
					timing: Math.abs(typeof op.timing === "number" ? op.timing : (given ? 0 : 0.0625)),
					velocity: Math.abs(typeof op.velocity === "number" ? op.velocity : (given ? 0 : 19)),
					length: Math.abs(typeof op.length === "number" ? op.length : 0),
				};
				var seed = typeof op.seed === "number" ? op.seed : Math.floor(Math.random() * 2147483646) + 1;
				var rnd = mcpRandom(seed);
				for (var h = 0; h < hit.length; h++) {
					var hs = mcpStart(hit[h]);
					var hl = mcpLength(hit[h]);
					var off = mcpHumanizeOffsets(hs, amounts, rnd);
					var changed = false;
					if (amounts.timing && hs !== null && Math.abs(off.timing) > 1e-9) { fns.moveEvent(hit[h], Math.max(0, hs + off.timing)); changed = true; }
					if (amounts.length && hl !== null && Math.abs(off.length) > 1e-9) { fns.resizeEvent(hit[h], Math.max(1 / 128, hl + off.length)); changed = true; }
					if (amounts.velocity) {
						var hv = mcpClamp(Math.round(hit[h].velocity * 127 + off.velocity), 1, 127);
						if (hv !== Math.round(hit[h].velocity * 127)) { fns.modifyVelocity(hit[h], hv / 127); changed = true; }
					}
					if (changed) count++;
				}
				extra = { seed: seed };
				break;
			case "legato":
				var lmode = op.mode === undefined ? "legato" : op.mode;
				if (lmode !== "legato" && lmode !== "overlapCorrection" && lmode !== "both") { errors.push("legato mode must be legato, overlapCorrection or both"); break; }
				if (!mcpHas(fns, "resizeEvent")) { errors.push("legato not available"); break; }
				var lens = mcpLegatoLengths(mcpItems(hit), typeof op.overlap === "number" ? op.overlap : 0, lmode);
				for (var lg = 0; lg < lens.length; lg++) { fns.resizeEvent(lens[lg].note, lens[lg].length); count++; }
				break;
			case "scale":
				if (!mcpHas(fns, "modifyPitch")) { errors.push("scale not available"); break; }
				var dir = op.direction === undefined ? "nearest" : op.direction;
				if (dir !== "nearest" && dir !== "up" && dir !== "down") { errors.push("scale direction must be nearest, up or down"); break; }
				var sc = mcpScale(context, op);
				if (!sc) { errors.push("scale: no scale to snap to (give root and scaleType, or set the song's key)"); break; }
				var sitems = mcpItems(hit);
				sitems.sort(function (a, b) { return a.start - b.start || a.pitch - b.pitch; });
				var moves = mcpScalePitches(sitems, sc, dir, !!op.smart);
				for (var sp = 0; sp < moves.length; sp++) { fns.modifyPitch(moves[sp].note, moves[sp].pitch); count++; }
				extra = { scale: sc.source };
				break;
			default:
				errors.push("unknown op " + op.op);
		}
		var entry = { op: op.op, notes: count };
		if (extra) for (var x in extra) entry[x] = extra[x];
		applied.push(entry);
	}
	return { applied: applied, errors: errors, notesBefore: notes.length };
}

function McpEditTask() {
	this.interfaces = [Host.Interfaces.IEditTask];

	this.prepareEdit = function (context) {
		return Host.Results.kResultOk;
	};

	this.performEdit = function (context) {
		var req = mcpRead("edit-request.json");
		if (!req || !req.id || !req.ops || typeof req.ops.length !== "number") {
			mcpWrite("edit-result.json", { id: req && req.id ? req.id : null, error: "no edit request" });
			return Host.Results.kResultOk;
		}
		var r = mcpApply(context, req.ops);
		r.id = req.id;
		mcpWrite("edit-result.json", r);
		return Host.Results.kResultOk;
	};
}

function createMcpEdit() {
	return new McpEditTask();
}
