/**
 * A device's live screen in this window:
 * main hands a message port over (re-posted by the preload
 * through `window`), each message is one H.264 access unit, WebCodecs decodes
 * it and the newest frame is drawn on the tab's canvas. Acks go back over the
 * port so main can cut a window that falls behind to the next keyframe.
 */

/** The preload's message tag (pro/preload/devices.ts › DEVICE_PORT_MESSAGE). */
const PORT_MESSAGE = 'd0-device-port';
const ACK_EVERY = 4;

type PortWaiter = (port: MessagePort, info: { width: number; height: number }) => void;
const waiters = new Map<string, PortWaiter>();
let listening = false;

function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('message', (ev: MessageEvent) => {
    if (ev.source !== window || ev.origin !== window.location.origin) return;
    const data = ev.data as {
      type?: unknown;
      info?: { deviceId?: unknown; width?: unknown; height?: unknown };
    };
    if (data?.type !== PORT_MESSAGE || !ev.ports[0]) return;
    const id = typeof data.info?.deviceId === 'string' ? data.info.deviceId : null;
    const w = id ? waiters.get(id) : undefined;
    if (!w) {
      ev.ports[0].close();
      return;
    }
    w(ev.ports[0], {
      width: Number(data.info?.width) || 0,
      height: Number(data.info?.height) || 0,
    });
  });
}

export type StreamStatus = { state: 'connecting' | 'live' | 'error'; message?: string };

/**
 * Show `deviceId` on `canvas` until the returned stop is called. `onStatus`
 * reports progress; `onFrameSize` the decoded frame's size (the canvas's
 * aspect follows it - the helper scales the display down to 1600 px).
 */
export function startDeviceStream(
  deviceId: string,
  canvas: HTMLCanvasElement,
  onStatus: (s: StreamStatus) => void,
  onFrameSize: (w: number, h: number) => void,
): () => void {
  listen();
  const api = window.api?.devices;
  let stopped = false;
  let port: MessagePort | null = null;
  let decoder: VideoDecoder | null = null;
  let configuredCodec: string | null = null;
  let waitingKey = true;
  let drawn = 0;
  let pendingFrame: VideoFrame | null = null;
  let raf = 0;
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  const draw = (): void => {
    raf = 0;
    const f = pendingFrame;
    pendingFrame = null;
    if (!f || !ctx) return f?.close();
    if (canvas.width !== f.displayWidth || canvas.height !== f.displayHeight) {
      canvas.width = f.displayWidth;
      canvas.height = f.displayHeight;
      onFrameSize(f.displayWidth, f.displayHeight);
    }
    ctx.drawImage(f, 0, 0);
    f.close();
  };

  const makeDecoder = (codec: string): VideoDecoder => {
    decoder?.close();
    const d = new VideoDecoder({
      output: (frame) => {
        if (stopped) return frame.close();
        // Only the newest frame is drawn; one per animation frame.
        pendingFrame?.close();
        pendingFrame = frame;
        if (!raf) raf = requestAnimationFrame(draw);
        if (drawn++ === 0) onStatus({ state: 'live' });
      },
      error: () => {
        // A broken stream: start over at a keyframe, asked for now - the
        // next one on its own can be seconds away (a frozen picture).
        waitingKey = true;
        configuredCodec = null;
        port?.postMessage({ keyframe: true });
      },
    });
    d.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' });
    configuredCodec = codec;
    return d;
  };

  const onMessage = (ev: MessageEvent): void => {
    if (stopped) return;
    const m = ev.data as { seq: number; key: boolean; codec: string | null; data: Uint8Array };
    if (!m || !m.data) return;
    if (
      m.key &&
      m.codec &&
      (m.codec !== configuredCodec || !decoder || decoder.state === 'closed')
    ) {
      decoder = makeDecoder(m.codec);
      waitingKey = true;
    }
    if (!decoder || decoder.state !== 'configured') return;
    if (waitingKey && !m.key) return;
    waitingKey = false;
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: m.key ? 'key' : 'delta',
          timestamp: m.seq * 1000,
          data: m.data,
        }),
      );
    } catch {
      waitingKey = true;
    }
    if (m.seq % ACK_EVERY === 0 || m.key) port?.postMessage({ ack: m.seq });
  };

  // Nothing drawn yet: ask for a keyframe again. A still screen sends no
  // frame of its own, so one keyframe lost on the way (a stream restarted
  // under it) left the tab on "Waiting for the screen" for good.
  const nudge = window.setInterval(() => {
    if (drawn > 0) return window.clearInterval(nudge);
    if (port) {
      waitingKey = true;
      port.postMessage({ keyframe: true });
    }
  }, 1500);

  waiters.set(deviceId, (p) => {
    if (stopped) return p.close();
    port?.close();
    port = p;
    port.onmessage = onMessage;
    port.start();
  });
  onStatus({ state: 'connecting' });
  void api
    ?.subscribe(deviceId)
    .then((r) => {
      if (!stopped && 'error' in r) onStatus({ state: 'error', message: r.error });
    })
    .catch((e: unknown) => onStatus({ state: 'error', message: String(e) }));

  return () => {
    stopped = true;
    window.clearInterval(nudge);
    if (waiters.get(deviceId)) waiters.delete(deviceId);
    if (raf) cancelAnimationFrame(raf);
    pendingFrame?.close();
    port?.close();
    try {
      decoder?.close();
    } catch {
      // already closed
    }
    void api?.unsubscribe(deviceId);
  };
}
