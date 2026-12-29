// live_tempo over a fake bridge with a tempo map (points: [{ at, bpm }]). As in
// Studio One 5.5.2 (so-21q6e), setTransport moves only the displayed position;
// the tempo parameter and Tempo/Insert use the real playhead, which Goto Loop
// Start moves, and Tempo/Insert without BPM adds nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempo } from '../src/tempo.js';

function bridge({ playing = false, insertWorks = true, seekWorks = true } = {}) {
  const points = [{ at: 0, bpm: 120 }];
  let pos = 1;
  let shown = 1;
  const loop = { start: 3, end: 7 };
  const time = (s) => ({ seconds: s, display: `bar@${s}` });
  const segment = () => points.filter((p) => p.at <= pos).at(-1);
  const transport = () => ({ playing, tempo: segment().bpm, position: time(shown), loopRange: { start: time(loop.start), end: time(loop.end) } });
  const call = async (op, args) => {
    if (op === 'song') return { transport: transport() };
    if (op === 'setTransport') {
      if (args.positionSeconds !== undefined) shown = args.positionSeconds;
      if (args.positionBars !== undefined) shown = (parseInt(args.positionBars, 10) - 1) * 2;
      if (args.tempo !== undefined) segment().bpm = args.tempo;
      return transport();
    }
    if (op === 'setLoop') return Object.assign(loop, args);
    if (op === 'command' && args.name === 'Goto Loop Start') {
      pos = shown = seekWorks ? loop.start : 0;
      return { executed: true };
    }
    if (op === 'command' && args.name === 'Insert') {
      const bpm = args.args?.[0] === 'BPM' ? args.args[1] : undefined;
      if (typeof bpm !== 'number') return { executed: true };
      if (!insertWorks) segment().bpm = bpm;
      else points.push({ at: pos, bpm });
      points.sort((a, b) => a.at - b.at);
      return { executed: true };
    }
    throw new Error(`unexpected ${op}`);
  };
  return { call, points, loop, pos: () => pos };
}

test('at: samples positions (seconds or bars) and puts the playhead back', async () => {
  const b = bridge();
  b.points.push({ at: 4, bpm: 90 });
  const r = await tempo(b.call, { action: 'at', at: [2, 6, '3.1.1.0'] });
  assert.deepEqual(r.tempo.map((x) => x.bpm), [120, 90, 90]);
  assert.equal(b.pos(), 1);
  assert.deepEqual((await tempo(b.call, { action: 'at' })).tempo.map((x) => [x.at, x.bpm]), [[1, 120]]);
});

test('insert adds a point at the position with its bpm; set changes the containing segment', async () => {
  const b = bridge();
  const r = await tempo(b.call, { action: 'insert', at: 4, bpm: 90 });
  assert.equal(r.inserted.bpm, 90);
  assert.deepEqual(b.points, [{ at: 0, bpm: 120 }, { at: 4, bpm: 90 }]);
  const s = await tempo(b.call, { action: 'set', at: 6, bpm: 100 });
  assert.deepEqual([s.before.bpm, s.after.bpm], [90, 100]);
  assert.equal(b.points[0].bpm, 120);
  assert.equal(b.pos(), 1);
});

test('refuses while playing, and without bpm', async () => {
  await assert.rejects(tempo(bridge({ playing: true }).call, { action: 'at' }), /stop playback first/);
  await assert.rejects(tempo(bridge().call, { action: 'insert', at: 4 }), /needs bpm/);
  await assert.rejects(tempo(bridge().call, { action: 'insert', at: [1, 2], bpm: 90 }), /one position/);
});

// mp-5hv: set 78 at bar 1, insert 84 at bar 65 (bars are 2 s apart in this fake).
test('insert at bar 65 keeps bar 1 at 78 and reads 84 at bar 80', async () => {
  const b = bridge();
  await tempo(b.call, { action: 'set', at: '1.1.1.0', bpm: 78 });
  const r = await tempo(b.call, { action: 'insert', at: '65.1.1.0', bpm: 84 });
  assert.equal(r.inserted.bpm, 84);
  assert.equal(r.before.bpm, 78);
  const at = await tempo(b.call, { action: 'at', at: ['1.1.1.0', '80.1.1.0'] });
  assert.deepEqual(at.tempo.map((x) => x.bpm), [78, 84]);
  assert.equal(b.pos(), 1);
});

test('insert that adds no point puts the tempo back and fails loudly', async () => {
  const b = bridge({ insertWorks: false });
  await tempo(b.call, { action: 'set', at: '1.1.1.0', bpm: 78 });
  await assert.rejects(tempo(b.call, { action: 'insert', at: '65.1.1.0', bpm: 84 }),
    /added no tempo point.*78 -> 84.*put back to 78/);
  assert.deepEqual(b.points, [{ at: 0, bpm: 78 }]);
  assert.equal(b.pos(), 1);
});

test('insert refuses the song start, and does nothing when the tempo already matches', async () => {
  const b = bridge();
  await assert.rejects(tempo(b.call, { action: 'insert', at: 0, bpm: 90 }), /after the song start/);
  const r = await tempo(b.call, { action: 'insert', at: 4, bpm: 120 });
  assert.equal(r.unchanged.bpm, 120);
  assert.deepEqual(b.points, [{ at: 0, bpm: 120 }]);
});

test('the loop range is put back, and a seek that did not land is an error', async () => {
  const b = bridge();
  await tempo(b.call, { action: 'insert', at: 40, bpm: 90 });
  assert.deepEqual(b.loop, { start: 3, end: 7 });
  await assert.rejects(tempo(bridge({ seekWorks: false }).call, { action: 'insert', at: 40, bpm: 90 }), /did not move the playhead/);
});
