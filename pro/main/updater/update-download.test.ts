import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { DownloadItem, Session } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DownloadCancelledError,
  markInstallerExecutable,
  sha512Base64,
  sha512Matches,
  startDownload,
  uniqueDownloadPath,
} from './update-download';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'double0-dl-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('sha512Base64', () => {
  it('hashes a file the way electron-builder writes sha512 into the feed', async () => {
    const p = join(dir, 'a.bin');
    writeFileSync(p, 'hello installer');
    const expected = createHash('sha512').update('hello installer').digest('base64');
    await expect(sha512Base64(p)).resolves.toBe(expected);
  });
  it('rejects for a missing file', async () => {
    await expect(sha512Base64(join(dir, 'nope'))).rejects.toBeTruthy();
  });
});

describe('sha512Matches', () => {
  it('ignores padding and whitespace differences but nothing else', () => {
    expect(sha512Matches('abc==', 'abc')).toBe(true);
    expect(sha512Matches(' abc=\n', 'abc==')).toBe(true);
    expect(sha512Matches('abc', 'abd')).toBe(false);
  });
});

describe('uniqueDownloadPath', () => {
  it('uses the plain name when free and suffixes " (n)" before the extension otherwise', async () => {
    const taken = new Set([join(dir, 'x.dmg'), join(dir, 'x (2).dmg')]);
    const exists = async (p: string): Promise<boolean> => taken.has(p);
    await expect(uniqueDownloadPath(dir, 'y.dmg', exists)).resolves.toBe(join(dir, 'y.dmg'));
    await expect(uniqueDownloadPath(dir, 'x.dmg', exists)).resolves.toBe(join(dir, 'x (3).dmg'));
  });
  it('checks the real filesystem by default', async () => {
    writeFileSync(join(dir, 'z.exe'), '');
    await expect(uniqueDownloadPath(dir, 'z.exe')).resolves.toBe(join(dir, 'z (2).exe'));
  });
});

describe('startDownload', () => {
  /** A `Session` with just the surface startDownload touches, plus a way to emit will-download. */
  const fakeSession = (): {
    session: Session;
    downloaded: string[];
    emitWillDownload: (item: DownloadItem) => void;
    listeners: () => number;
  } => {
    const emitter = new EventEmitter();
    const downloaded: string[] = [];
    const session = {
      on: (ev: string, fn: (...a: unknown[]) => void) => emitter.on(ev, fn),
      removeListener: (ev: string, fn: (...a: unknown[]) => void) => emitter.removeListener(ev, fn),
      downloadURL: (url: string) => {
        downloaded.push(url);
      },
    } as unknown as Session;
    return {
      session,
      downloaded,
      emitWillDownload: (item) => emitter.emit('will-download', {}, item),
      listeners: () => emitter.listenerCount('will-download'),
    };
  };
  // `saved` records setSavePath (DownloadItem's own `savePath` is a string field).
  const fakeItem = (urls: string[]): DownloadItem & { saved: string | null } => {
    const item = new EventEmitter() as unknown as DownloadItem & { saved: string | null };
    item.saved = null;
    item.getURLChain = () => urls;
    item.getURL = () => urls[urls.length - 1];
    item.setSavePath = (p: string) => {
      item.saved = p;
    };
    item.getTotalBytes = () => 0;
    item.getReceivedBytes = () => 0;
    item.cancel = () => item.emit('done', {}, 'cancelled');
    return item;
  };

  it('downloads the file and claims the matching item by its URL chain, redirects included', async () => {
    const s = fakeSession();
    const handle = startDownload({
      session: s.session,
      url: 'https://github.example/r/x.dmg',
      name: 'x.dmg',
      dir,
      sha512: null,
      onProgress: () => undefined,
    });
    expect(s.downloaded).toEqual(['https://github.example/r/x.dmg']);
    // Somebody else's download on the same session is ignored.
    s.emitWillDownload(fakeItem(['https://other.example/y.zip']));
    expect(s.listeners()).toBe(1);
    const item = fakeItem(['https://github.example/r/x.dmg', 'https://files.example/x.dmg?sig=1']);
    s.emitWillDownload(item);
    expect(s.listeners()).toBe(0);
    // The save path is set only after uniqueDownloadPath's real disk check
    // returns, which a single timer tick does not guarantee on a loaded
    // machine (the release check job flaked here) - wait for it instead.
    await vi.waitFor(() => expect(item.saved).toBe(join(dir, 'x.dmg')));
    item.emit('done', {}, 'completed');
    await expect(handle.done).resolves.toBe(join(dir, 'x.dmg'));
  });
  it('cancelling before the transfer shows up cancels it as it does', async () => {
    const s = fakeSession();
    const handle = startDownload({
      session: s.session,
      url: 'u',
      name: 'x.dmg',
      dir,
      sha512: null,
      onProgress: () => undefined,
    });
    handle.cancel();
    s.emitWillDownload(fakeItem(['u']));
    await expect(handle.done).rejects.toBeInstanceOf(DownloadCancelledError);
    expect(s.listeners()).toBe(0);
  });
});

describe('markInstallerExecutable', () => {
  it('makes a downloaded AppImage executable and leaves other installers alone', async () => {
    // Chromium saves without the exec bit; "Open installer" had nothing to run.
    const setMode = vi.fn<(path: string, mode: number) => Promise<void>>(async () => {});
    await markInstallerExecutable('/home/emmaw/Downloads/double0-desktop-0.6.3.AppImage', setMode);
    expect(setMode).toHaveBeenCalledWith(
      '/home/emmaw/Downloads/double0-desktop-0.6.3.AppImage',
      0o755,
    );
    setMode.mockClear();
    await markInstallerExecutable('/home/emmaw/Downloads/double0-desktop_0.6.3_amd64.deb', setMode);
    await markInstallerExecutable('C:\\Users\\emmaw\\Downloads\\double0-setup.exe', setMode);
    expect(setMode).not.toHaveBeenCalled();
  });
});
