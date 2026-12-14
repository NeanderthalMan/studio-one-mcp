import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ramp, vibrato, scoop, fall, mergePoints, shapePoints, laneOf, clampLane } from '../src/shapes.js';

const notes = [
  { pitch: 60, beat: 0, length: 0.5 },
  { pitch: 62, beat: 0.5, length: 3 }, // long: gets vibrato
  { pitch: 64, beat: 4.5, length: 1 }, // after a 1-beat gap: phrase start, and the one before is a phrase end
];

test('ramp runs from..to over start..end, both ends included', () => {
  const p = ramp({ from: 20, to: 120, start: 0, end: 2, step: 0.5 });
  assert.deepEqual(p.map((x) => x.beat), [0, 0.5, 1, 1.5, 2]);
  assert.equal(p[0].value, 20);
  assert.equal(p.at(-1).value, 120);
  assert.equal(p[2].value, 70);
  assert.throws(() => ramp({ from: 0, to: 1, start: 2, end: 1 }), /end must be after start/);
});

test('ramp curves bend the middle but keep the ends', () => {
  const exp = ramp({ from: 0, to: 100, start: 0, end: 1, curve: 'exp', step: 0.5 });
  const log = ramp({ from: 0, to: 100, start: 0, end: 1, curve: 'log', step: 0.5 });
  assert.ok(exp[1].value < 50 && log[1].value > 50);
  assert.equal(exp.at(-1).value, 100);
});

test('vibrato only on notes at least minLength long, after the delay, back to rest at the end', () => {
  const p = vibrato(notes, { minLength: 2, delay: 1, rate: 1, depth: 40 });
  assert.equal(p[0].beat, 1.5);
  assert.equal(p[0].value, 0);
  assert.equal(p.at(-1).beat, 3.5);
  assert.equal(p.at(-1).value, 0);
  assert.ok(p.every((x) => x.beat >= 1.5 && x.beat <= 3.5));
  assert.ok(p.every((x) => x.value >= 0 && x.value <= 40));
  assert.ok(Math.max(...p.map((x) => x.value)) > 30);
});

test('pitch-bend vibrato swings either side of 0 in semitones', () => {
  const p = vibrato(notes, { controller: 'pitchbend', minLength: 2, delay: 0, rate: 2, depth: 0.3, fadeIn: 0 });
  assert.ok(Math.min(...p.map((x) => x.value)) < -0.2);
  assert.ok(Math.max(...p.map((x) => x.value)) > 0.2);
});

test('scoop bends from -semitones up to 0 at each chosen note start', () => {
  const p = scoop(notes, { semitones: 2, beats: 0.25, notes: 'phrase-start' });
  // phrase starts: the first note (nothing before it) and the 64 after the gap
  assert.deepEqual(p.filter((x) => x.value === -2).map((x) => x.beat), [0, 4.5]);
  // 0 at the note start, then -2 at the same beat: a step down, not a slide
  assert.deepEqual(p.filter((x) => x.value === 0).map((x) => x.beat), [0, 0.25, 4.5, 4.75]);
  assert.deepEqual(p.slice(0, 2), [{ beat: 0, value: 0 }, { beat: 0, value: -2 }]);
});

test('fall bends down off phrase ends and resets after', () => {
  const p = fall(notes, { semitones: 3, beats: 0.5, notes: 'phrase-end' });
  const bottoms = p.filter((x) => x.value === -3).map((x) => x.beat);
  assert.deepEqual(bottoms, [3.5, 5.5]);
  assert.ok(p.some((x) => x.beat > 3.5 && x.beat < 4.5 && x.value === 0), 'reset before the next note');
});

test('scoop/fall reject the wrong phrase side', () => {
  assert.throws(() => scoop(notes, { notes: 'phrase-end' }), /notes must be all, phrase-start/);
});

test('mergePoints replaces what the new shape covers instead of stacking', () => {
  const old = [{ beat: 0, value: 10 }, { beat: 1, value: 20 }, { beat: 8, value: 30 }];
  const out = mergePoints(old, [{ beat: 0.5, value: 99 }, { beat: 1.25, value: 98 }]);
  assert.deepEqual(out.map((x) => x.beat), [0, 0.5, 1.25, 8]);
  // 1 sits inside the new span 0.5..1.25 so it goes; 0 is outside it and stays
});

test('mergePoints keeps an existing step (two points at one beat) outside the new span', () => {
  const old = [{ beat: 2, value: 10 }, { beat: 2, value: 90 }, { beat: 8, value: 0 }];
  const out = mergePoints(old, [{ beat: 5, value: 1 }]);
  assert.deepEqual(out.map((x) => [x.beat, x.value]), [[2, 10], [2, 90], [5, 1], [8, 0]]);
});

test('laneOf and clampLane', () => {
  assert.equal(laneOf({ shape: 'scoop' }), 'pitchbend');
  assert.equal(laneOf({ shape: 'vibrato' }), 1);
  assert.equal(laneOf({ shape: 'ramp', controller: 11 }), 11);
  assert.equal(laneOf({ shape: 'points', controller: 'pb' }), 'pitchbend');
  assert.throws(() => laneOf({ shape: 'ramp', controller: 200 }), /CC number/);
  assert.equal(clampLane(11, 140.2), 127);
  assert.equal(clampLane('pitchbend', -5, 2), -2);
  assert.throws(() => shapePoints({ shape: 'wobble' }, []), /unknown shape/);
});
