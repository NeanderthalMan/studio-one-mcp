# tools/s10p — studio-one-mcp's own agent tools

Commands for the sessions that work on this repo, not for people who install the MCP
server: they assume this project's two machines (a Linux box where most sessions run,
and the Mac that runs Studio One). That is why they live here and not in `scripts/`,
which `package.json` publishes to npm.

`.beadcause/tools.json` declares this directory to beadcause as the `s10p` namespace
(studio-one-mcp's numeronym: s, ten letters, p):

```json
{ "namespace": "s10p", "dir": "tools/s10p/bin", "docs": "tools/s10p/README.md" }
```

With that, every agent and worker session beadcause runs in this checkout (worktrees
too) has `tools/s10p/bin` on its `PATH`, so a tool is typed by its bare name, and the
`@grant` line in each tool's header puts it on the dispatch agent's allowlist. Nothing
in beadcause names these tools; adding one is a new file here, a `###` section below,
and a test in `test/`. `b7e` is beadcause's own prefix and is refused to a repo, which
is why these are `s10p-*` and not `b7e-*` (`lib/plugintools.js` in beadcause,
bc-irzp7).

Layout:

```
tools/s10p/
  README.md     this file: one ### section per tool
  bin/          the tools (extensionless ESM, node shebang; the repo's package.json
                makes them modules)
  lib/          what they share
```

Tests are in the repo's `test/` as `s10p-*.test.js`, so `npm test` runs them with
everything else. They need no Mac.

## The tools

### `s10p-songs`

Lists the Mac's saved `.song` files, fetches one, or prints one entry from inside one —
from the Linux box over ssh, or on the Mac directly — in one call.

```sh
s10p-songs list                                   # newest first: mtime, size, path on the Mac
s10p-songs list --since 7d                        # or --since 2026-12-14
s10p-songs get ccprobe --entry Devices/audioiomanager.xml   # that XML on stdout
s10p-songs get ccprobe --entry audioiomanager.xml           # a unique tail is enough
s10p-songs get ccprobe --entries                  # what is in the archive
s10p-songs get ccprobe                            # copied to $TMPDIR/s10p-songs/, path printed
s10p-songs get ccprobe --out ./songs              # copied there instead
s10p-songs get "~/Documents/Studio One/Songs/My Song/My Song.song" --entry Song/song.xml
```

**Which song.** `<song>` is a file name with or without `.song` (`ccprobe`, any case),
then a unique part of a name, then a unique part of a path. Several songs with exactly
that name: the newest is used and the others are named on stderr. A part that matches
several: they are listed and nothing is fetched (exit 2). Anything with a `/` in it is a
path on the Mac — absolute, `~/...`, or relative to the Mac's home folder — and is used
as given.

**Where it looks.** On the Mac, three folders, to a depth of three (a song folder, or a
folder of song folders), skipping `History/`, where Studio One keeps its autosaves:

- `~/Documents/Studio One/Songs` — Studio One 5 and 6's default song folder
- `~/Documents/Studio Pro/Songs` — the same for Studio Pro 7 and later
- `~/Documents/studio-one-mcp-probe` — where this project's probe songs have been saved

`--root <dir>` (repeatable) or `S10P_SONG_ROOTS` (colon-separated) replaces that list.
On this Mac the Songs folder is a link to an external drive (`/Volumes/Netac SSD/...`);
when the drive is not mounted, `list` and `get` say so on stderr instead of quietly
finding nothing.

**Output.** `list` prints one line per song, newest first, the path last so it can be
cut or pasted straight back into `get`. `--json` gives `{ songs: [{ mtime, size, path }],
roots, notMounted, missing }`. `get --entry` writes the entry's bytes exactly as they are
in the archive (as `unzip -p` would, so Studio One's UTF-8 byte-order mark is kept);
the archive is read with `openSongArchive` from `src/song.js`, so nothing needs `unzip`.
The song's path on the Mac always goes to stderr, stdout carries only the answer.

**Reaching the Mac.** `ssh -o BatchMode=yes` to the host `S10P_MAC` (default `mbp`, the
alias in the Linux box's `~/.ssh/config`), so it never stops at a password prompt. On a
Mac the default is `local`, which runs the same scripts with no ssh. Paths cross ssh only
as single-quoted positional arguments to a fixed `sh` script sent on stdin, so spaces,
apostrophes and quotes in folder names need nothing more than what your own shell wants.
`S10P_SSH` swaps the ssh program (the tests use a fake one); `S10P_CONNECT_TIMEOUT`
(seconds, default 10) bounds the connection.

**Exit codes.** 0 done. 1 no such song, file or entry. 2 bad usage, or a name that
matches several songs. 3 the Mac could not be reached (the one-line reason is on stderr) —
enough for a session to decide its work is host-bound without a second probe.

**What went wrong without it.** Three sessions in December 2026 (so-23qmu, so-3t7cf,
so-2cc8q) each needed a real saved song, or one XML file out of one, and got it three
different ways. so-23qmu's `scp` failed on the space in `Documents/Studio One/Songs/...`,
it fell back to `ssh mbp 'cat "..."'`, then found no `unzip` on Linux and unpacked
through `node -e` with fflate. so-3t7cf ran `ls -t` and `unzip -p` over ssh by hand.
so-2cc8q never tried the Mac at all: it searched the Linux disk and took its format from
songs another project's session had left in a scratchpad. (Filed as so-d4c.12.)

### `s10p-s1-grep`

Searches Studio One's app bundle on the Mac, including inside its `.package` and `.data`
archives, or copies one file (or one entry of an archive) out of it. One call, from the
Linux box over ssh or on the Mac directly.

```sh
s10p-s1-grep focusWorkspaceFrame                 # sdk/*.js, scripts, templates, devices, ...
s10p-s1-grep addNoteFX --in scripts              # inside audioedit.package, entry by entry
s10p-s1-grep PatternStep --in templates -C 2     # inside the .data song archives
s10p-s1-grep 'Functions$' --in binaries --max 20 # printable strings of MacOS/, Frameworks/, PlugIns/
s10p-s1-grep -i 'zone' --in sdk,scripts
s10p-s1-grep --extract 'scripts/audioedit.package!Insert FX.js'   # local path printed
s10p-s1-grep --extract 'PlugIns/musicdevices.bundle/Contents/Resources/sdk/controlsurfacecomponent.js' --out ./sdk
```

**Output.** One line per hit, `<path under Contents>[!<entry in the archive>]:<line>: <text>`.
`-C N` adds N lines each side with a `-` in place of the second colon, and a `--` line
between groups. A binary has no lines, so its hit is `<path>:@0x<offset>: <string>`: the
printable string (four characters or more, as `strings` finds them) and where it starts,
for `xxd -s`. Lines longer than `--width` (240) are cut around the match, which is what
makes a minified script readable. At most `--max` (200) hits are printed; the summary on
stderr says how many more there were. `-i` ignores case; the pattern is a JavaScript
regular expression.

**Where it looks.** `--in` takes a comma-separated list: `scripts` (`scripts/` and
`Extensions/*/scripts/`), `sdk` (any `sdk/` folder; the control-surface SDK is under
`PlugIns/musicdevices.bundle`), `templates`, `binaries` (`MacOS/`, `Frameworks/`,
`PlugIns/`), `other` (the rest: devices, Resources, snapshots, help) or `all`. Without
`--in` it searches everything but `binaries`: that is 350 MB of compiled code whose
strings bury a script answer, so it is asked for by name. Archives are opened by what
they start with, not by their extension: a `.package` (below), or any zip (`.data`,
`.musicloop`, and the extension packages, which are plain zips). Archives inside
archives are searched too and chain with `!`.

**The `.package` format**, which `unzip` does not read (its "End-of-central-directory
signature not found") and which `s1grep-remote.cjs` decodes: `PACKAGEF`; each file as its
own zlib stream, laid end to end from byte 8; a table of contents (`Root`, then `Fold` and
`File` records, a File being its UTF-16 name, nine bytes of date, and the u64 offset,
stream length and inflated length); `PACKAGEF` again. Names inside a folder come out as
`skin/skin.xml`.

**Where the work happens.** On the Mac: `tools/s10p/lib/s1grep-remote.cjs` is sent to the
Mac's `node` on ssh's stdin and runs next to the bundle, so only hits cross the wire and
nothing is copied until `--extract`. It needs node on the Mac (`/opt/homebrew/bin` is
added to the PATH ssh gives a non-interactive shell). The host, `S10P_SSH` and
`S10P_CONNECT_TIMEOUT` are the same as for `s10p-songs`. The bundle is the last
`/Applications/Studio One*.app` or `Studio Pro*.app`, or `--bundle` / `S10P_BUNDLE`
(`S10P_MAC_NODE` names another node binary on the Mac). A cold first search of the whole
bundle took about 25 s on the real Mac; later ones, a few seconds.

**`--extract`** takes `<path under Contents>[!<entry>]`. An entry matches exactly, then
ignoring case, then as a unique trailing part (`skin.xml` finds `skin/skin.xml`); a miss
lists what the archive holds. The file lands in `--out` (default `$TMPDIR/s10p-s1-grep/`)
as `scripts__audioedit.package__Insert FX.js`, and its path is the only thing on stdout.
Paths outside the bundle are refused.

**Exit codes.** 0 hits, or the file written. 1 no hits, or no such file or entry. 2 bad
usage. 3 the Mac could not be reached. 4 no Studio One bundle on the Mac.

**What went wrong without it.** Three sessions asked "which bundle file mentions X, and
show it" three different ways. so-2mvfg listed the bundle over ssh, unpacked every
`scripts/*.package` into a temp folder and grepped for `focusWorkspaceFrame`, then
`sed`-printed the SDK file. so-ooa.4 guessed `Resources/scripts/*.package` (zsh: no
matches), found `unzip` refusing the packages, read the headers with `xxd` to find
`PACKAGEF`, wrote a Python zlib scanner, `scp`'d it over, and did a separate `strings`
pass over the binaries. so-97c.4 used `mdfind`, a probe script piped to `ssh bash -s`,
grep counts over `templates/*.data`, and an `scp` and local `unzip` of one template.
(Filed as so-69n.)

### `s10p-tests`

Runs the unit suite (`node --test test/*.test.js`, what `npm test` runs) and says which
failures are new compared with `main`: `s10p-tests [--dir <worktree>] [--base main] [--json]`.
`npm run gate` is the same command. When anything fails it runs the suite again at the
merge base of `HEAD` and `--base`, in a throwaway detached checkout, and marks each failing
test `new` or `already failing`. A test on the short `MACHINE_FAILURES` list in
`tools/s10p/lib/gatetests.js` (the RtMidi/ALSA one, "a port that does not exist gives setup
instructions") counts as already failing without running the base. Tests are matched by name.

`test/gate.mjs` runs it as the one suite `b7e-shipgate` finds in this repo (beadcause lists
`test/*.mjs`), so a delivery gets a gate record instead of `no suites found`.

**Exit codes.** 0 nothing new (all pass, or every failure already fails). 1 at least one
new failure. 2 bad usage, or the suite could not run (no test files, no merge base).

**What went wrong without it.** Eight sessions (so-1hh.3, so-ooa.3, so-ooa.2, so-ciz.2,
so-hhn.3, so-9jm.2, so-d4c.12, so-1hh.2) each ran `npm test`, saw the one ALSA failure, and
proved by hand that it failed before their change: grepping `test/*.js`, re-running in the
main checkout, `git stash list` (refused by the worktree guard), logging to a scratchpad.
Then `b7e-shipgate` said `no suites found` and each wrote the "ALSA test also fails on main"
line for `deliver.js --tests` by hand. (Filed as so-1hh.4.)
