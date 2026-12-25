import { describe, expect, it, vi } from 'vitest';
import type { EncodedFrame } from './device-backend';
import { FrameFanout, MAX_UNACKED, type OutFrame } from './frame-fanout';

const frame = (seq: number, key = false, data: number[] = [seq & 0xff]): EncodedFrame => ({
  seq,
  key,
  config: false,
  data: new Uint8Array(data),
});
const config = (data: number[]): EncodedFrame => ({
  seq: 0,
  key: false,
  config: true,
  data: new Uint8Array(data),
});

function setup() {
  const askKeyframe = vi.fn();
  const fanout = new FrameFanout(
    askKeyframe,
    () => 'avc1.640028',
    () => 1000,
  );
  return { fanout, askKeyframe };
}

function collector() {
  const got: OutFrame[] = [];
  return { got, sub: { post: (f: OutFrame) => got.push(f) } };
}

describe('FrameFanout', () => {
  it('joins a codec config to the keyframe after it, never sends it alone', () => {
    // A decoder needs SPS / PPS and the IDR in one chunk to configure itself.
    const { fanout } = setup();
    const c = collector();
    fanout.add(c.sub);
    fanout.push(config([0xaa, 0xbb]));
    expect(c.got).toEqual([]);
    fanout.push(frame(1, true, [0x01]));
    expect(c.got).toHaveLength(1);
    expect([...c.got[0].data]).toEqual([0xaa, 0xbb, 0x01]);
    expect(c.got[0].codec).toBe('avc1.640028');
    // Every keyframe carries it: a window that joins at a later one needs it too.
    fanout.push(frame(2, true, [0x02]));
    expect([...c.got[1].data]).toEqual([0xaa, 0xbb, 0x02]);
    // A delta never does.
    fanout.push(frame(3, false, [0x03]));
    expect([...c.got[2].data]).toEqual([0x03]);
  });

  it('gives a window that joins late the config with its first keyframe', () => {
    const { fanout } = setup();
    fanout.push(config([0xaa, 0xbb]));
    fanout.push(frame(1, true, [0x01]));
    fanout.push(frame(2, false, [0x02]));
    const late = collector();
    fanout.add(late.sub);
    late.got.length = 0; // the held last keyframe, posted at once
    fanout.push(frame(3, true, [0x03]));
    expect([...late.got[0].data]).toEqual([0xaa, 0xbb, 0x03]);
  });

  it('keeps the last known codec when a config yields none', () => {
    const askKeyframe = vi.fn();
    const codecOf = vi.fn<(c: Uint8Array) => string | null>();
    codecOf.mockReturnValueOnce('avc1.42C00A').mockReturnValueOnce(null);
    const fanout = new FrameFanout(askKeyframe, codecOf);
    const c = collector();
    fanout.add(c.sub);
    fanout.push(config([1]));
    fanout.push(config([2]));
    fanout.push(frame(1, true));
    expect(c.got[0].codec).toBe('avc1.42C00A');
  });

  it('gives a new subscriber the last keyframe, then nothing until the next keyframe', () => {
    // A delta after an old keyframe decodes to garbage, so the gap is skipped.
    const { fanout, askKeyframe } = setup();
    fanout.push(frame(1, true));
    fanout.push(frame(2));
    const c = collector();
    fanout.add(c.sub);
    expect(c.got.map((f) => f.seq)).toEqual([1]);
    expect(askKeyframe).toHaveBeenCalledTimes(1);
    fanout.push(frame(3));
    fanout.push(frame(4));
    expect(c.got.map((f) => f.seq)).toEqual([1]);
    fanout.push(frame(5, true));
    fanout.push(frame(6));
    expect(c.got.map((f) => f.seq)).toEqual([1, 5, 6]);
  });

  it('asks for a keyframe even when there is no last keyframe yet', () => {
    const { fanout, askKeyframe } = setup();
    const c = collector();
    fanout.add(c.sub);
    expect(c.got).toEqual([]);
    expect(askKeyframe).toHaveBeenCalledTimes(1);
  });

  it('cuts a subscriber that falls behind until the next keyframe, and asks for one', () => {
    const { fanout, askKeyframe } = setup();
    const c = collector();
    fanout.add(c.sub);
    askKeyframe.mockClear();
    fanout.push(frame(1, true));
    // Never acked: sent - acked grows by one per frame.
    let seq = 2;
    for (; seq <= MAX_UNACKED + 1; seq++) fanout.push(frame(seq));
    const sentBeforeCut = c.got.length;
    expect(askKeyframe).not.toHaveBeenCalled();
    expect(sentBeforeCut).toBe(MAX_UNACKED + 1);
    // Past the cap: this frame is held back and a keyframe asked for, once.
    fanout.push(frame(seq++));
    fanout.push(frame(seq++));
    expect(c.got.length).toBe(sentBeforeCut);
    expect(askKeyframe).toHaveBeenCalledTimes(1);
    // Deltas stay held until a keyframe, which resumes the stream.
    const n = c.got.length;
    fanout.push(frame(seq++));
    expect(c.got.length).toBe(n);
    const keySeq = seq++;
    fanout.push(frame(keySeq, true));
    expect(c.got.at(-1)?.seq).toBe(keySeq);
    fanout.push(frame(seq));
    expect(c.got.at(-1)?.seq).toBe(seq);
  });

  it('keeps sending to a subscriber that acks', () => {
    const { fanout, askKeyframe } = setup();
    const c = collector();
    const h = fanout.add(c.sub);
    askKeyframe.mockClear();
    fanout.push(frame(1, true));
    for (let seq = 2; seq <= MAX_UNACKED * 3; seq++) {
      fanout.push(frame(seq));
      h.ack(seq);
    }
    expect(c.got).toHaveLength(MAX_UNACKED * 3);
    expect(askKeyframe).not.toHaveBeenCalled();
  });

  it('ignores an ack older than one already seen', () => {
    const { fanout, askKeyframe } = setup();
    const c = collector();
    const h = fanout.add(c.sub);
    askKeyframe.mockClear();
    fanout.push(frame(1, true));
    for (let seq = 2; seq <= 20; seq++) fanout.push(frame(seq));
    h.ack(20);
    h.ack(3); // late, out of order - must not wind the counter back
    for (let seq = 21; seq <= 20 + MAX_UNACKED; seq++) fanout.push(frame(seq));
    expect(askKeyframe).not.toHaveBeenCalled();
  });

  it('stops posting to a removed subscriber and counts only the rest', () => {
    const { fanout } = setup();
    const a = collector();
    const b = collector();
    const ha = fanout.add(a.sub);
    fanout.add(b.sub);
    expect(fanout.size).toBe(2);
    fanout.push(frame(1, true));
    ha.remove();
    expect(fanout.size).toBe(1);
    fanout.push(frame(2));
    expect(a.got.map((f) => f.seq)).toEqual([1]);
    expect(b.got.map((f) => f.seq)).toEqual([1, 2]);
  });

  it('counts frames and the time of the last one, but not configs', () => {
    const { fanout } = setup();
    fanout.push(config([1]));
    expect(fanout.frames).toBe(0);
    fanout.push(frame(1, true));
    fanout.push(frame(2));
    expect(fanout.frames).toBe(2);
    expect(fanout.lastFrameAt).toBe(1000);
  });
  it('gives a quiet subscriber every frame from the start and never asks or cuts', () => {
    // An agent's "did the screen change" watch: a keyframe it asked for would
    // itself read as a change, and it never acks, so a cut would blind it.
    const { fanout, askKeyframe } = setup();
    fanout.push(frame(1, true));
    const q = collector();
    fanout.add(q.sub, { quiet: true });
    expect(askKeyframe).not.toHaveBeenCalled();
    // No old keyframe handed over: only what is drawn after it joined.
    expect(q.got).toEqual([]);
    // Deltas count from the first one, with no keyframe waited for.
    const last = MAX_UNACKED * 3;
    for (let seq = 2; seq <= last; seq++) fanout.push(frame(seq));
    expect(q.got.map((f) => f.seq)).toEqual(Array.from({ length: last - 1 }, (_, i) => i + 2));
    expect(askKeyframe).not.toHaveBeenCalled();
  });
});
