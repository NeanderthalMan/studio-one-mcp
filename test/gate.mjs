// The suite b7e-shipgate finds in this repo (scripts/test.mjs lists test/*.mjs): it runs
// tools/s10p/bin/s10p-tests against this checkout, so a gate record says "no new failures
// compared with main" instead of "no suites found". `npm run gate` is the same thing.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const tool = fileURLToPath(new URL('../tools/s10p/bin/s10p-tests', import.meta.url));
const r = spawnSync(process.execPath, [tool, '--dir', root], { stdio: 'inherit' });
process.exit(r.status ?? 2);
