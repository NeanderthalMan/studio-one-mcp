// Tempo changes in the running song, from the bridge's transport ops alone.
//
// Seen on Studio One 5.5.2:
//  - The transport's tempo parameter reads and writes the tempo of the segment
//    under the playhead, so moving the playhead samples the tempo map.
//  - "Tempo/Insert" added a tempo point at the playhead (same tempo as before)
//    in one live run. Inserting and then setting its tempo are two undo steps.
//    But in a full live run the first Edit/Undo after them was refused (not
//    executed) and the next undid an earlier edit, so callers must verify rather
//    than count undos.
//  - In another run (mp-5hv) Tempo/Insert reported executed:true and added no
//    point, even with the tempo track open, and the tempo set after it moved the
//    whole song. So insert checks the tempo just before the position: if setting
//    the new bpm changed it too, no point was added; the tempo is put back and
//    insert fails. A point at the old tempo is invisible to the transport, so
//    this is the only check the bridge allows.
//  - "Tempo/Delete" does not delete the point at the playhead (it changed a
//    different part of the map), so it is not offered; undo removes points.

// How far before the position insert samples to see whether a new segment began.
const PROBE_SECONDS = 0.01;
const same = (a, b) => Math.abs(a - b) < 0.01;

const locate = (call, at) => call('setTransport', typeof at === 'string' ? { positionBars: at } : { positionSeconds: at });

export async function tempo(call, { action, at, bpm }) {
  const t0 = (await call('song')).transport;
  if (t0.playing) throw new Error('stop playback first: reading or changing the tempo map moves the playhead');
  const here = at === undefined ? t0.position.seconds : at;
  const sample = async (x) => {
    const t = await locate(call, x);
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
        await locate(call, here);
        const r = await call('command', { category: 'Tempo', name: 'Insert' });
        if (!r.executed) throw new Error('Tempo/Insert did not run');
        await call('setTransport', { tempo: bpm });
        const after = await sample(prior);
        const inserted = await sample(here);
        if (!same(after.bpm, before.bpm) || !same(inserted.bpm, bpm)) {
          // No new segment: the set changed the segment that already held the
          // position. Put that segment back to what it was (set is exact).
          await locate(call, here);
          await call('setTransport', { tempo: at0.bpm });
          const restored = await sample(prior);
          const back = same(restored.bpm, before.bpm) ? `put back to ${before.bpm}` : `NOT put back: it reads ${restored.bpm}, was ${before.bpm}; fix it with action set`;
          const why = same(after.bpm, before.bpm)
            ? `the tempo there reads ${inserted.bpm} after setting ${bpm}`
            : `setting ${bpm} there also changed the tempo at ${before.bar} (${before.bpm} -> ${after.bpm}), so it would have changed the whole segment`;
          throw new Error(`Tempo/Insert added no tempo point at ${at0.bar}: ${why}. The segment was ${back}. Studio One may have an undo step left from Tempo/Insert.`);
        }
        return { inserted, before, note: 'Verified: the tempo just before the position is unchanged. Usually two undo steps (insert, set). Check with action "at" after undoing: Studio One has refused an undo right after a tempo edit.' };
      }
      default:
        throw new Error(`unknown action ${action}`);
    }
  } finally {
    await call('setTransport', { positionSeconds: t0.position.seconds });
  }
}
