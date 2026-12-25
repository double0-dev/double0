import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { join } from 'node:path';
import {
  claudeFreshness,
  parseCapture,
  resolveAgentDir,
  usageCaptureFileName,
  type UsageCapture,
} from '../main/usage/agent-usage-model';
import { whichOn } from './host-ops';
import { forgetHostUsageCapture } from './host-usage';
import type {
  UsageAskArgs,
  UsageAskResult,
  UsageCaptureEntry,
  UsageEvent,
  UsageGoneEvent,
  UsageListResult,
} from './usage-protocol';
import {
  accountEnv,
  askClaudeAuth,
  askCodexAccount,
  type AskOptions,
} from '../main/usage/usage-ask';

/**
 * The usage popover's host half:
 * the remote daemon watches the captures folder `host-usage.ts`
 * writes (`~/.double0/agent-usage/captures`), tells every client of its build
 * what is news (`usage` / `usage-gone`), answers `usageList` (an attaching
 * client's seed) and asks its own CLIs about an account (`usageAsk`).
 *
 * The laptop's rules, applied on the host so a status line repaint every
 * second never crosses the bridge:
 * - a Claude capture is news only when `claudeFreshness` moved for that pty
 *   (or its config dir changed - a resume under another account);
 * - a Codex capture when its pid or dir changed; its pid is judged HERE every
 *   rescan (`process.kill(pid, 0)` on the laptop means nothing for a host
 *   pid) and a dead one removes the capture.
 *
 * Pure node, never Electron: the remote daemon runs it.
 */

/** Backstop rescan (a missed watch event, a Codex that exited) - the laptop's RESCAN_MS. */
export const USAGE_RESCAN_MS = 30_000;
/** An account's CLI is asked no more often than this unless forced (the laptop's rule). */
export const USAGE_ASK_MIN_INTERVAL_MS = 60_000;

const CAPTURE_EXT = '.usage';

function ptyIdOfCapture(name: string): string | null {
  if (!name.endsWith(CAPTURE_EXT)) return null;
  try {
    return decodeURIComponent(name.slice(0, -CAPTURE_EXT.length));
  } catch {
    return null;
  }
}

/** Whether a process still runs (EPERM: it does, as another user). */
function pidAliveHere(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What makes a capture worth telling the laptop about (see the module doc). */
export function usageNewsKey(capture: UsageCapture): string {
  return capture.provider === 'claude'
    ? JSON.stringify(['claude', capture.dirEnv, claudeFreshness(capture.status)])
    : JSON.stringify(['codex', capture.dirEnv, capture.pid]);
}

export type HostUsageDeps = {
  /** The captures folder (`<root>/agent-usage/captures`). */
  dir: string;
  home: string;
  /** The daemon's login env (the CLIs are found on its PATH and run under it). */
  env: () => NodeJS.ProcessEnv;
  appVersion: string;
  rescanMs?: number;
  /** Set false to skip the watcher and timer (tests scan by hand). */
  live?: boolean;
  /**
   * Tests: the folder watch (node's `fs.watch` by default). A live test that
   * waited on real macOS file events failed every attempt on the loaded
   * release Mac (v0.7.4's check); it drives the events itself.
   */
  watchDir?: (dir: string, onChange: () => void) => FSWatcher;
  pidAlive?: (pid: number) => boolean;
  /**
   * Whether pty `ptyId` was this daemon's and is gone. A tab closed from the
   * laptop is KILLED, and the pty host drops a killed terminal without an
   * exit event - its capture (and table) would linger, still mapping the gone
   * tab to its account, while a child that ignored the hangup kept a Codex
   * pid "alive" (found live). Such a capture is removed. Only this
   * daemon's own ptys: the folder is shared by every build's daemon on the
   * host, and an older one may still run its terminals after an update.
   */
  isGone?: (ptyId: string) => boolean;
  now?: () => number;
  /** Tests: the two CLI exchanges. */
  askClaude?: (opts: AskOptions) => ReturnType<typeof askClaudeAuth>;
  askCodex?: (opts: AskOptions & { appVersion: string }) => ReturnType<typeof askCodexAccount>;
  which?: (bin: string, path: string | undefined) => string | null;
  log?: (message: string) => void;
};

type PtyState = { capture: UsageCapture; mtimeMs: number; news: string };

export type HostUsage = {
  /** Every current capture (re-read first). */
  list(): UsageListResult;
  ask(args: UsageAskArgs): Promise<UsageAskResult>;
  onEvent(listener: (ev: UsageEvent | UsageGoneEvent) => void): () => void;
  /** Read the folder now (the watcher and the timer call it). */
  scan(): void;
  dispose(): void;
};

export function createHostUsage(deps: HostUsageDeps): HostUsage {
  const log = deps.log ?? (() => undefined);
  const now = deps.now ?? Date.now;
  const pidAlive = deps.pidAlive ?? pidAliveHere;
  const which = deps.which ?? whichOn;
  const listeners = new Set<(ev: UsageEvent | UsageGoneEvent) => void>();
  const ptys = new Map<string, PtyState>();
  const seenMtime = new Map<string, number>();
  const lastAsked = new Map<string, number>();
  const lastAnswer = new Map<string, UsageAskResult>();
  const inflight = new Map<string, Promise<UsageAskResult>>();
  const children = new Set<{ kill: () => void }>();
  let disposed = false;

  const emit = (ev: UsageEvent | UsageGoneEvent): void => {
    for (const l of listeners) {
      try {
        l(ev);
      } catch (err) {
        log(`usage listener failed: ${String(err)}`);
      }
    }
  };

  const gone = (ptyId: string): void => {
    seenMtime.delete(ptyId);
    if (ptys.delete(ptyId)) emit({ type: 'usage-gone', ptyId });
  };

  const scan = (): void => {
    if (disposed) return;
    let names: string[];
    try {
      names = readdirSync(deps.dir);
    } catch {
      names = [];
    }
    const present = new Set<string>();
    for (const name of names) {
      const ptyId = ptyIdOfCapture(name);
      if (ptyId === null) continue;
      if (deps.isGone?.(ptyId)) {
        forgetHostUsageCapture(deps.dir, ptyId);
        continue;
      }
      present.add(ptyId);
      const path = join(deps.dir, name);
      let mtimeMs: number;
      try {
        mtimeMs = Math.round(statSync(path).mtimeMs);
      } catch {
        continue;
      }
      if (seenMtime.get(ptyId) === mtimeMs) continue;
      seenMtime.set(ptyId, mtimeMs);
      let capture: UsageCapture | null;
      try {
        capture = parseCapture(readFileSync(path, 'utf8'));
      } catch {
        capture = null;
      }
      // A partial write: its completion gets a later mtime and is read then.
      if (!capture) continue;
      const news = usageNewsKey(capture);
      const prev = ptys.get(ptyId);
      ptys.set(ptyId, { capture, mtimeMs, news });
      if (prev?.news !== news) emit({ type: 'usage', ptyId, capture, mtimeMs });
    }
    // A Codex that exited leaves its tab at the shell prompt, under no
    // account: judged here, where the pid means something.
    for (const [ptyId, st] of ptys) {
      if (st.capture.provider !== 'codex' || st.capture.pid === null) continue;
      if (pidAlive(st.capture.pid)) continue;
      const path = join(deps.dir, usageCaptureFileName(ptyId));
      try {
        // Only when the file still names that pid: a Codex started again in
        // the same tab wrote its own.
        if (parseCapture(readFileSync(path, 'utf8'))?.pid === st.capture.pid) {
          rmSync(path, { force: true });
        }
      } catch {
        // Gone already.
      }
      present.delete(ptyId);
    }
    for (const ptyId of [...ptys.keys()]) if (!present.has(ptyId)) gone(ptyId);
    for (const ptyId of [...seenMtime.keys()]) if (!present.has(ptyId)) seenMtime.delete(ptyId);
  };

  let watcher: FSWatcher | null = null;
  let timer: NodeJS.Timeout | null = null;
  let pending: NodeJS.Timeout | null = null;
  if (deps.live !== false) {
    try {
      mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
    } catch {
      // The rescan still finds it once something makes it.
    }
    try {
      watcher = (deps.watchDir ?? watch)(deps.dir, () => {
        if (pending || disposed) return;
        pending = setTimeout(() => {
          pending = null;
          scan();
        }, 100);
      });
      watcher.on('error', () => undefined);
    } catch {
      watcher = null;
    }
    timer = setInterval(scan, deps.rescanMs ?? USAGE_RESCAN_MS);
    timer.unref?.();
    scan();
  }

  /**
   * A folder the daemon may point a CLI at: under its home, or the config
   * dir a live capture names (a wrapper may pick one elsewhere). Anything
   * else a client names is refused.
   */
  const allowedDir = (provider: 'claude' | 'codex', dir: string): boolean => {
    if (dir === deps.home || dir.startsWith(`${deps.home.replace(/\/+$/, '')}/`)) return true;
    for (const st of ptys.values()) {
      if (
        st.capture.provider === provider &&
        resolveAgentDir(provider, st.capture.dirEnv, deps.home) === dir
      ) {
        return true;
      }
    }
    return false;
  };

  const ask = (a: UsageAskArgs): Promise<UsageAskResult> => {
    if (!allowedDir(a.provider, a.dir)) {
      return Promise.resolve({ ok: false, error: 'Not an account folder on this host' });
    }
    const key = `${a.provider}:${a.dir}:${a.explicitDir ? 'set' : 'unset'}`;
    const running = inflight.get(key);
    if (running) return running;
    const at = lastAsked.get(key);
    const cached = lastAnswer.get(key);
    // Throttled on the last ASK, not the last answer: a signed-out Codex
    // never answers, and every popover open would start another app server.
    if (!a.force && cached && at !== undefined && now() - at < USAGE_ASK_MIN_INTERVAL_MS) {
      return Promise.resolve(cached);
    }
    lastAsked.set(key, now());
    const job = (async (): Promise<UsageAskResult> => {
      const env = accountEnv(deps.env(), a.provider, a.dir, a.explicitDir);
      const bin = which(a.provider, env.PATH);
      if (!bin) {
        return {
          ok: false,
          error: `${a.provider === 'claude' ? 'Claude Code' : 'Codex'} CLI not found`,
          notFound: true,
        };
      }
      const track: AskOptions['track'] = (child) => {
        children.add(child);
        return () => children.delete(child);
      };
      const opts = { bin, env, cwd: deps.home, track };
      return a.provider === 'claude'
        ? await (deps.askClaude ?? askClaudeAuth)(opts)
        : await (deps.askCodex ?? askCodexAccount)({ ...opts, appVersion: deps.appVersion });
    })()
      .then((answer) => {
        lastAnswer.set(key, answer);
        return answer;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  };

  return {
    list: () => {
      scan();
      const captures: UsageCaptureEntry[] = [];
      for (const [ptyId, st] of ptys) {
        captures.push({ ptyId, capture: st.capture, mtimeMs: st.mtimeMs });
      }
      return { captures };
    },
    ask,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    scan,
    dispose: () => {
      disposed = true;
      watcher?.close();
      if (timer) clearInterval(timer);
      if (pending) clearTimeout(pending);
      for (const c of children) c.kill();
      children.clear();
      listeners.clear();
    },
  };
}
