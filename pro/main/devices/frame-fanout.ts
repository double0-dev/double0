import type { EncodedFrame } from './device-backend';

/**
 * One device's stream to its subscribers (windows' ports and agents' waits),
 * pure.
 *
 * - A codec config is never sent alone: it is joined to every keyframe after
 *   it, which is what a decoder needs in one chunk. Every one, not the first
 *   only: a window that subscribes later starts at a later keyframe, and the
 *   Android server sends its config once per session (a tab opened after an
 *   agent's `d0 device` had started the session stayed on "Waiting for the
 *   screen", 2026-12-01).
 * - A new subscriber gets the last keyframe at once (a picture while the
 *   screen is still) and then waits for the next keyframe, which the fanout
 *   asks the backend for: a delta after an old keyframe decodes to garbage.
 * - A subscriber that falls behind (unacknowledged frames past the cap) is
 *   sent nothing more until the next keyframe, and one is asked for.
 */

export type OutFrame = { seq: number; key: boolean; data: Uint8Array; codec: string | null };

export type FanoutSubscriber = {
  post(frame: OutFrame): void;
};

/** Frames a subscriber may hold unacknowledged before it is cut to the next keyframe. */
export const MAX_UNACKED = 30;

type Sub = {
  s: FanoutSubscriber;
  waitingKey: boolean;
  sent: number;
  acked: number;
  /** Counts frames only: every frame, never cut, never a keyframe asked for. */
  quiet: boolean;
};

export class FrameFanout {
  private readonly subs = new Set<Sub>();
  private config: Uint8Array | null = null;
  private lastKey: OutFrame | null = null;
  private codec: string | null = null;
  /** Frames seen, for settle detection and stats. */
  frames = 0;
  lastFrameAt = 0;

  constructor(
    private readonly askKeyframe: () => void,
    private readonly codecOf: (config: Uint8Array) => string | null,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.subs.size;
  }

  /**
   * `quiet`: a watcher that only counts frames (an agent's "did the screen
   * change"): it asks for no keyframe and gets no picture - a keyframe it
   * asked for would itself read as a change.
   */
  add(
    s: FanoutSubscriber,
    opts: { quiet?: boolean } = {},
  ): { ack(seq: number): void; remove(): void } {
    const sub: Sub = { s, waitingKey: !opts.quiet, sent: 0, acked: 0, quiet: !!opts.quiet };
    this.subs.add(sub);
    if (!opts.quiet) {
      if (this.lastKey) {
        s.post(this.lastKey);
        sub.sent = this.lastKey.seq;
        sub.acked = this.lastKey.seq;
      }
      this.askKeyframe();
    }
    return {
      ack: (seq) => {
        if (seq > sub.acked) sub.acked = seq;
      },
      remove: () => {
        this.subs.delete(sub);
      },
    };
  }

  push(frame: EncodedFrame): void {
    if (frame.config) {
      this.config = frame.data;
      this.codec = this.codecOf(frame.data) ?? this.codec;
      return;
    }
    this.frames++;
    this.lastFrameAt = this.now();
    let data = frame.data;
    if (frame.key && this.config) {
      data = new Uint8Array(this.config.length + frame.data.length);
      data.set(this.config, 0);
      data.set(frame.data, this.config.length);
    }
    const out: OutFrame = { seq: frame.seq, key: frame.key, data, codec: this.codec };
    if (frame.key) this.lastKey = out;
    let ask = false;
    for (const sub of this.subs) {
      if (sub.quiet) {
        sub.s.post(out);
        continue;
      }
      if (sub.waitingKey) {
        if (!frame.key) continue;
        sub.waitingKey = false;
      } else if (sub.sent - sub.acked > MAX_UNACKED) {
        sub.waitingKey = true;
        ask = true;
        continue;
      }
      sub.s.post(out);
      sub.sent = frame.seq;
      if (frame.key) sub.acked = Math.max(sub.acked, frame.seq - 1);
    }
    if (ask) this.askKeyframe();
  }
}
