// Parsing and judging for tools/s10p/bin/s10p-tests: read a `node --test` TAP stream,
// and say which failures are new compared with the merge base.

/**
 * Tests known to fail only because of the machine, not the code: RtMidi cannot open an
 * ALSA sequencer client in the sandbox (/dev/snd/seq: permission denied). Matched by
 * test name; a failure here counts as already failing without running the base.
 */
export const MACHINE_FAILURES = [
  { name: 'a port that does not exist gives setup instructions', why: 'ALSA /dev/snd/seq is not openable here' },
];

/** Strip the indentation and the ` # SKIP`-style directives off a TAP description. */
const clean = (s) => s.replace(/\s+#\s+(SKIP|TODO).*$/i, '').trim();

/**
 * `{ pass, fail, tests, failing }` from `node --test --test-reporter=tap` output.
 * `failing` is the names of every `not ok` line (subtests included, in order, de-duplicated).
 * The totals come from the `# pass` / `# fail` summary node prints last.
 */
export function parseTap(text) {
  const failing = [];
  const seen = new Set();
  let pass = null;
  let fail = null;
  let tests = null;
  for (const line of String(text).split('\n')) {
    const bad = /^\s*not ok \d+ - (.*)$/.exec(line);
    if (bad) {
      const name = clean(bad[1]);
      if (!seen.has(name)) {
        seen.add(name);
        failing.push(name);
      }
      continue;
    }
    const sum = /^# (tests|pass|fail) (\d+)\s*$/.exec(line);
    if (sum) {
      const n = Number(sum[2]);
      if (sum[1] === 'pass') pass = n;
      else if (sum[1] === 'fail') fail = n;
      else tests = n;
    }
  }
  return { pass: pass ?? 0, fail: fail ?? failing.length, tests: tests ?? (pass ?? 0) + (fail ?? 0), failing };
}

export const machineReason = (name) => MACHINE_FAILURES.find((m) => m.name === name)?.why ?? null;

/**
 * Sort each failing name into new / already failing. `baseFailing` is the set of names
 * failing at the merge base, or `null` when the base was not run (every failure was a
 * machine one). A name that is neither on the machine list nor in the base set is new.
 */
export function classify(failing, baseFailing) {
  const base = new Set(baseFailing ?? []);
  return failing.map((name) => {
    const why = machineReason(name);
    if (why) return { name, status: 'already failing', via: `machine: ${why}` };
    if (base.has(name)) return { name, status: 'already failing', via: 'fails at the merge base' };
    return { name, status: 'new', via: null };
  });
}
