// Tempo changes in the running song, from the bridge's transport ops alone.
//
// Seen on Studio One 5.5.2 (so-21q6e, checked against the saved song.xml):
//  - The transport's tempo parameter reads and writes the tempo of the segment
//    under the playhead, so moving the playhead samples the tempo map.
//  - Setting the transport's time parameter (setTransport) can move only the
//    displayed position: it read bar 5 while Forward Bar went to bar 2, and the
//    tempo read and the tempo insert both used the old place. Transport/Goto Loop
//    Start does move the playhead, so seek() puts the loop start at the position
//    and goes there; the loop range is put back at the end.
//  - "Tempo/Insert" takes a BPM argument and adds a tempo point at the playhead.
//    One undo step. Without BPM it reports executed:true and adds nothing. This, with the
//    playhead that had not moved, is why insert failed before (mp-5hv).
//  - "Tempo/Delete" does not delete the point at the playhead (it changed a
//    different part of the map), so it is not offered; undo removes points.

// How far before the position insert samples to see whether a new segment began.
const PROBE_SECONDS = 0.01;
// Loop length while seeking: the loop end has to stay after its start.
const SEEK_LOOP_SECONDS = 10;
const same = (a, b) => Math.abs(a - b) < 0.01;

const locate = (call, at) => call('setTransport', typeof at === 'string' ? { positionBars: at } : { positionSeconds: at });

async function seek(call, at) {
  // The time parameter turns bars into seconds, whether or not the playhead follows.
  const { seconds } = (await locate(call, at)).position;
  await call('setLoop', { end: seconds + SEEK_LOOP_SECONDS });
  await call('setLoop', { start: seconds });
  const r = await call('command', { category: 'Transport', name: 'Goto Loop Start' });
  const t = (await call('song')).transport;
  if (!r.executed || Math.abs(t.position.seconds - seconds) > 0.002) throw new Error(`Studio One did not move the playhead to ${at} (it is at ${t.position.display})`);
  return t;
}

// Bars survive a tempo change, seconds do not.
const place = (t, pos) => (t.timeFormat === 'Bars' && /^\d+(\.\d+){3}$/.test(pos.display) ? pos.display : pos.seconds);

async function putBack(call, t0) {
  await seek(call, place(t0, t0.position));
  if (!t0.loopRange?.start || !t0.loopRange?.end) return;
  const start = place(t0, t0.loopRange.start);
  const end = place(t0, t0.loopRange.end);
  // End, start, end: whichever way the range moves, one of the ends is accepted last.
  await call('setLoop', { end });
  await call('setLoop', { start });
  await call('setLoop', { end });
}

export async function tempo(call, { action, at, bpm }) {
  const t0 = (await call('song')).transport;
  if (t0.playing) throw new Error('stop playback first: reading or changing the tempo map moves the playhead');
  const here = at === undefined ? t0.position.seconds : at;
  const sample = async (x) => {
    const t = await seek(call, x);
    return { at: x, seconds: t.position.seconds, bar: t.position.display, bpm: t.tempo };
  };
  try {
    switch (action) {
      case 'at': {
        const list = Array.isArray(at) ? at : [here];
        const out = [];
        for (const x of list) out.push(await sample(x));
        return { tempo: out };
      }
      case 'set': {
        if (typeof bpm !== 'number') throw new Error('set needs bpm');
        const before = await sample(here);
        await call('setTransport', { tempo: bpm });
        return { before, after: await sample(here), note: 'Changes the tempo segment that contains this position.' };
      }
      case 'insert': {
        if (typeof bpm !== 'number') throw new Error('insert needs bpm');
        if (Array.isArray(at)) throw new Error('insert takes one position');
        const at0 = await sample(here);
        if (!(at0.seconds > 0)) throw new Error('insert needs a position after the song start; to change the first segment use set');
        // Just before the position: the segment a real tempo point would split off.
        const prior = Math.max(0, at0.seconds - PROBE_SECONDS);
        const before = await sample(prior);
        if (same(at0.bpm, bpm)) return { unchanged: at0, note: `The tempo at this position is already ${bpm}; nothing inserted.` };
        await seek(call, here);
        const r = await call('command', { category: 'Tempo', name: 'Insert', args: ['BPM', bpm] });
        if (!r.executed) throw new Error('Tempo/Insert did not run');
        const after = await sample(prior);
        const inserted = await sample(here);
        if (!same(after.bpm, before.bpm) || !same(inserted.bpm, bpm)) {
          let back = 'The tempo before it is unchanged.';
          if (!same(after.bpm, before.bpm)) {
            // The segment that already held the position changed instead. Put it
            // back to what it was (set is exact).
            await seek(call, prior);
            await call('setTransport', { tempo: before.bpm });
            const restored = await sample(prior);
            back = `The segment was ${same(restored.bpm, before.bpm) ? `put back to ${before.bpm}` : `NOT put back: it reads ${restored.bpm}, was ${before.bpm}; fix it with action set`}.`;
          }
          const why = same(after.bpm, before.bpm)
            ? `the tempo there reads ${inserted.bpm}, not ${bpm}`
            : `it also changed the tempo at ${before.bar} (${before.bpm} -> ${after.bpm}), so it changed the whole segment`;
          throw new Error(`Tempo/Insert added no tempo point at ${at0.bar}: ${why}. ${back} Studio One may have an undo step left from Tempo/Insert.`);
        }
        return { inserted, before, note: 'Verified: the tempo just before the position is unchanged. One undo step. Check with action "at" after undoing: Studio One has refused an undo right after a tempo edit.' };
      }
      default:
        throw new Error(`unknown action ${action}`);
    }
  } finally {
    await putBack(call, t0);
  }
}
