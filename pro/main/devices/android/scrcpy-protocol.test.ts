import { describe, expect, it } from 'vitest';
import {
  ANDROID_BUTTONS,
  DeviceMessageReader,
  getClipboardMessage,
  keycodeMessage,
  keycodeOfUsage,
  metaOfUsage,
  resetVideoMessage,
  scanFileMessage,
  ScrcpyVideoReader,
  SCRCPY_VERSION,
  serverArgs,
  setClipboardMessage,
  textMessage,
  touchMessage,
  type VideoEvent,
} from './scrcpy-protocol';

const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function deviceName(name: string): Uint8Array {
  const out = new Uint8Array(64);
  out.set(new TextEncoder().encode(name), 0);
  return out;
}

const codec = (): Uint8Array => new TextEncoder().encode('h264');

function sessionPacket(width: number, height: number): Uint8Array {
  const out = new Uint8Array(12);
  const v = view(out);
  v.setUint8(0, 0x80);
  v.setUint32(4, width);
  v.setUint32(8, height);
  return out;
}

function mediaPacket(
  pts: bigint,
  data: number[],
  flags: { config?: boolean; key?: boolean } = {},
): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = view(out);
  let head = pts;
  if (flags.config) head |= 1n << 62n;
  if (flags.key) head |= 1n << 61n;
  v.setBigUint64(0, head);
  v.setUint32(8, data.length);
  out.set(data, 12);
  return out;
}

/** Feeds `bytes` one byte at a time: the socket may split anywhere. */
function pushBytewise(reader: { push(c: Uint8Array): VideoEvent[] }, bytes: Uint8Array) {
  const events: VideoEvent[] = [];
  for (let i = 0; i < bytes.length; i++) events.push(...reader.push(bytes.subarray(i, i + 1)));
  return events;
}

describe('ScrcpyVideoReader', () => {
  const stream = concat(
    deviceName('Pixel 9'),
    codec(),
    sessionPacket(1080, 2400),
    mediaPacket(0n, [0, 0, 0, 1, 0x67], { config: true }),
    mediaPacket(1234n, [0, 0, 0, 1, 0x65, 0xaa], { key: true }),
    mediaPacket(5678n, [0, 0, 0, 1, 0x41]),
  );

  it('reads the name, codec, session and media packets over one-byte chunks', () => {
    const reader = new ScrcpyVideoReader();
    const events = pushBytewise(reader, stream);
    expect(reader.deviceName).toBe('Pixel 9');
    expect(reader.codec).toBe('h264');
    expect(events.map((e) => e.kind)).toEqual(['session', 'packet', 'packet', 'packet']);
    expect(events[0]).toEqual({ kind: 'session', width: 1080, height: 2400 });
    const [, cfg, key, delta] = events;
    expect(cfg).toMatchObject({ kind: 'packet', config: true, key: false, pts: 0n });
    expect(key).toMatchObject({ kind: 'packet', config: false, key: true, pts: 1234n });
    expect(delta).toMatchObject({ kind: 'packet', config: false, key: false, pts: 5678n });
    if (key.kind === 'packet') expect([...key.data]).toEqual([0, 0, 0, 1, 0x65, 0xaa]);
  });

  it('reads the same events from one chunk as from single bytes', () => {
    const whole = new ScrcpyVideoReader().push(stream);
    const bytewise = pushBytewise(new ScrcpyVideoReader(), stream);
    expect(bytewise).toEqual(whole);
  });

  it('masks the flag bits out of the PTS', () => {
    // A keyframe's PTS with the flag left in would read as a time ~2^61 us away.
    const reader = new ScrcpyVideoReader();
    reader.push(concat(deviceName('x'), codec()));
    const [e] = reader.push(mediaPacket(42n, [1], { config: true, key: true }));
    expect(e).toMatchObject({ config: true, key: true, pts: 42n });
  });

  it('keeps a packet payload intact after the buffer moves on', () => {
    // The payload is a copy: later chunks must not overwrite a frame still decoding.
    const reader = new ScrcpyVideoReader();
    const chunk = concat(deviceName('x'), codec(), mediaPacket(1n, [9, 8, 7]));
    const [e] = reader.push(chunk);
    chunk.fill(0);
    if (e.kind === 'packet') expect([...e.data]).toEqual([9, 8, 7]);
  });

  it('throws on a packet over maxPacket before waiting for its payload', () => {
    // A corrupt size must not make the reader buffer gigabytes.
    const reader = new ScrcpyVideoReader(16);
    reader.push(concat(deviceName('x'), codec()));
    const head = mediaPacket(1n, new Array(17).fill(0)).subarray(0, 12);
    expect(() => reader.push(head)).toThrow(/17 bytes/);
  });
});

describe('touchMessage', () => {
  it('is 32 bytes in the server layout, scaled to the frame size', () => {
    const m = touchMessage('down', 0.5, 0.25, 1080, 2400);
    expect(m).toHaveLength(32);
    const v = view(m);
    expect(v.getUint8(0)).toBe(2);
    expect(v.getUint8(1)).toBe(0);
    expect(v.getBigUint64(2)).toBe(0xfffffffffffffffen);
    expect(v.getInt32(10)).toBe(540);
    expect(v.getInt32(14)).toBe(600);
    expect(v.getUint16(18)).toBe(1080);
    expect(v.getUint16(20)).toBe(2400);
    expect(v.getUint16(22)).toBe(0xffff);
    expect(v.getUint32(24)).toBe(1);
    expect(v.getUint32(28)).toBe(1);
  });

  it('gives a second finger its own pointer id (a pinch)', () => {
    // Two contacts with one id read as one finger jumping between points.
    expect(view(touchMessage('down', 0.2, 0.5, 100, 200, 0n)).getBigUint64(2)).toBe(0n);
    expect(view(touchMessage('down', 0.8, 0.5, 100, 200, 1n)).getBigUint64(2)).toBe(1n);
  });

  it('presses on down and move, releases with zero pressure on up', () => {
    const move = view(touchMessage('move', 0.1, 0.1, 100, 200));
    expect(move.getUint8(1)).toBe(2);
    expect(move.getUint16(22)).toBe(0xffff);
    const up = view(touchMessage('up', 0.1, 0.1, 100, 200));
    expect(up.getUint8(1)).toBe(1);
    expect(up.getUint16(22)).toBe(0);
    expect(up.getUint32(28)).toBe(0);
  });
});

describe('control messages', () => {
  it('encodes a keycode in 14 bytes', () => {
    const m = keycodeMessage('up', 66, 0x1000, 2);
    expect(m).toHaveLength(14);
    const v = view(m);
    expect(v.getUint8(0)).toBe(0);
    expect(v.getUint8(1)).toBe(1);
    expect(v.getInt32(2)).toBe(66);
    expect(v.getInt32(6)).toBe(2);
    expect(v.getInt32(10)).toBe(0x1000);
    expect(view(keycodeMessage('down', 29)).getUint8(1)).toBe(0);
  });

  it('encodes text with its length and refuses more than 300 bytes', () => {
    const m = textMessage('hello');
    expect(view(m).getUint8(0)).toBe(1);
    expect(view(m).getUint32(1)).toBe(5);
    expect(new TextDecoder().decode(m.subarray(5))).toBe('hello');
    expect(() => textMessage('a'.repeat(300))).not.toThrow();
    // The server drops the whole message past its limit - say so instead.
    expect(() => textMessage('a'.repeat(301))).toThrow(/300/);
    // Bytes, not characters: 151 two-byte letters are 302 bytes.
    expect(() => textMessage('é'.repeat(151))).toThrow(/300/);
  });

  it('encodes a clipboard set with sequence, paste flag and UTF-8 text', () => {
    const text = 'Order 🚀 sent';
    const bytes = new TextEncoder().encode(text);
    const m = setClipboardMessage(7n, text, true);
    const v = view(m);
    expect(m).toHaveLength(14 + bytes.length);
    expect(v.getUint8(0)).toBe(9);
    expect(v.getBigUint64(1)).toBe(7n);
    expect(v.getUint8(9)).toBe(1);
    expect(v.getUint32(10)).toBe(bytes.length);
    expect(new TextDecoder().decode(m.subarray(14))).toBe(text);
    expect(view(setClipboardMessage(1n, 'x', false)).getUint8(9)).toBe(0);
  });

  it('encodes clipboard get, video reset and file scan', () => {
    expect([...getClipboardMessage()]).toEqual([8, 0]);
    expect([...resetVideoMessage()]).toEqual([17]);
    const path = '/sdcard/Download/acme.png';
    const m = scanFileMessage(path);
    expect(view(m).getUint8(0)).toBe(22);
    expect(view(m).getUint32(1)).toBe(path.length);
    expect(new TextDecoder().decode(m.subarray(5))).toBe(path);
  });
});

describe('DeviceMessageReader', () => {
  const clipboard = (text: string): Uint8Array => {
    const bytes = new TextEncoder().encode(text);
    const out = new Uint8Array(5 + bytes.length);
    view(out).setUint32(1, bytes.length);
    out.set(bytes, 5);
    return out;
  };
  const ack = (seq: bigint): Uint8Array => {
    const out = new Uint8Array(9);
    view(out).setUint8(0, 1);
    view(out).setBigUint64(1, seq);
    return out;
  };
  const uhid = (id: number, data: number[]): Uint8Array => {
    const out = new Uint8Array(5 + data.length);
    const v = view(out);
    v.setUint8(0, 2);
    v.setUint16(1, id);
    v.setUint16(3, data.length);
    out.set(data, 5);
    return out;
  };

  it('reads clipboard, ack and uhid output messages', () => {
    const r = new DeviceMessageReader();
    const out = r.push(concat(clipboard('Emma 🚀'), ack(42n), uhid(3, [1, 2])));
    expect(out[0]).toEqual({ kind: 'clipboard', text: 'Emma 🚀' });
    expect(out[1]).toEqual({ kind: 'ack-clipboard', sequence: 42n });
    expect(out[2]).toMatchObject({ kind: 'uhid-output', id: 3 });
    if (out[2].kind === 'uhid-output') expect([...out[2].data]).toEqual([1, 2]);
  });

  it('waits for a message split across chunks', () => {
    const r = new DeviceMessageReader();
    const bytes = concat(clipboard('acme'), ack(5n));
    const got = [];
    for (let i = 0; i < bytes.length; i++) got.push(...r.push(bytes.subarray(i, i + 1)));
    expect(got).toEqual([
      { kind: 'clipboard', text: 'acme' },
      { kind: 'ack-clipboard', sequence: 5n },
    ]);
  });

  it('throws on an unknown message type', () => {
    // The stream has no lengths for unknown types: guessing would misread everything after.
    expect(() => new DeviceMessageReader().push(new Uint8Array([9, 0, 0]))).toThrow(/9/);
  });
});

describe('serverArgs', () => {
  it('starts with the version and asks for a forward tunnel, control and no audio', () => {
    const args = serverArgs('0a1b2c3d');
    // The server refuses a client whose version is not its own.
    expect(args[0]).toBe(SCRCPY_VERSION);
    expect(args).toContain('scid=0a1b2c3d');
    expect(args).toContain('tunnel_forward=true');
    expect(args).toContain('audio=false');
    expect(args).toContain('control=true');
    expect(args).toContain('max_size=1600');
    expect(serverArgs('x', 800)).toContain('max_size=800');
  });
});

describe('keys', () => {
  it('maps HID usages to Android keycodes', () => {
    expect(keycodeOfUsage(0x04)).toBe(29); // a
    expect(keycodeOfUsage(0x1d)).toBe(54); // z
    expect(keycodeOfUsage(0x1e)).toBe(8); // 1
    expect(keycodeOfUsage(0x26)).toBe(16); // 9
    expect(keycodeOfUsage(0x27)).toBe(7); // 0
    expect(keycodeOfUsage(0x28)).toBe(66); // enter
    expect(keycodeOfUsage(0x58)).toBe(66); // keypad enter
    expect(keycodeOfUsage(0x52)).toBe(19); // up
    expect(keycodeOfUsage(0x51)).toBe(20); // down
    expect(keycodeOfUsage(0x50)).toBe(21); // left
    expect(keycodeOfUsage(0x4f)).toBe(22); // right
  });

  it('answers null for a usage outside the table', () => {
    for (const usage of [0, 0x03, 0x100, -1, 1.5, Number.NaN])
      expect(keycodeOfUsage(usage)).toBeNull();
  });

  it('sends the command key as Ctrl', () => {
    // Android apps take Ctrl for select all, copy, paste and undo: a Meta bit
    // would make the Mac's command shortcuts do nothing on the device.
    expect(metaOfUsage(0xe3)).toBe(metaOfUsage(0xe0));
    expect(metaOfUsage(0xe7)).toBe(0x1000 | 0x2000);
    expect(metaOfUsage(0xe1)).toBe(0x1 | 0x40);
    expect(metaOfUsage(0xe2)).toBe(0x2 | 0x10);
    expect(metaOfUsage(0x04)).toBe(0);
  });

  it('names the hardware buttons', () => {
    expect(ANDROID_BUTTONS).toEqual({
      home: 3,
      back: 4,
      'app-switcher': 187,
      lock: 26,
      'volume-up': 24,
      'volume-down': 25,
    });
  });
});
