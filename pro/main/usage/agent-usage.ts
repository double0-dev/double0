import { app, type BrowserWindow } from 'electron';
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { isTrustedSender } from '@main/ipc-util';
import type { IpcRegistrar } from '@main/pro-ipc';
import { findOnPath, resolveUserPath } from '@main/user-path';
import { setEnvPath } from '@main/env-path';
import {
  accountKey,
  accountLabel,
  claudeFreshness,
  claudeWindows,
  effectiveStatusLine,
  fromMsysPath,
  machineAccountKey,
  mergeWindows,
  msysPath,
  parseCapture,
  resolveAgentDir,
  sortAccounts,
  statusLineMap,
  type StatusLineConfig,
  type UsageAccount,
  type UsageCapture,
  type UsageSnapshot,
  usageCaptureFileName,
} from './agent-usage-model';
import { accountEnv, askClaudeAuth, askCodexAccount } from './usage-ask';
import {
  usageEventOf,
  usageListOf,
  type UsageAskArgs,
  type UsageEvent,
  type UsageGoneEvent,
} from '../../daemon/usage-protocol';

/**
 * Usage limits for the status bar popover - main's side (the model and every
 * format live in agent-usage-model.ts).
 *
 * Main owns one folder, `<userData>/agent-usage/`: `captures/` holds a file per
 * pty that the injected Claude status line and the `codex` shim write (which
 * account the tab's agent runs under, plus Claude's rate limits), and
 * `accounts.json` remembers every account seen with its last known numbers, so
 * an account whose agent is not running still shows where it stood. The
 * captures folder is watched; each new capture updates its account and the pty
 * → account map, and every change is broadcast as a whole snapshot
 * (`usage:changed`) - small enough, and the renderer never merges. A capture
 * that changes nothing (a status line repaint) is neither broadcast nor saved.
 *
 * Claude's numbers only arrive with its status line (nothing is fetched: no
 * login token is ever read). Codex has no status line, so its app server is
 * asked (`account/rateLimits/read`) per CODEX_HOME: when a Codex tab first
 * reports in, every few minutes while one is open, and on the popover's
 * refresh.
 *
 * A tab is mapped to an account while its agent runs: Claude's SessionEnd hook
 * removes the capture when the CLI exits (claude-status-hooks.ts), and a Codex
 * capture goes once the pid it names has exited.
 */

const CHANNELS = ['usage:get', 'usage:refresh'] as const;

/**
 * An account's CLI (`codex app-server`, `claude auth status`) is asked no more
 * often than this, answered or not, unless the refresh is forced.
 */
const ASK_MIN_INTERVAL_MS = 60_000;
/** Background Codex poll while a Codex tab is open. */
const CODEX_POLL_MS = 5 * 60_000;
/** Backstop rescan of the captures folder (a missed watch event, an exited Codex). */
const RESCAN_MS = 30_000;

// --- the capture folder (used by launch-materialize.ts at launch, before any IPC)

let rootOverride: string | null = null;
let homeOverride: string | null = null;

function usageRoot(): string {
  return rootOverride ?? join(app.getPath('userData'), 'agent-usage');
}

function home(): string {
  return homeOverride ?? homedir();
}

function capturesDir(): string | null {
  const dir = join(usageRoot(), 'captures');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return null;
  }
}

const CAPTURE_EXT = '.usage';

function captureFileName(ptyId: string): string {
  return usageCaptureFileName(ptyId);
}

function ptyIdOfCapture(name: string): string | null {
  if (!name.endsWith(CAPTURE_EXT)) return null;
  try {
    return decodeURIComponent(name.slice(0, -CAPTURE_EXT.length));
  } catch {
    return null;
  }
}

function readCapture(path: string): UsageCapture | null {
  try {
    return parseCapture(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Whether a process still runs (EPERM: it does, as another user). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The user's own status line for one Claude config dir, as seen from `cwd`. */
function userStatusLine(configDir: string, cwd: string): StatusLineConfig | null {
  return effectiveStatusLine([
    readJson(join(cwd, '.claude', 'settings.local.json')),
    readJson(join(cwd, '.claude', 'settings.json')),
    readJson(join(configDir, 'settings.json')),
  ]);
}

/**
 * The `CLAUDE_CONFIG_DIR` values a pty's Claude may run under, as the status
 * line script will spell them: unset (`$HOME/.claude`), the app's own env, the
 * sibling `~/.claude-*` folders a wrapper usually points at, and every value an
 * agent has reported before. An unlisted one is added when its first capture
 * names it.
 */
const reportedClaudeDirs = new Set<string>();

function candidateClaudeDirs(): string[] {
  const h = home();
  const dirs = new Set<string>([join(h, '.claude')]);
  const fromEnv = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (fromEnv) dirs.add(fromEnv);
  try {
    for (const entry of readdirSync(h, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.claude[-_.]/.test(entry.name)) dirs.add(join(h, entry.name));
    }
  } catch {
    // An unreadable home only costs the pre-seeded rows.
  }
  for (const d of reportedClaudeDirs) dirs.add(d);
  return [...dirs];
}

/**
 * What each pty's lookup table was built from: the config dirs it has a row
 * for, and the directory whose project settings it read - the launch cwd until
 * the agent reports where it runs (`cd app && claude-personal` starts Claude,
 * and so its project settings, one folder down).
 */
const tables = new Map<string, { dirs: Set<string>; cwd: string }>();

function writeStatusLineTable(
  ptyId: string,
  captureFile: string,
  cwd: string,
  dirs: string[],
): void {
  const folder = join(captureFile, '..');
  const base = captureFileName(ptyId);
  try {
    for (const name of readdirSync(folder)) {
      if (name.startsWith(`${base}.statusline.`)) rmSync(join(folder, name), { force: true });
    }
    const rows: Array<{ dir: string; commandFile: string }> = [];
    const files = new Map<string, string>();
    for (const raw of dirs) {
      const line = userStatusLine(resolveAgentDir('claude', raw, home()), cwd);
      if (!line) continue;
      let commandFile = files.get(line.command);
      if (!commandFile) {
        commandFile = join(folder, `${base}.statusline.${files.size}`);
        writeFileSync(commandFile, line.command, { encoding: 'utf8', mode: 0o600 });
        files.set(line.command, commandFile);
      }
      rows.push({ dir: raw, commandFile });
      // Under Git Bash (Claude Code on Windows) the script spells the default
      // dir `$HOME/.claude` as `/c/Users/…/.claude`.
      const msys = process.platform === 'win32' ? msysPath(raw) : null;
      if (msys) rows.push({ dir: msys, commandFile });
    }
    const table = `${captureFile}.statusline`;
    writeFileSync(`${table}.tmp`, statusLineMap(rows), { encoding: 'utf8', mode: 0o600 });
    renameSync(`${table}.tmp`, table);
    tables.set(ptyId, { dirs: new Set(dirs), cwd });
  } catch {
    // Without a table the script prints nothing - the agent itself is unaffected.
  }
}

/**
 * Set a pty up for usage capture: its capture file path (handed to the agent
 * as $DOUBLE0_USAGE_FILE) and the status line lookup table beside it. Called
 * by the launch materialiser (launch-materialize.ts) for every launch that gets our Claude settings or the shims;
 * null when the folder cannot be created (the launch goes ahead without).
 */
export function prepareUsageCapture(ptyId: string, cwd: string): string | null {
  const dir = capturesDir();
  if (!dir) return null;
  const file = join(dir, captureFileName(ptyId));
  // A new launch starts unattributed, whatever an earlier pty of this id said.
  try {
    rmSync(file, { force: true });
  } catch {
    // The agent's first capture replaces it.
  }
  writeStatusLineTable(ptyId, file, cwd, candidateClaudeDirs());
  return file;
}

/**
 * A pty is gone (its shell exited, or its tab closed): remove its capture file
 * and status line table. The watcher then drops it from the pty → account map.
 */
/** The folder of the status line captures (the session daemon reads them too). */
export function usageCapturesDir(): string {
  return join(usageRoot(), 'captures');
}

/** Where a pty's status line capture is written (null when the folder can't be made). */
export function usageCapturePath(ptyId: string): string | null {
  const dir = capturesDir();
  return dir ? join(dir, captureFileName(ptyId)) : null;
}

export function forgetUsageCapture(ptyId: string): void {
  tables.delete(ptyId);
  const dir = join(usageRoot(), 'captures');
  const base = captureFileName(ptyId);
  try {
    for (const name of readdirSync(dir)) {
      if (name === base || name.startsWith(`${base}.`)) rmSync(join(dir, name), { force: true });
    }
  } catch {
    // No folder, nothing to forget.
  }
}

// --- accounts ------------------------------------------------------------------

const windowSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.number().nullable(),
});

const accountSchema = z.object({
  key: z.string(),
  hostId: z.string().nullable().optional(),
  provider: z.enum(['claude', 'codex']),
  dir: z.string(),
  explicitDir: z.boolean(),
  label: z.string(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  windows: z.array(windowSchema),
  updatedAt: z.number().nullable(),
  error: z.string().nullable(),
});

const storeSchema = z.object({ version: z.literal(1), accounts: z.array(accountSchema) });

export type AgentUsageHost = {
  /** The `usage:*` handlers' registrar (the feature's gate; a test hands in ipcMain's stub). */
  ipc: IpcRegistrar;
  /** Every live renderer window (snapshot broadcast). */
  windows: () => Iterable<BrowserWindow>;
  /** Override `<userData>/agent-usage` (tests). */
  root?: string;
  /** Override the home dir the default config dirs hang off (tests). */
  home?: string;
  /** Override the CLI lookup (tests hand in fake binaries). */
  findBinary?: (name: 'claude' | 'codex') => Promise<string | null>;
  /** Override the clock (tests). */
  now?: () => number;
  /** Set false to skip the background timers (tests drive refreshes by hand). */
  timers?: boolean;
  /**
   * The terminals alive at startup (the session daemon's, once it answered):
   * their captures are kept, every other capture on disk is swept. Absent =
   * sweep everything (no pty survives the app without the daemon).
   */
  liveTerminalIds?: () => Promise<string[]>;
  /**
   * Remote hosts' usage:
   * their daemons watch the captures on the host and ask the host's CLIs;
   * this module files them under accounts keyed by machine. Absent = this
   * computer only.
   */
  hosts?: HostUsageSource;
};

/** What main's host manager offers the usage popover (index.ts wires it). */
export type HostUsageSource = {
  /** A host's `usage` / `usage-gone` events (unchecked - parsed here). */
  onEvent(listener: (hostId: string, ev: unknown) => void): () => void;
  /** A host's daemon of this build attached (first connect, every reconnect). */
  onAttached(listener: (hostId: string) => void): () => void;
  /** A host left the store: its accounts go too. */
  onRemoved(listener: (hostId: string) => void): () => void;
  /** `usage` = connected and its daemon answers usage; `old` = connected, cap missing; `down`. */
  state(hostId: string): 'usage' | 'old' | 'down';
  list(hostId: string): Promise<unknown>;
  ask(hostId: string, args: UsageAskArgs): Promise<unknown>;
  label(hostId: string): string;
  /** The host's home folder (its facts) - where its default config dirs hang off. */
  home(hostId: string): string | null;
};

const askAnswerSchema = z.union([
  z.object({
    ok: z.literal(true),
    email: z.string().nullable(),
    plan: z.string().nullable(),
    windows: z.array(windowSchema).max(16).optional(),
    error: z.string().max(500).optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string().max(500), notFound: z.boolean().optional() }),
]);

/** The Claude account a pty's agent last reported, while the usage watch runs. */
let ptyAccountLookup: ((ptyId: string) => UsageAccount | null) | null = null;
/** Every account the usage watch knows, while it runs. */
let accountsLookup: (() => UsageAccount[]) | null = null;

/**
 * The Claude login used most recently on a machine (`hostId` null = this
 * computer), for a draft whose session's terminals name none: the app's own
 * environment is the unset default login, which a user who runs a
 * `CLAUDE_CONFIG_DIR` alias may not have used (or kept signed in) for weeks -
 * every such draft failed on "OAuth session expired" (2026-11-24). One whose
 * last read failed is skipped.
 */
export function latestClaudeAccount(hostId: string | null): UsageAccount | null {
  let best: UsageAccount | null = null;
  for (const a of accountsLookup?.() ?? []) {
    if (a.provider !== 'claude' || (a.hostId ?? null) !== hostId || a.error) continue;
    if (a.updatedAt !== null && (best === null || a.updatedAt > (best.updatedAt ?? 0))) best = a;
  }
  return best;
}

/**
 * The Claude login a tab's agent runs under - the first of `ptyIds` whose
 * capture names a Claude account - so a commit message draft
 * (pro/main/ship/) runs under the same account. Null without a usage watch
 * (an app without extensions, the feature locked) or with no Claude capture among them.
 */
export function claudeAccountOfPtys(ptyIds: readonly string[]): UsageAccount | null {
  if (!ptyAccountLookup) return null;
  for (const id of ptyIds) {
    const a = ptyAccountLookup(id);
    if (a?.provider === 'claude') return a;
  }
  return null;
}

const accountListeners = new Set<(accounts: UsageAccount[]) => void>();

/**
 * Every account change, with the whole list (usage insights record the plan
 * windows' history from it).
 */
export function onUsageAccounts(listener: (accounts: UsageAccount[]) => void): () => void {
  accountListeners.add(listener);
  return () => accountListeners.delete(listener);
}

export function registerAgentUsageIpc(host: AgentUsageHost): () => void {
  rootOverride = host.root ?? null;
  homeOverride = host.home ?? null;
  const now = host.now ?? Date.now;
  const findBinary = host.findBinary ?? ((name) => findOnPath(name));
  const storePath = join(usageRoot(), 'accounts.json');

  const accounts = new Map<string, UsageAccount>();
  const ptys = new Map<string, string>();
  /** Pty → mtime of the capture last read for it. */
  const seenMtime = new Map<string, number>();
  /** Pty → the pid its Codex capture names (the shim execs the CLI, so it is the CLI's). */
  const codexPids = new Map<string, number>();
  /** Pty → `claudeFreshness` of its last Claude capture with limits. */
  const freshness = new Map<string, string>();
  /** Account → when its CLI was last asked, answered or not (see ASK_MIN_INTERVAL_MS). */
  const lastAsked = new Map<string, number>();
  const codexInflight = new Map<string, Promise<void>>();
  const children = new Set<ChildProcess>();
  const track = (child: ChildProcess): (() => void) => {
    children.add(child);
    return () => children.delete(child);
  };
  /** Pty → the host its capture came from (remote ptys; the local scan never drops them). */
  const hostPtys = new Map<string, string>();
  let disposed = false;
  const lookup = (ptyId: string): UsageAccount | null => {
    const key = ptys.get(ptyId);
    return key ? (accounts.get(key) ?? null) : null;
  };
  ptyAccountLookup = lookup;
  const listAccounts = (): UsageAccount[] => [...accounts.values()];
  accountsLookup = listAccounts;

  // A capture on disk whose pty is gone belongs to an earlier run - a crash or
  // a force quit never reached forgetUsageCapture. Drop those: an old capture
  // would map a reopened tab to an account before its agent said anything, and
  // orphaned tables would pile up. A pty the session daemon kept running
  // keeps its capture - its agent is still
  // the account the tab runs under. Without a daemon every pty died with the
  // app, so the live set is empty and everything goes.
  const captures = capturesDir();
  if (captures) {
    const sweep = (live: Set<string>): void => {
      if (disposed) return;
      try {
        for (const name of readdirSync(captures)) {
          const owner = ptyIdOfCapture(name.replace(/\.statusline(\..*)?$/, ''));
          if (owner !== null && live.has(owner)) continue;
          rmSync(join(captures, name), { force: true });
        }
      } catch {
        // What is left is overwritten or ignored.
      }
    };
    if (host.liveTerminalIds) {
      void host.liveTerminalIds().then(
        (ids) => sweep(new Set(ids)),
        () => sweep(new Set()),
      );
    } else {
      sweep(new Set());
    }
  }

  const stored = storeSchema.safeParse(readJson(storePath));
  if (stored.success) {
    for (const a of stored.data.accounts) {
      accounts.set(a.key, a);
      if (a.provider === 'claude') reportedClaudeDirs.add(a.dir);
    }
  }

  const snapshot = (): UsageSnapshot => ({
    accounts: sortAccounts([...accounts.values()]),
    ptys: Object.fromEntries(ptys),
  });

  let written: string | null = null;
  const writeStore = (): void => {
    const body = JSON.stringify({ version: 1, accounts: [...accounts.values()] }, null, 2);
    // A pty mapping or a repeated answer changes nothing the file keeps.
    if (body === written) return;
    try {
      mkdirSync(usageRoot(), { recursive: true, mode: 0o700 });
      writeFileSync(`${storePath}.tmp`, body, { encoding: 'utf8', mode: 0o600 });
      renameSync(`${storePath}.tmp`, storePath);
      written = body;
    } catch {
      // Losing the cache only costs the last-known numbers after a restart.
    }
  };

  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  const persist = (): void => {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writeStore();
    }, 500);
  };

  const broadcast = (): void => {
    if (disposed) return;
    const snap = snapshot();
    for (const w of host.windows()) {
      if (!w.isDestroyed()) w.webContents.send('usage:changed', snap);
    }
  };

  const changed = (): void => {
    persist();
    broadcast();
    // Usage insights keep the plan windows' history.
    const list = [...accounts.values()];
    for (const listener of accountListeners) listener(list);
  };

  const update = (key: string, patch: Partial<UsageAccount>): void => {
    const prev = accounts.get(key);
    if (!prev) return;
    accounts.set(key, { ...prev, ...patch });
    changed();
  };

  /** The home a machine's default config dirs hang off (a host's, from its facts). */
  const homeOf = (hostId: string | null): string =>
    hostId ? (host.hosts?.home(hostId) ?? '~') : home();

  const ensureAccount = (
    capture: UsageCapture,
    hostId: string | null = null,
  ): { account: UsageAccount; created: boolean } => {
    const h = homeOf(hostId);
    const dir = resolveAgentDir(capture.provider, capture.dirEnv, h);
    const explicitDir = capture.dirEnv.trim() !== '';
    const key = machineAccountKey(hostId, accountKey(capture.provider, dir, explicitDir, h));
    const existing = accounts.get(key);
    if (existing) return { account: existing, created: false };
    const account: UsageAccount = {
      key,
      ...(hostId ? { hostId } : {}),
      provider: capture.provider,
      dir,
      explicitDir,
      label: accountLabel(capture.provider, dir, explicitDir, h),
      email: null,
      plan: null,
      windows: [],
      updatedAt: null,
      error: null,
    };
    accounts.set(key, account);
    return { account, created: true };
  };

  const due = (key: string, force: boolean): boolean => {
    const at = lastAsked.get(key);
    return force || at === undefined || now() - at >= ASK_MIN_INTERVAL_MS;
  };

  /** Env for asking a CLI about one account: the user's PATH, the account's dir var as the agent had it. */
  const cliEnv = async (a: UsageAccount): Promise<NodeJS.ProcessEnv> =>
    accountEnv(
      setEnvPath({ ...process.env }, await resolveUserPath()),
      a.provider,
      a.dir,
      a.explicitDir,
    );

  /**
   * A host account is asked through its host's daemon, which runs the host's
   * own CLI - never a CLI on this machine. Null when
   * nothing was asked (the host's daemon predates `usage`); a host that is
   * away keeps the account's numbers and says so.
   */
  const askHost = async (
    a: UsageAccount,
    force: boolean,
  ): Promise<z.infer<typeof askAnswerSchema> | null> => {
    const hosts = host.hosts;
    if (!hosts || !a.hostId) return null;
    const state = hosts.state(a.hostId);
    if (state === 'old') return null;
    const label = hosts.label(a.hostId);
    if (state === 'down') return { ok: false, error: `${label} is unreachable` };
    try {
      const parsed = askAnswerSchema.safeParse(
        await hosts.ask(a.hostId, {
          provider: a.provider,
          dir: a.dir,
          explicitDir: a.explicitDir,
          force,
        }),
      );
      if (!parsed.success) return { ok: false, error: `${label} did not answer` };
      const answer = parsed.data;
      if (!answer.ok && answer.notFound) {
        const name = a.provider === 'claude' ? 'Claude Code' : 'Codex';
        return { ok: false, error: `${name} CLI not found on ${label}` };
      }
      return answer;
    } catch (err) {
      return {
        ok: false,
        error:
          (err as NodeJS.ErrnoException | null)?.code === 'EHOSTDOWN'
            ? `${label} is unreachable`
            : `${label} did not answer`,
      };
    }
  };

  /**
   * Email + plan for a Claude account (`claude auth status --json`): once per
   * run from a capture, again from a refresh while still unknown (throttled
   * like Codex: an API-key login never has an email) - and never twice at
   * once.
   */
  const claudeInflight = new Map<string, Promise<void>>();
  const askClaude = (key: string, force = false): Promise<void> => {
    const running = claudeInflight.get(key);
    if (running) return running;
    const a = accounts.get(key);
    if (!a) return Promise.resolve();
    lastAsked.set(key, now());
    const job = (async () => {
      let info:
        { ok: true; email: string | null; plan: string | null } | { ok: false; error: string };
      if (a.hostId) {
        const answer = await askHost(a, force);
        if (!answer || disposed) return;
        // A host that is away keeps the numbers and says so; any other
        // failure of `claude auth status` stays silent, as locally.
        if (!answer.ok) {
          if (/ is unreachable$/.test(answer.error)) update(key, { error: answer.error });
          return;
        }
        info = answer;
      } else {
        const bin = await findBinary('claude');
        if (!bin || disposed) return;
        info = await askClaudeAuth({ bin, env: await cliEnv(a), cwd: home(), track });
      }
      if (info.ok && !disposed) {
        const cur = accounts.get(key);
        update(key, {
          email: info.email ?? cur?.email ?? null,
          plan: info.plan ?? cur?.plan ?? null,
        });
      }
    })().finally(() => claudeInflight.delete(key));
    claudeInflight.set(key, job);
    return job;
  };

  /** One `codex app-server` exchange: handshake, account, rate limits - then the child is killed. */
  const askCodex = (key: string, force: boolean): Promise<void> => {
    const running = codexInflight.get(key);
    if (running) return running;
    const a = accounts.get(key);
    // Throttled on the last ASK, not the last answer: a signed-out Codex never
    // answers, and every popover open would spawn another app server.
    if (!a || !due(key, force)) return Promise.resolve();
    lastAsked.set(key, now());
    const job = (async () => {
      let answer: Awaited<ReturnType<typeof askHost>>;
      if (a.hostId) {
        answer = await askHost(a, force);
        if (!answer) return;
      } else {
        const bin = await findBinary('codex');
        if (disposed) return;
        if (!bin) {
          update(key, { error: 'Codex CLI not found' });
          return;
        }
        answer = await askCodexAccount({
          bin,
          env: await cliEnv(a),
          cwd: home(),
          appVersion: app.getVersion(),
          track,
        });
      }
      if (disposed) return;
      if (!answer.ok) {
        update(key, { error: answer.error });
        return;
      }
      if (answer.windows === undefined) {
        update(key, { email: answer.email, plan: answer.plan, error: answer.error ?? null });
        return;
      }
      const t = now();
      update(key, {
        email: answer.email,
        plan: answer.plan,
        windows: mergeWindows(accounts.get(key)?.windows ?? [], answer.windows, t),
        updatedAt: t,
        error: null,
      });
    })().finally(() => codexInflight.delete(key));
    codexInflight.set(key, job);
    return job;
  };

  /** Take in one capture; true when the snapshot changed. */
  const applyCapture = (
    ptyId: string,
    capture: UsageCapture,
    mtime: number,
    hostId: string | null = null,
  ): boolean => {
    const { account: a, created } = ensureAccount(capture, hostId);
    const changed = created || ptys.get(ptyId) !== a.key;
    ptys.set(ptyId, a.key);
    if (capture.provider === 'codex') {
      freshness.delete(ptyId);
      // A host's Codex pid is judged on the host (host-usage-watch.ts).
      if (capture.pid !== null && !hostId) codexPids.set(ptyId, capture.pid);
      else codexPids.delete(ptyId);
      void askCodex(a.key, false);
      return changed;
    }
    codexPids.delete(ptyId);
    if (hostId) return applyClaudeLimits(ptyId, capture, mtime, a) || changed;
    const raw = capture.dirEnv.trim() || join(home(), '.claude');
    const table = tables.get(ptyId);
    // Git Bash's `$PWD` (`/c/work/app`) on Windows; main reads project settings off it.
    const reportedCwd = process.platform === 'win32' ? fromMsysPath(capture.cwd) : capture.cwd;
    const cwd = reportedCwd || table?.cwd;
    if (cwd && (!reportedClaudeDirs.has(raw) || !table?.dirs.has(raw) || table.cwd !== cwd)) {
      reportedClaudeDirs.add(raw);
      const dir = capturesDir();
      if (dir) {
        writeStatusLineTable(ptyId, join(dir, captureFileName(ptyId)), cwd, candidateClaudeDirs());
      }
    }
    return applyClaudeLimits(ptyId, capture, mtime, a) || changed;
  };

  /**
   * A Claude capture's limits, when they are news for that pty (its
   * `claudeFreshness` moved) and newer than what the account holds; the
   * account's email / plan asked once per run. True when the account changed.
   */
  const applyClaudeLimits = (
    ptyId: string,
    capture: UsageCapture,
    mtime: number,
    a: UsageAccount,
  ): boolean => {
    let changed = false;
    const windows = claudeWindows(capture.status);
    const fresh = claudeFreshness(capture.status);
    if (windows && fresh !== freshness.get(ptyId)) {
      freshness.set(ptyId, fresh);
      if (mtime > (a.updatedAt ?? 0)) {
        accounts.set(a.key, {
          ...a,
          windows: mergeWindows(a.windows, windows, now()),
          updatedAt: mtime,
          error: null,
        });
        changed = true;
      }
    }
    if (!lastAsked.has(a.key)) void askClaude(a.key);
    return changed;
  };

  /** Read every capture that changed since the last scan. */
  const scan = (): void => {
    if (disposed) return;
    const dir = capturesDir();
    if (!dir) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    let touched = false;
    const present = new Set<string>();
    for (const name of names) {
      const ptyId = ptyIdOfCapture(name);
      if (ptyId === null) continue;
      present.add(ptyId);
      const path = join(dir, name);
      let mtime: number;
      try {
        mtime = Math.round(statSync(path).mtimeMs);
      } catch {
        continue;
      }
      if (seenMtime.get(ptyId) === mtime) continue;
      seenMtime.set(ptyId, mtime);
      const capture = readCapture(path);
      if (capture && applyCapture(ptyId, capture, mtime)) touched = true;
    }
    // A Codex that has exited leaves its tab at the shell prompt, under no
    // account. After the reads above, so a Codex started again in the same tab
    // is judged by its own new pid.
    for (const [ptyId, pid] of codexPids) {
      if (pidAlive(pid)) continue;
      const path = join(dir, captureFileName(ptyId));
      try {
        if (readCapture(path)?.pid === pid) rmSync(path, { force: true });
      } catch {
        // Dropped from the map all the same.
      }
      present.delete(ptyId);
    }
    for (const ptyId of [...ptys.keys()]) {
      // A host's ptys come and go with its events (and `usageList`).
      if (hostPtys.has(ptyId)) continue;
      if (!present.has(ptyId)) {
        ptys.delete(ptyId);
        seenMtime.delete(ptyId);
        codexPids.delete(ptyId);
        freshness.delete(ptyId);
        touched = true;
      }
    }
    if (touched) changed();
  };

  let scanTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleScan = (): void => {
    if (scanTimer || disposed) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scan();
    }, 100);
  };

  let watcher: FSWatcher | null = null;
  if (captures) {
    try {
      watcher = watch(captures, () => scheduleScan());
      watcher.on('error', () => undefined);
    } catch {
      watcher = null;
    }
  }
  scan();

  const intervals: Array<ReturnType<typeof setInterval>> = [];
  if (host.timers !== false) {
    intervals.push(setInterval(scan, RESCAN_MS));
    // Only accounts a live tab runs under: one Codex try must not mean an app
    // server spawned every few minutes forever.
    intervals.push(
      setInterval(() => {
        for (const key of new Set(ptys.values())) {
          if (accounts.get(key)?.provider === 'codex') void askCodex(key, false);
        }
      }, CODEX_POLL_MS),
    );
  }

  // --- remote hosts ------------------------------------

  /** A host's pty mapping goes (its account and last numbers stay, as locally). */
  const dropHostPty = (ptyId: string): boolean => {
    hostPtys.delete(ptyId);
    freshness.delete(ptyId);
    return ptys.delete(ptyId);
  };

  const onHostUsage = (hostId: string, raw: unknown): void => {
    if (disposed) return;
    const ev: UsageEvent | UsageGoneEvent | null = usageEventOf(raw);
    if (!ev) return;
    if (ev.type === 'usage-gone') {
      if (hostPtys.get(ev.ptyId) === hostId && dropHostPty(ev.ptyId)) changed();
      return;
    }
    // A pty id another machine reports already is not this host's to take.
    if (ptys.has(ev.ptyId) && hostPtys.get(ev.ptyId) !== hostId) return;
    hostPtys.set(ev.ptyId, hostId);
    if (applyCapture(ev.ptyId, ev.capture, ev.mtimeMs, hostId)) changed();
  };

  /**
   * A host's daemon attached: what it holds now replaces this host's pty
   * mappings (a capture that vanished while away is dropped), and an
   * "unreachable" error it left on its accounts goes.
   */
  const hostAttached = async (hostId: string): Promise<void> => {
    const hosts = host.hosts;
    if (!hosts || disposed) return;
    let touched = false;
    for (const a of accounts.values()) {
      if (a.hostId === hostId && a.error && / is unreachable$/.test(a.error)) {
        accounts.set(a.key, { ...a, error: null });
        touched = true;
      }
    }
    if (hosts.state(hostId) === 'usage') {
      let listed: ReturnType<typeof usageListOf> | null;
      try {
        listed = usageListOf(await hosts.list(hostId));
      } catch {
        listed = null;
      }
      if (listed && !disposed) {
        const live = new Set(listed.captures.map((c) => c.ptyId));
        for (const [ptyId, h] of [...hostPtys]) {
          if (h === hostId && !live.has(ptyId) && dropHostPty(ptyId)) touched = true;
        }
        for (const c of listed.captures) {
          if (ptys.has(c.ptyId) && hostPtys.get(c.ptyId) !== hostId) continue;
          hostPtys.set(c.ptyId, hostId);
          if (applyCapture(c.ptyId, c.capture, c.mtimeMs, hostId)) touched = true;
        }
      }
    }
    if (touched) changed();
  };

  const hostRemoved = (hostId: string): void => {
    let touched = false;
    for (const [ptyId, h] of [...hostPtys]) if (h === hostId && dropHostPty(ptyId)) touched = true;
    for (const [key, a] of [...accounts]) {
      if (a.hostId === hostId) {
        accounts.delete(key);
        lastAsked.delete(key);
        touched = true;
      }
    }
    if (touched) changed();
  };

  const offHosts: Array<() => void> = [];
  if (host.hosts) {
    offHosts.push(host.hosts.onEvent(onHostUsage));
    offHosts.push(host.hosts.onAttached((hostId) => void hostAttached(hostId)));
    offHosts.push(host.hosts.onRemoved(hostRemoved));
  }

  /**
   * Re-read the captures, ask Codex again (every account whose home still
   * exists) and fill in a Claude account's email/plan if the asks so far found
   * nothing - each at most once a minute unless `force`d. Settles when the
   * answers are in, so the popover's spinner means something.
   */
  const refresh = async (force: boolean): Promise<UsageSnapshot> => {
    scan();
    const jobs: Promise<void>[] = [];
    for (const a of accounts.values()) {
      if (a.hostId) {
        // Its host's CLIs, through its daemon - an unreachable host's
        // accounts keep their numbers and say so.
        const state = host.hosts?.state(a.hostId) ?? 'old';
        if (state === 'old') continue;
        if (state === 'down') {
          const error = `${host.hosts!.label(a.hostId)} is unreachable`;
          if (a.error !== error) update(a.key, { error });
          continue;
        }
      } else if (!existsSync(a.dir)) continue;
      if (a.provider === 'codex') jobs.push(askCodex(a.key, force));
      else if (!a.email && (claudeInflight.has(a.key) || due(a.key, force))) {
        jobs.push(askClaude(a.key, force));
      }
    }
    await Promise.allSettled(jobs);
    return snapshot();
  };

  host.ipc.handle('usage:get', (event) => {
    if (!isTrustedSender(event)) return null;
    return snapshot();
  });

  host.ipc.handle('usage:refresh', async (event, opts: unknown) => {
    if (!isTrustedSender(event)) return null;
    const force =
      typeof opts === 'object' && opts !== null && (opts as { force?: unknown }).force === true;
    return refresh(force);
  });

  return () => {
    disposed = true;
    if (ptyAccountLookup === lookup) ptyAccountLookup = null;
    if (accountsLookup === listAccounts) accountsLookup = null;
    for (const off of offHosts) off();
    for (const c of CHANNELS) host.ipc.removeHandler(c);
    watcher?.close();
    if (scanTimer) clearTimeout(scanTimer);
    for (const t of intervals) clearInterval(t);
    for (const c of children) c.kill();
    children.clear();
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
      writeStore();
    }
    reportedClaudeDirs.clear();
    rootOverride = null;
    homeOverride = null;
  };
}
