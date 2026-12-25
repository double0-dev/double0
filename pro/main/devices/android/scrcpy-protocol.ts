/**
 * The scrcpy server's wire protocol, pure.
 * Version-locked: the server refuses any client version
 * but its own, so these encoders and parsers match SCRCPY_VERSION exactly
 * (read off the v5.0.1 sources: ControlMessageReader, DeviceMessageWriter,
 * Streamer). Big-endian throughout.
 */

export const SCRCPY_VERSION = '5.0.1';

// ---- video ---------------------------------------------------------------

export type VideoEvent =
  | { kind: 'session'; width: number; height: number }
  | { kind: 'packet'; config: boolean; key: boolean; pts: bigint; data: Uint8Array };

/**
 * The video socket after its dummy byte: a 64-byte device name, a u32 codec
 * id, then session packets (12 bytes, MSB set: width, height) and media
 * packets (a 12-byte header - flags and PTS in a u64, a u32 size - then the
 * payload). A reader over arbitrary chunk splits.
 */
export class ScrcpyVideoReader {
  private buf: Uint8Array = new Uint8Array(0);
  private stage: 'name' | 'codec' | 'packets' = 'name';
  deviceName: string | null = null;
  codec: string | null = null;

  constructor(private readonly maxPacket = 32 * 1024 * 1024) {}

  push(chunk: Uint8Array): VideoEvent[] {
    this.buf = this.buf.length ? concat(this.buf, chunk) : chunk;
    const out: VideoEvent[] = [];
    let at = 0;
    const left = (): number => this.buf.length - at;
    const view = (): DataView =>
      new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    for (;;) {
      if (this.stage === 'name') {
        if (left() < 64) break;
        this.deviceName = new TextDecoder()
          .decode(this.buf.subarray(at, at + 64))
          .replace(/\0+$/, '');
        at += 64;
        this.stage = 'codec';
        continue;
      }
      if (this.stage === 'codec') {
        if (left() < 4) break;
        this.codec = new TextDecoder('latin1')
          .decode(this.buf.subarray(at, at + 4))
          .replace(/^\0+/, '');
        at += 4;
        this.stage = 'packets';
        continue;
      }
      if (left() < 12) break;
      const v = view();
      const first = v.getUint8(at);
      if (first & 0x80) {
        out.push({ kind: 'session', width: v.getUint32(at + 4), height: v.getUint32(at + 8) });
        at += 12;
        continue;
      }
      const head = v.getBigUint64(at);
      const size = v.getUint32(at + 8);
      if (size > this.maxPacket) throw new Error(`video packet of ${size} bytes`);
      if (left() < 12 + size) break;
      out.push({
        kind: 'packet',
        config: (first & 0x40) !== 0,
        key: (first & 0x20) !== 0,
        pts: head & 0x1fffffffffffffffn,
        data: this.buf.slice(at + 12, at + 12 + size),
      });
      at += 12 + size;
    }
    this.buf = at ? this.buf.subarray(at) : this.buf;
    return out;
  }
}

// ---- control (client -> device) ------------------------------------------

export const ACTION = { down: 0, up: 1, move: 2 } as const;
/** scrcpy's pointer id for a finger that is not a mouse. */
const POINTER_FINGER = 0xfffffffffffffffen;

export function touchMessage(
  action: 'down' | 'up' | 'move',
  x: number,
  y: number,
  width: number,
  height: number,
  /** A second finger (a pinch) needs its own id; default: the one finger. */
  pointerId: bigint = POINTER_FINGER,
): Uint8Array {
  const b = new DataView(new ArrayBuffer(32));
  b.setUint8(0, 2);
  b.setUint8(1, ACTION[action]);
  b.setBigUint64(2, pointerId);
  b.setInt32(10, Math.round(x * width));
  b.setInt32(14, Math.round(y * height));
  b.setUint16(18, width);
  b.setUint16(20, height);
  b.setUint16(22, action === 'up' ? 0 : 0xffff);
  b.setUint32(24, 1); // action button: primary
  b.setUint32(28, action === 'up' ? 0 : 1); // buttons held
  return new Uint8Array(b.buffer);
}

export function keycodeMessage(
  action: 'down' | 'up',
  keycode: number,
  metaState = 0,
  repeat = 0,
): Uint8Array {
  const b = new DataView(new ArrayBuffer(14));
  b.setUint8(0, 0);
  b.setUint8(1, action === 'down' ? 0 : 1);
  b.setInt32(2, keycode);
  b.setInt32(6, repeat);
  b.setInt32(10, metaState);
  return new Uint8Array(b.buffer);
}

/** Injected as key events by the server: ASCII only (scrcpy's own limit is 300 bytes). */
export function textMessage(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 300) throw new Error('text message over 300 bytes');
  const out = new Uint8Array(5 + bytes.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, 1);
  v.setUint32(1, bytes.length);
  out.set(bytes, 5);
  return out;
}

export function setClipboardMessage(sequence: bigint, text: string, paste: boolean): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const out = new Uint8Array(14 + bytes.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, 9);
  v.setBigUint64(1, sequence);
  v.setUint8(9, paste ? 1 : 0);
  v.setUint32(10, bytes.length);
  out.set(bytes, 14);
  return out;
}

/** Ask for the device clipboard (answered by a CLIPBOARD device message). */
export function getClipboardMessage(): Uint8Array {
  return new Uint8Array([8, 0]);
}

/** The encoder restarts: a new session packet, codec config and keyframe follow. */
export function resetVideoMessage(): Uint8Array {
  return new Uint8Array([17]);
}

/** Add a pushed file to the media library (photos, videos). */
export function scanFileMessage(path: string): Uint8Array {
  const bytes = new TextEncoder().encode(path);
  const out = new Uint8Array(5 + bytes.length);
  const v = new DataView(out.buffer);
  v.setUint8(0, 22);
  v.setUint32(1, bytes.length);
  out.set(bytes, 5);
  return out;
}

// ---- device messages (device -> client) ------------------------------------

export type DeviceMessage =
  | { kind: 'clipboard'; text: string }
  | { kind: 'ack-clipboard'; sequence: bigint }
  | { kind: 'uhid-output'; id: number; data: Uint8Array };

export class DeviceMessageReader {
  private buf: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): DeviceMessage[] {
    this.buf = this.buf.length ? concat(this.buf, chunk) : chunk;
    const out: DeviceMessage[] = [];
    let at = 0;
    for (;;) {
      const left = this.buf.length - at;
      if (left < 1) break;
      const v = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
      const type = v.getUint8(at);
      if (type === 0) {
        if (left < 5) break;
        const len = v.getUint32(at + 1);
        if (left < 5 + len) break;
        out.push({
          kind: 'clipboard',
          text: new TextDecoder().decode(this.buf.subarray(at + 5, at + 5 + len)),
        });
        at += 5 + len;
      } else if (type === 1) {
        if (left < 9) break;
        out.push({ kind: 'ack-clipboard', sequence: v.getBigUint64(at + 1) });
        at += 9;
      } else if (type === 2) {
        if (left < 5) break;
        const len = v.getUint16(at + 3);
        if (left < 5 + len) break;
        out.push({
          kind: 'uhid-output',
          id: v.getUint16(at + 1),
          data: this.buf.slice(at + 5, at + 5 + len),
        });
        at += 5 + len;
      } else {
        throw new Error(`unknown device message ${type}`);
      }
    }
    this.buf = at ? this.buf.subarray(at) : this.buf;
    return out;
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const c = new Uint8Array(a.length + b.length);
  c.set(a, 0);
  c.set(b, a.length);
  return c;
}

/** The server's argv after `app_process / com.genymobile.scrcpy.Server`. */
export function serverArgs(scid: string, maxSize = 1600): string[] {
  return [
    SCRCPY_VERSION,
    `scid=${scid}`,
    'log_level=info',
    'tunnel_forward=true',
    'audio=false',
    'control=true',
    'video_codec=h264',
    `max_size=${maxSize}`,
    // Our own client clears the server's leftovers on exit.
    'cleanup=true',
    // Clipboard changes on the device come back as device messages.
    'clipboard_autosync=true',
    // The encoder repeats the last frame every 100 ms by default, so a still
    // screen never looked settled to an agent's action (every tap ran into
    // the cap). Once a second still sharpens a still screen.
    'video_codec_options=repeat-previous-frame-after:long=1000000',
  ];
}

// ---- keys --------------------------------------------------------------------

/** USB HID usage (keyboard page) -> Android KEYCODE_*. */
const HID_TO_KEYCODE: Record<number, number> = {
  0x28: 66, // enter
  0x58: 66,
  0x29: 111, // escape
  0x2a: 67, // backspace (DEL)
  0x2b: 61, // tab
  0x2c: 62, // space
  0x2d: 69, // minus
  0x2e: 70, // equals
  0x2f: 71, // [
  0x30: 72, // ]
  0x31: 73, // backslash
  0x33: 74, // ;
  0x34: 75, // '
  0x35: 68, // `
  0x36: 55, // ,
  0x37: 56, // .
  0x38: 76, // /
  0x39: 115, // caps lock
  0x4a: 122, // home (move home)
  0x4b: 92, // page up
  0x4c: 112, // forward delete
  0x4d: 123, // end (move end)
  0x4e: 93, // page down
  0x4f: 22, // right
  0x50: 21, // left
  0x51: 20, // down
  0x52: 19, // up
  0xe0: 113, // ctrl left
  0xe1: 59, // shift left
  0xe2: 57, // alt left
  0xe3: 117, // meta left
  0xe4: 114,
  0xe5: 60,
  0xe6: 58,
  0xe7: 118,
};
for (let i = 0; i < 26; i++) HID_TO_KEYCODE[0x04 + i] = 29 + i; // a..z
for (let i = 0; i < 9; i++) HID_TO_KEYCODE[0x1e + i] = 8 + i; // 1..9
HID_TO_KEYCODE[0x27] = 7; // 0
for (let i = 0; i < 12; i++) HID_TO_KEYCODE[0x3a + i] = 131 + i; // F1..F12

export function keycodeOfUsage(usage: number): number | null {
  return Object.hasOwn(HID_TO_KEYCODE, usage) ? HID_TO_KEYCODE[usage] : null;
}

/** META_* bits of a held modifier (HID usage), or 0. */
export function metaOfUsage(usage: number): number {
  switch (usage) {
    case 0xe1:
    case 0xe5:
      return 0x1 | 0x40; // shift + shift left
    case 0xe0:
    case 0xe4:
      return 0x1000 | 0x2000; // ctrl + ctrl left
    case 0xe2:
    case 0xe6:
      return 0x2 | 0x10; // alt + alt left
    case 0xe3:
    case 0xe7:
      // The Mac's command key: Android apps take Ctrl for select all, copy,
      // paste and undo, so it is sent as Ctrl.
      return 0x1000 | 0x2000;
    default:
      return 0;
  }
}

/** Hardware buttons -> KEYCODE_*. */
export const ANDROID_BUTTONS: Record<string, number> = {
  home: 3,
  back: 4,
  'app-switcher': 187,
  lock: 26,
  'volume-up': 24,
  'volume-down': 25,
};
