/**
 * The iOS helper's frame socket (pro/native/ios-helper/PROTOCOL.md › Frame
 * wire format): `u32 LE length` + an envelope, little-endian -
 *
 *   0  u16 magic 0x5346 · 2 u8 version 1 · 3 u8 flags (bit 0 keyframe, bit 1
 *   codec config) · 4 u32 sequence · 8 f64 timestamp ms · 16 u8 id length ·
 *   17 id (UTF-8) · then H.264 Annex B.
 *
 * Pure: bytes in, frames out. A socket hands over arbitrary splits, so the
 * reader keeps the tail it could not finish yet.
 */

export const FRAME_MAGIC = 0x5346;
export const FRAME_VERSION = 1;
/** A frame larger than this is a broken stream, never a frame. */
export const MAX_ENVELOPE_BYTES = 16 * 1024 * 1024;

export type HelperFrame = {
  seq: number;
  key: boolean;
  config: boolean;
  ts: number;
  deviceId: string;
  data: Uint8Array;
};

export class FrameEnvelopeError extends Error {}

/** Decode one envelope (without its length prefix). */
export function decodeEnvelope(env: Uint8Array): HelperFrame {
  if (env.length < 17) throw new FrameEnvelopeError('envelope too short');
  const view = new DataView(env.buffer, env.byteOffset, env.byteLength);
  if (view.getUint16(0, true) !== FRAME_MAGIC) throw new FrameEnvelopeError('bad magic');
  const version = view.getUint8(2);
  if (version !== FRAME_VERSION) throw new FrameEnvelopeError(`unknown version ${version}`);
  const flags = view.getUint8(3);
  const idLen = view.getUint8(16);
  if (17 + idLen > env.length) throw new FrameEnvelopeError('device id past the envelope');
  return {
    seq: view.getUint32(4, true),
    key: (flags & 1) !== 0,
    config: (flags & 2) !== 0,
    ts: view.getFloat64(8, true),
    deviceId: new TextDecoder().decode(env.subarray(17, 17 + idLen)),
    data: env.subarray(17 + idLen),
  };
}

/** A stateful reader over the socket's chunks. */
export class FrameReader {
  private buf: Uint8Array = new Uint8Array(0);

  /** Feed a chunk; returns every frame it completed. Throws on a broken stream. */
  push(chunk: Uint8Array): HelperFrame[] {
    this.buf = this.buf.length === 0 ? chunk : concat(this.buf, chunk);
    const out: HelperFrame[] = [];
    let at = 0;
    while (this.buf.length - at >= 4) {
      const len = new DataView(this.buf.buffer, this.buf.byteOffset + at, 4).getUint32(0, true);
      if (len > MAX_ENVELOPE_BYTES) throw new FrameEnvelopeError(`frame of ${len} bytes`);
      if (this.buf.length - at < 4 + len) break;
      // Copied out: the frame outlives this chunk (it is queued and posted).
      out.push(decodeEnvelope(this.buf.slice(at + 4, at + 4 + len)));
      at += 4 + len;
    }
    this.buf = at === 0 ? this.buf : this.buf.subarray(at);
    return out;
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const c = new Uint8Array(a.length + b.length);
  c.set(a, 0);
  c.set(b, a.length);
  return c;
}

/**
 * The WebCodecs codec string (`avc1.PPCCLL`) of an Annex B buffer's first
 * SPS (NAL type 7), or null without one.
 */
export function avcCodecOf(annexB: Uint8Array): string | null {
  for (let i = 0; i + 4 < annexB.length; i++) {
    // A start code: 00 00 01 (00 00 00 01 ends in the same three bytes).
    if (annexB[i] !== 0 || annexB[i + 1] !== 0 || annexB[i + 2] !== 1) continue;
    const nal = annexB[i + 3];
    if ((nal & 0x1f) === 7 && i + 6 < annexB.length) {
      const hex = (n: number): string => n.toString(16).padStart(2, '0').toUpperCase();
      return `avc1.${hex(annexB[i + 4])}${hex(annexB[i + 5])}${hex(annexB[i + 6])}`;
    }
  }
  return null;
}
