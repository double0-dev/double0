import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { DownloadItem, Session } from 'electron';

/**
 * Downloading an installer into the user's Downloads folder - the hand-install
 * stand-in for electron-updater's own download, which stays off by decision
 * rather than because the builds are unsigned (see `updater.ts`).
 * Chromium does the transfer
 * (`session.downloadURL` → `will-download`); we pin the save path, relay
 * progress, and verify the sha512 the feed advertises before calling it ready.
 *
 * Everything Electron-free lives in exported helpers so the checksum,
 * save-path logic is unit-tested without a browser session.
 */

/** Base64 sha512 of a file, streamed - the encoding electron-builder writes. */
export async function sha512Base64(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('base64')));
  });
}

/** True when `actual` matches `expected` ignoring base64 padding/whitespace. */
export function sha512Matches(expected: string, actual: string): boolean {
  const norm = (s: string): string => s.replace(/\s+/g, '').replace(/=+$/, '');
  return norm(expected) === norm(actual);
}

/**
 * `dir/name`, or `dir/name (2)` … when the name is taken - a user who downloads
 * twice should not have the first file silently overwritten mid-install.
 */
export async function uniqueDownloadPath(
  dir: string,
  name: string,
  exists: (p: string) => Promise<boolean> = fileExists,
): Promise<string> {
  const ext = extname(name);
  const stem = basename(name, ext);
  let candidate = join(dir, name);
  for (let n = 2; await exists(candidate); n++) {
    candidate = join(dir, `${stem} (${n})${ext}`);
  }
  return candidate;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export type DownloadHandle = {
  /** Cancels the transfer; `done` then rejects with a `cancelled` error. */
  cancel: () => void;
  /** Resolves with the verified file path. */
  done: Promise<string>;
};

export class DownloadCancelledError extends Error {
  constructor() {
    super('Download cancelled');
    this.name = 'DownloadCancelledError';
  }
}

/**
 * Start downloading `url` into `dir` as `name` on `session`. The
 * `will-download` listener is attached per call and
 * detached as soon as the matching item appears, so unrelated downloads on the
 * same session are untouched.
 */
export function startDownload(opts: {
  session: Session;
  url: string;
  name: string;
  dir: string;
  sha512: string | null;
  onProgress: (received: number, total: number | null) => void;
}): DownloadHandle {
  let item: DownloadItem | null = null;
  let cancelled = false;

  const done = new Promise<string>((resolve, reject) => {
    const onWillDownload = (_e: Electron.Event, candidate: DownloadItem): void => {
      // GitHub redirects to its file host: the chain still names our URL.
      const chain = candidate.getURLChain();
      const urls = chain.length > 0 ? chain : [candidate.getURL()];
      if (!urls.includes(opts.url)) return;
      opts.session.removeListener('will-download', onWillDownload);
      item = candidate;
      if (cancelled) {
        candidate.cancel();
        reject(new DownloadCancelledError());
        return;
      }
      void uniqueDownloadPath(opts.dir, opts.name).then((savePath) => {
        candidate.setSavePath(savePath);
        candidate.on('updated', () => {
          const total = candidate.getTotalBytes();
          opts.onProgress(candidate.getReceivedBytes(), total > 0 ? total : null);
        });
        candidate.once('done', (_ev, state) => {
          if (state === 'cancelled') {
            reject(new DownloadCancelledError());
            return;
          }
          if (state !== 'completed') {
            reject(new Error('The download was interrupted'));
            return;
          }
          void verifyAndResolve(savePath);
        });
      });
    };

    const verifyAndResolve = async (savePath: string): Promise<void> => {
      if (!opts.sha512) {
        resolve(savePath);
        return;
      }
      try {
        const actual = await sha512Base64(savePath);
        if (!sha512Matches(opts.sha512, actual)) {
          await unlink(savePath).catch(() => undefined);
          reject(new Error("The downloaded file didn't match the release checksum - try again"));
          return;
        }
        resolve(savePath);
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Could not verify the download'));
      }
    };

    opts.session.on('will-download', onWillDownload);
    try {
      opts.session.downloadURL(opts.url);
    } catch (err) {
      opts.session.removeListener('will-download', onWillDownload);
      reject(err instanceof Error ? err : new Error('Could not start the download'));
    }
  });

  return {
    cancel: () => {
      cancelled = true;
      item?.cancel();
    },
    done,
  };
}

/**
 * A downloaded AppImage is the program itself, and Chromium saves files
 * without the executable bit: "Open installer" then had nothing to run (or
 * handed the file to an archive manager). Mark it executable; any other
 * installer opens through its own handler and is left alone.
 */
export async function markInstallerExecutable(
  path: string,
  setMode: (path: string, mode: number) => Promise<void> = chmod,
): Promise<void> {
  if (path.toLowerCase().endsWith('.appimage')) await setMode(path, 0o755);
}
