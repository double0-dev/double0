import { describe, expect, it } from 'vitest';
import {
  avcCodecOf,
  decodeEnvelope,
  FRAME_MAGIC,
  FRAME_VERSION,
  FrameEnvelopeError,
  FrameReader,
  MAX_ENVELOPE_BYTES,
} from './frame-envelope';

/** One envelope as the helper writes it (without the length prefix). */
function envelope(opts: {
  seq: number;
  key?: boolean;
  config?: boolean;
  ts?: number;
  id?: string;
  data?: number[];
  magic?: number;
  version?: number;
  idLen?: number;
}): Uint8Array {
  const id = new TextEncoder().encode(opts.id ?? 'ABCD');
  const data = opts.data ?? [0, 0, 0, 1, 0x65, 0xaa];
  const env = new Uint8Array(17 + id.length + data.length);
  const view = new DataView(env.buffer);
  view.setUint16(0, opts.magic ?? FRAME_MAGIC, true);
  view.setUint8(2, opts.version ?? FRAME_VERSION);
  view.setUint8(3, (opts.key ? 1 : 0) | (opts.config ? 2 : 0));
  view.setUint32(4, opts.seq, true);
  view.setFloat64(8, opts.ts ?? 1234.5, true);
  view.setUint8(16, opts.idLen ?? id.length);
  env.set(id, 17);
  env.set(data, 17 + id.length);
  return env;
}

/** An envelope with its `u32 LE` length prefix, as it crosses the socket. */
function framed(env: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + env.length);
  new DataView(out.buffer).setUint32(0, env.length, true);
  out.set(env, 4);
  return out;
}

function join(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe('decodeEnvelope', () => {
  it('reads every header field and leaves the payload after the device id', () => {
    const f = decodeEnvelope(
      envelope({ seq: 7, key: true, config: false, ts: 99.25, id: 'ios:X', data: [1, 2, 3] }),
    );
    expect(f).toMatchObject({ seq: 7, key: true, config: false, ts: 99.25, deviceId: 'ios:X' });
    expect([...f.data]).toEqual([1, 2, 3]);
  });

  it('reads the codec-config flag apart from the keyframe flag', () => {
    const f = decodeEnvelope(envelope({ seq: 1, config: true }));
    expect(f.config).toBe(true);
    expect(f.key).toBe(false);
  });

  it('refuses a stream that is not the helper format', () => {
    expect(() => decodeEnvelope(envelope({ seq: 1, magic: 0x1234 }))).toThrow(/bad magic/);
  });

  it('refuses an envelope version it does not know', () => {
    // A newer helper with a changed layout must fail loudly, not decode garbage.
    expect(() => decodeEnvelope(envelope({ seq: 1, version: 2 }))).toThrow(/unknown version 2/);
  });

  it('refuses a device id that claims more bytes than the envelope holds', () => {
    expect(() => decodeEnvelope(envelope({ seq: 1, id: 'ab', data: [], idLen: 40 }))).toThrow(
      /device id past the envelope/,
    );
  });

  it('refuses an envelope shorter than its fixed header', () => {
    expect(() => decodeEnvelope(new Uint8Array(10))).toThrow(FrameEnvelopeError);
  });
});

describe('FrameReader', () => {
  it('assembles frames fed one byte at a time', () => {
    // A socket may hand over any split, down to single bytes.
    const bytes = join(framed(envelope({ seq: 1, key: true })), framed(envelope({ seq: 2 })));
    const r = new FrameReader();
    const got: number[] = [];
    for (let i = 0; i < bytes.length; i++) {
      for (const f of r.push(bytes.subarray(i, i + 1))) got.push(f.seq);
      // Nothing comes out before the first frame's last byte.
      if (i < framed(envelope({ seq: 1, key: true })).length - 1) expect(got).toEqual([]);
    }
    expect(got).toEqual([1, 2]);
  });

  it('returns both frames when two arrive in one chunk', () => {
    const r = new FrameReader();
    const frames = r.push(
      join(framed(envelope({ seq: 5, id: 'a' })), framed(envelope({ seq: 6, id: 'b' }))),
    );
    expect(frames.map((f) => [f.seq, f.deviceId])).toEqual([
      [5, 'a'],
      [6, 'b'],
    ]);
  });

  it('keeps an unfinished tail for the next chunk', () => {
    const r = new FrameReader();
    const a = framed(envelope({ seq: 1 }));
    const b = framed(envelope({ seq: 2, data: [9, 8, 7] }));
    expect(r.push(join(a, b.subarray(0, 6))).map((f) => f.seq)).toEqual([1]);
    const rest = r.push(b.subarray(6));
    expect(rest.map((f) => f.seq)).toEqual([2]);
    expect([...rest[0].data]).toEqual([9, 8, 7]);
  });

  it('hands out frames that survive the chunk buffer being reused', () => {
    // A frame is queued and posted later; a socket may reuse its buffer.
    const r = new FrameReader();
    const chunk = framed(envelope({ seq: 1, data: [4, 5, 6] }));
    const [f] = r.push(chunk);
    chunk.fill(0);
    expect([...f.data]).toEqual([4, 5, 6]);
  });

  it('throws on a length past the envelope cap instead of buffering forever', () => {
    const r = new FrameReader();
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, MAX_ENVELOPE_BYTES + 1, true);
    expect(() => r.push(len)).toThrow(FrameEnvelopeError);
  });

  it('accepts a length right at the cap as still pending', () => {
    const r = new FrameReader();
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, MAX_ENVELOPE_BYTES, true);
    expect(r.push(len)).toEqual([]);
  });

  it('throws when a complete frame carries a bad magic', () => {
    const r = new FrameReader();
    expect(() => r.push(framed(envelope({ seq: 1, magic: 0 })))).toThrow(/bad magic/);
  });
});

describe('avcCodecOf', () => {
  // SPS: NAL header 0x67 (type 7), profile 0x64 (High), constraints 0x00, level 0x28 (4.0).
  const sps = [0x67, 0x64, 0x00, 0x28, 0xac, 0xd9];

  it('reads profile, constraints and level after a 4-byte start code', () => {
    expect(avcCodecOf(new Uint8Array([0, 0, 0, 1, ...sps]))).toBe('avc1.640028');
  });

  it('reads them after a 3-byte start code', () => {
    expect(avcCodecOf(new Uint8Array([0, 0, 1, ...sps]))).toBe('avc1.640028');
  });

  it('finds the SPS behind another NAL unit', () => {
    // An access unit delimiter (type 9) first, then the SPS.
    expect(avcCodecOf(new Uint8Array([0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, ...sps]))).toBe(
      'avc1.640028',
    );
  });

  it('pads and upper-cases the hex', () => {
    expect(avcCodecOf(new Uint8Array([0, 0, 1, 0x67, 0x42, 0xc0, 0x0a, 0x00]))).toBe('avc1.42C00A');
  });

  it('answers null without an SPS', () => {
    // A slice only (type 5, an IDR) - no codec string can be built from it.
    expect(avcCodecOf(new Uint8Array([0, 0, 0, 1, 0x65, 0x88, 0x84, 0x00, 0x10]))).toBeNull();
    expect(avcCodecOf(new Uint8Array([]))).toBeNull();
  });

  it('answers null for an SPS cut off before its level byte', () => {
    expect(avcCodecOf(new Uint8Array([0, 0, 1, 0x67, 0x64, 0x00]))).toBeNull();
  });
});
