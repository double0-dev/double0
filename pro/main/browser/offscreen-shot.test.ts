import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: class {} }));
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));

const { takeOffscreenShot } = await import('./offscreen-shot');
const { SHOT_MAX_PIXELS } = await import('./agent-driver');

/** A PNG header for a `width` x `height` image. */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(24);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** A window whose page is `pageHeight` CSS px tall; records what was done to it. */
function fakeWindow(pageHeight: unknown, opts: { load?: () => Promise<void> } = {}) {
  const log: string[] = [];
  let size = { w: 0, h: 0, scale: 0 };
  const make = vi.fn((w: number, h: number, scale: number) => {
    size = { w, h, scale };
    log.push(`make ${w}x${h}@${scale}`);
    return {
      webContents: {
        loadURL: vi.fn(async (url: string) => {
          log.push(`load ${url}`);
          await opts.load?.();
        }),
        executeJavaScript: vi.fn(async (code: string) =>
          code.includes('scrollHeight') ? pageHeight : 0,
        ),
        capturePage: vi.fn(async () => {
          log.push(`capture ${size.w}x${size.h}`);
          return { toPNG: () => png(size.w * size.scale, size.h * size.scale) };
        }),
      },
      setContentSize: (w: number, h: number) => {
        size = { ...size, w, h };
        log.push(`resize ${w}x${h}`);
      },
      dispose: async () => {
        log.push('dispose');
      },
    };
  });
  return { make, log };
}

const req = { url: 'http://localhost:5173/', width: 1440, height: 900, scale: 2, full: false };

describe('takeOffscreenShot', () => {
  it('renders the page at the asked size and density, then closes the window', async () => {
    const { make, log } = fakeWindow(5000);
    const shot = await takeOffscreenShot(req, make);
    expect(shot).toMatchObject({ width: 2880, height: 1800, cut: false });
    expect(log).toEqual([
      'make 1440x900@2',
      'load http://localhost:5173/',
      'capture 1440x900',
      'dispose',
    ]);
  });

  it('grows the window to the whole page for --full', async () => {
    const { make, log } = fakeWindow(5034.4);
    const shot = await takeOffscreenShot({ ...req, full: true }, make);
    expect(log).toContain('resize 1440x5035');
    expect(shot).toMatchObject({ width: 2880, height: 10070, cut: false });
  });

  it('cuts a page taller than one capture holds, and says so', async () => {
    const { make, log } = fakeWindow(50_000);
    const shot = await takeOffscreenShot({ ...req, full: true }, make);
    expect(log).toContain(`resize 1440x${SHOT_MAX_PIXELS / 2}`);
    expect(shot.cut).toBe(true);
  });

  it('never sizes the window off a height the page made up', async () => {
    // The page answers its own height; a string or NaN keeps the asked height.
    for (const bogus of ['99999', Number.NaN, null]) {
      const { make, log } = fakeWindow(bogus);
      await takeOffscreenShot({ ...req, full: true }, make);
      expect(log.some((l) => l.startsWith('resize'))).toBe(false);
    }
  });

  it('closes the window when the page fails to load', async () => {
    const { make, log } = fakeWindow(900, {
      load: async () => {
        throw Object.assign(new Error('net::ERR_CONNECTION_REFUSED'), {
          code: 'ERR_CONNECTION_REFUSED',
        });
      },
    });
    await expect(takeOffscreenShot(req, make)).rejects.toThrow(/did not load.*REFUSED/);
    expect(log.at(-1)).toBe('dispose');
  });

  it('takes a page that redirected while loading', async () => {
    const { make } = fakeWindow(900, {
      load: async () => {
        throw Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED' });
      },
    });
    await expect(takeOffscreenShot(req, make)).resolves.toMatchObject({ width: 2880 });
  });

  it('refuses a tab with no page, and anything not browsable', async () => {
    const { make } = fakeWindow(900);
    await expect(takeOffscreenShot({ ...req, url: 'about:blank' }, make)).rejects.toThrow(
      /no page/,
    );
    await expect(takeOffscreenShot({ ...req, url: 'file:///etc/passwd' }, make)).rejects.toThrow(
      /no page/,
    );
    expect(make).not.toHaveBeenCalled();
  });
});
