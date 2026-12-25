import { ipcMain } from 'electron';
import type { IpcRegistrar } from '@main/pro-ipc';
import { isTrustedSender } from '@main/ipc-util';
import { pathFor, runtimeFor, runtimeReady } from '@main/host-runtime';
import { detectCommands, type DetectFs, type DetectedGroup } from './command-detect';

/**
 * `commands:detect` - the Commands dock's DETECTED tab.
 * The parsing is `command-detect.ts`;
 * this only hands it the real filesystem - the one the path lives on
 * (host-runtime.ts).
 */
const CHANNELS = ['commands:detect'] as const;

/** A manifest bigger than this is not one a person wrote. */
const MAX_MANIFEST_BYTES = 1024 * 1024;

export const nodeDetectFs: DetectFs = {
  readText: async (path) => {
    try {
      const fs = runtimeFor(path).fs;
      const info = await fs.stat(path);
      if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) return null;
      return await fs.readFile(path, 'utf8');
    } catch {
      return null;
    }
  },
  listDirs: async (path) => {
    try {
      const entries = await runtimeFor(path).fs.readdir(path, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  },
  listFiles: async (path) => {
    try {
      const entries = await runtimeFor(path).fs.readdir(path, { withFileTypes: true });
      return entries.filter((e) => e.isFile()).map((e) => e.name);
    } catch {
      return [];
    }
  },
  exists: async (path) => {
    try {
      await runtimeFor(path).fs.lstat(path);
      return true;
    } catch {
      return false;
    }
  },
};

export type DetectResult = { groups: DetectedGroup[] } | { error: string; code: string };

export type CommandsIpcOptions = {
  /**
   * The platform a REMOTE root's commands run on (its host's: `npm` vs
   * `npm.cmd`, `osx` vs `linux` task overrides) - null for this machine's,
   * which keeps `process.platform`.
   */
  platformFor?: (root: string) => NodeJS.Platform | null;
  /**
   * Where `commands:detect` registers: Pro's registrar for the `commands`
   * feature. Default `ipcMain` -
   * what the module's own tests use.
   */
  ipc?: IpcRegistrar;
  /**
   * Whether the device tab is there for this computer's folders (turned
   * on): its run rows target the session's device.
   * A host's folder never - its
   * devices are not this computer's. Asked per scan.
   */
  devices?: () => boolean;
};

export function registerCommandsIpc(
  fs: DetectFs = nodeDetectFs,
  opts: CommandsIpcOptions = {},
): () => void {
  const ipc: IpcRegistrar = opts.ipc ?? ipcMain;
  ipc.handle('commands:detect', async (event, payload: { root?: unknown }) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender', code: 'EACCES' };
    const root = payload?.root;
    if (typeof root !== 'string' || root.includes('\0')) {
      return { error: 'Invalid path', code: 'EINVAL' };
    }
    // A project added a moment ago: its folder must not read as local.
    await runtimeReady();
    const path = pathFor(root);
    if (!path.isAbsolute(root)) {
      return { error: 'Invalid path', code: 'EINVAL' };
    }
    const runtime = runtimeFor(root);
    if (runtime.remote) {
      // A remote session's DETECTED tab reads the host's files.
      // A host that is away keeps the dock's last list: say so rather
      // than answer "nothing declared".
      try {
        await runtime.fs.stat(root);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === 'EHOSTDOWN') {
          return { error: 'Host is unreachable', code: 'EHOSTDOWN' } satisfies DetectResult;
        }
      }
      const platform = opts.platformFor?.(root) ?? 'linux';
      return { groups: await detectCommands(root, fs, platform, path) } satisfies DetectResult;
    }
    const devices = opts.devices?.() ?? false;
    return {
      groups: await detectCommands(root, fs, undefined, undefined, { devices }),
    } satisfies DetectResult;
  });
  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}
