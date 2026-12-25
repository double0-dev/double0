import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { whichOn } from './host-ops';
import { registryEntry } from '../../src/main/language-registry';
import type { LspInstallArgs, LspInstallResult } from '../../src/main/daemon/protocol';

/**
 * An npm language server installed on a remote host, into
 * `~/.double0/language-servers/<id>/<version>/`, the same layout the laptop
 * keeps under its userData (language-server-install.ts) - the package at the
 * root, its locked deps flat in `node_modules`, a `manifest.json` naming the
 * entry script. Every tarball is fetched on the host (`curl` / `wget` / node's
 * fetch), or taken from a body the laptop relayed with `transferPut` when the
 * host has no egress; each one's npm integrity (sha512) is checked HERE
 * whichever way it came, then unpacked with the host's `tar` into a
 * `.partial` folder renamed into place - a failed install leaves nothing.
 * Pure node; the test drives it with real tarballs.
 */

export type LspInstallDeps = {
  /** `~/.double0`. */
  root: string;
  /** The env a download runs with (proxies come from the host's login env). */
  env?: () => Record<string, string>;
  /** Fetch a URL's bytes on the host (throws when it cannot - ENOEGRESS). */
  download?: (url: string) => Promise<Buffer>;
  /** Unpack a `.tgz` into `dir`, dropping its top folder (`package/`). */
  extract?: (file: string, dir: string) => Promise<void>;
  /** Downloads at once. */
  concurrency?: number;
  log?: (message: string) => void;
};

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

const run = (file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> =>
  new Promise((done, fail) => {
    execFile(
      file,
      args,
      { encoding: 'buffer', timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: MAX_TARBALL_BYTES, env },
      (err, stdout) => (err ? fail(err) : done(stdout)),
    );
  });

/** The host's own downloader: curl, else wget, else node's fetch. */
export function hostDownloader(env: () => Record<string, string>) {
  return async (url: string): Promise<Buffer> => {
    const e = env();
    const curl = whichOn('curl', e.PATH);
    if (curl) return run(curl, ['-fsSL', '--max-time', '120', '--', url], e);
    const wget = whichOn('wget', e.PATH);
    if (wget) return run(wget, ['-q', '-O', '-', '--timeout=120', '--', url], e);
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
}

const hostExtract = async (file: string, dir: string): Promise<void> => {
  await run('tar', ['-xzf', file, '-C', dir, '--strip-components=1']);
};

/** Whether `body` is what npm's `integrity` (`sha512-<base64>`) names. */
export function integrityMatches(body: Buffer, integrity: string): boolean {
  const dash = integrity.indexOf('-');
  if (dash < 0) return false;
  const algo = integrity.slice(0, dash);
  if (algo !== 'sha512' && algo !== 'sha384' && algo !== 'sha256') return false;
  return createHash(algo).update(body).digest('base64') === integrity.slice(dash + 1);
}

/** `<root>/language-servers/<id>/<version>` - always under that folder, or a throw. */
export function hostServerDir(root: string, languageId: string, version: string): string {
  const base = resolve(root, 'language-servers');
  const dir = resolve(base, languageId, version);
  if (!dir.startsWith(`${base}${sep}`)) throw new Error('invalid install folder');
  return dir;
}

class InstallError extends Error {
  constructor(
    message: string,
    readonly code: 'EINTEGRITY' | 'ENOEGRESS' | 'EINSTALL',
  ) {
    super(message);
  }
}

export async function installLanguageServerOnHost(
  args: LspInstallArgs,
  take: (transferId: string) => Buffer | null,
  progress: (done: number, total: number) => void,
  deps: LspInstallDeps,
): Promise<LspInstallResult> {
  const entry = registryEntry(args.languageId);
  if (!entry || entry.server.installType !== 'npm' || entry.server.version !== args.version) {
    return { ok: false, error: 'Not installable', code: 'EINSTALL' };
  }
  const spec = entry.server;
  const download = deps.download ?? hostDownloader(deps.env ?? (() => ({})));
  const extract = deps.extract ?? hostExtract;
  let finalDir: string;
  try {
    finalDir = hostServerDir(deps.root, args.languageId, args.version);
  } catch (err) {
    return { ok: false, error: String(err), code: 'EINSTALL' };
  }
  const staging = `${finalDir}.partial`;
  const total = args.tarballs.length;
  let done = 0;
  // A relayed body is taken once, up front: a failure later must not leave
  // it in the daemon's transfer store.
  const relayed = args.tarballs.map((t) => (t.transferId ? take(t.transferId) : undefined));

  try {
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true, mode: 0o755 });
    progress(done, total);

    const fetchOne = async (i: number): Promise<void> => {
      const t = args.tarballs[i];
      let body: Buffer | null | undefined = relayed[i];
      if (t.transferId && !body) throw new InstallError('The download did not arrive.', 'EINSTALL');
      if (!body) {
        try {
          body = await download(t.url);
        } catch (err) {
          deps.log?.(`language server download failed: ${t.url}: ${String(err)}`);
          throw new InstallError('This host cannot reach the npm registry.', 'ENOEGRESS');
        }
      }
      if (!integrityMatches(body, t.integrity)) {
        throw new InstallError(`Integrity mismatch for ${t.name}`, 'EINTEGRITY');
      }
      // The package itself at the root, every locked dep flat in node_modules.
      const dir = i === 0 ? staging : join(staging, 'node_modules', t.name);
      if (!resolve(dir).startsWith(resolve(staging))) {
        throw new InstallError('invalid package name', 'EINSTALL');
      }
      await mkdir(dir, { recursive: true });
      const file = join(staging, `.double0-download-${i}.tgz`);
      await writeFile(file, body, { mode: 0o600 });
      try {
        await extract(file, dir);
      } catch (err) {
        throw new InstallError(`Could not unpack ${t.name}: ${String(err)}`, 'EINSTALL');
      } finally {
        await rm(file, { force: true });
      }
      done += 1;
      progress(done, total);
    };

    // The package first (deps unpack below it), then the deps a few at a time.
    await fetchOne(0);
    const queue = args.tarballs.map((_, i) => i).slice(1);
    let failure: unknown = null;
    const workers = Array.from(
      { length: Math.min(deps.concurrency ?? 4, queue.length) },
      async () => {
        while (failure === null) {
          const i = queue.shift();
          if (i === undefined) return;
          try {
            await fetchOne(i);
          } catch (err) {
            failure ??= err;
          }
        }
      },
    );
    await Promise.all(workers);
    if (failure !== null) throw failure;

    // The entry comes from the package's own bin map (the laptop's rule).
    const pkg = JSON.parse(await readFile(join(staging, 'package.json'), 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const binEntry =
      typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.[spec.entryBin] ?? pkg.bin?.[spec.package]);
    if (!binEntry) throw new InstallError(`No bin entry '${spec.entryBin}'`, 'EINSTALL');
    if (!resolve(staging, binEntry).startsWith(`${resolve(staging)}${sep}`)) {
      throw new InstallError('invalid bin entry', 'EINSTALL');
    }
    await writeFile(
      join(staging, 'manifest.json'),
      JSON.stringify({ package: spec.package, version: spec.version, entry: binEntry }, null, 2),
    );
    await rm(finalDir, { recursive: true, force: true });
    await rename(staging, finalDir);
    return { ok: true };
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (err instanceof InstallError) return { ok: false, error: err.message, code: err.code };
    return { ok: false, error: err instanceof Error ? err.message : String(err), code: 'EINSTALL' };
  }
}
