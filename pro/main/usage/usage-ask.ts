import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  claudeAuthInfo,
  codexAccountInfo,
  codexRequests,
  codexWindows,
  readCodexResponses,
  type UsageWindow,
} from './agent-usage-model';

/**
 * Asking an account's own CLI about it:
 * `claude auth status --json` for a Claude login's email and plan, the
 * `codex app-server` exchange for a Codex login's account and rate limits.
 * Pure node, never Electron - main's agent-usage.ts asks this machine's CLIs
 * with it, a remote daemon (host-usage-watch.ts) the host's.
 *
 * The Codex exchange is interactive (initialize, wait for its answer, then
 * the requests), which is why it runs where the CLI is - the `exec` op
 * writes its input at once and closes stdin.
 */

export const CLAUDE_ASK_TIMEOUT_MS = 15_000;
/** One app-server exchange may take this long before the child is killed. */
export const CODEX_ASK_TIMEOUT_MS = 20_000;

export type AskOptions = {
  /** The CLI's absolute path. */
  bin: string;
  /** The complete env - the account's dir var already set (or removed) as the agent had it. */
  env: NodeJS.ProcessEnv;
  cwd: string;
  timeoutMs?: number;
  /** Tests. */
  spawnImpl?: typeof spawn;
  execFileImpl?: typeof execFile;
  /** The child is running - the caller may kill it on dispose (returns the untrack). */
  track?: (child: ChildProcess) => () => void;
};

export type ClaudeAnswer =
  { ok: true; email: string | null; plan: string | null } | { ok: false; error: string };

/** `claude auth status --json`; a CLI that fails or prints nothing readable is `ok: false`. */
export function askClaudeAuth(opts: AskOptions): Promise<ClaudeAnswer> {
  const run = opts.execFileImpl ?? execFile;
  return new Promise((resolve) => {
    let child: ChildProcess | undefined;
    let untrack = (): void => undefined;
    try {
      child = run(
        opts.bin,
        ['auth', 'status', '--json'],
        { env: opts.env, cwd: opts.cwd, timeout: opts.timeoutMs ?? CLAUDE_ASK_TIMEOUT_MS },
        (_err, stdout) => {
          untrack();
          resolve(claudeAuthInfo(String(stdout ?? '')));
        },
      );
    } catch {
      resolve({ ok: false, error: 'Could not run Claude Code' });
      return;
    }
    if (child && opts.track) untrack = opts.track(child);
  });
}

export type CodexAnswer =
  | {
      ok: true;
      email: string | null;
      plan: string | null;
      /** Absent when the limits read failed - `error` then says why. */
      windows?: UsageWindow[];
      error?: string;
    }
  | { ok: false; error: string };

/** One `codex app-server` exchange: handshake, account, rate limits - then the child is killed. */
export function askCodexAccount(opts: AskOptions & { appVersion: string }): Promise<CodexAnswer> {
  const start = opts.spawnImpl ?? spawn;
  const responses = new Map<number, { result?: unknown; error?: string }>();
  return new Promise<'ok' | 'failed'>((resolve) => {
    let child: ChildProcess;
    try {
      child = start(opts.bin, ['app-server'], {
        env: opts.env,
        cwd: opts.cwd,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      resolve('failed');
      return;
    }
    const untrack = opts.track?.(child) ?? (() => undefined);
    const [initialize, ...rest] = codexRequests(opts.appVersion);
    let buffer = '';
    let sentRest = false;
    let settled = false;
    const finish = (result: 'ok' | 'failed'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      untrack();
      child.kill();
      resolve(result);
    };
    const timer = setTimeout(() => finish('failed'), opts.timeoutMs ?? CODEX_ASK_TIMEOUT_MS);
    child.on('error', () => finish('failed'));
    child.on('exit', () => finish(responses.has(2) ? 'ok' : 'failed'));
    child.stdin?.on('error', () => undefined);
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer = readCodexResponses(buffer + chunk.toString('utf8'), responses);
      if (!sentRest && responses.has(0)) {
        sentRest = true;
        for (const line of rest) child.stdin?.write(line);
      }
      if (responses.has(1) && responses.has(2)) finish('ok');
    });
    child.stdin?.write(initialize);
  }).then((outcome): CodexAnswer => {
    if (outcome === 'failed') return { ok: false, error: 'Codex did not answer' };
    const info = codexAccountInfo(responses.get(1)?.result);
    if (!info.ok) return { ok: false, error: info.error };
    const limits = responses.get(2);
    if (limits?.error !== undefined) {
      return { ok: true, email: info.email, plan: info.plan, error: limits.error };
    }
    return { ok: true, email: info.email, plan: info.plan, windows: codexWindows(limits?.result) };
  });
}

/** The env a CLI is asked under: `base` with the account's dir var as the agent had it. */
export function accountEnv(
  base: NodeJS.ProcessEnv,
  provider: 'claude' | 'codex',
  dir: string,
  explicitDir: boolean,
): NodeJS.ProcessEnv {
  const env = { ...base };
  const name = provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  if (explicitDir) env[name] = dir;
  else delete env[name];
  return env;
}
