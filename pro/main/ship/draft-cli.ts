import { homedir } from 'node:os';
import type { ExecOptions, HostRuntime } from '@main/host-runtime';
import { STATUS_OWNER_ENV } from '@main/claude-status-hooks';

/**
 * One headless run of the user's own Claude Code for a draft.
 * Pure node: the runtime is
 * injected - this machine's, or a host's, where the user's agent signs in and
 * the diff already lives.
 *
 * The argv (Claude Code 2.1.330's `--help`, probed 2026-11-23): print mode,
 * no tools, nothing saved to the resume list, no settings files (the user's
 * hooks would run on our prompt) and no MCP servers, one JSON result. A run
 * reads ~4k tokens and answers in a few seconds. `--bare` would be tighter
 * but reads only an API key, never the OAuth login most users have.
 */

export const DEFAULT_DRAFT_MODEL = 'haiku';
/** A model name or alias: one argv element, never a flag. */
export const MODEL_RE = /^[\w.:/][\w.:/-]{0,63}$/;
export const DRAFT_TIMEOUT_MS = 60_000;
const MAX_STDOUT = 256 * 1024;

export function claudeDraftArgs(model: string): string[] {
  return [
    '-p',
    '--tools',
    '',
    '--no-session-persistence',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--output-format',
    'json',
    '--model',
    model,
  ];
}

/** The Claude login to run under: the session agent's config dir, as it had it set. */
export type DraftAccount = { dir: string; explicitDir: boolean };

export type DraftRun = {
  runtime: HostRuntime;
  prompt: string;
  model: string;
  account: DraftAccount | null;
  /** This machine's env for a local run (the user's login PATH applied); ignored on a host. */
  localEnv: NodeJS.ProcessEnv;
  /** A folder the run starts in - never the repo, whose CLAUDE.md and settings it would read. */
  cwd: string;
  signal?: AbortSignal;
};

export type DraftAnswer = { text: string } | { error: string; code?: string };

export async function runClaudeDraft(run: DraftRun): Promise<DraftAnswer> {
  if (!MODEL_RE.test(run.model)) return { error: 'That model name is not valid.', code: 'EINVAL' };
  const bin = await run.runtime.which('claude').catch(() => null);
  if (!bin) return { error: 'Claude Code is not installed.', code: 'ENOENT' };
  const overlay: Record<string, string> = { [STATUS_OWNER_ENV]: 'draft' };
  const opts: ExecOptions = {
    cwd: run.cwd,
    input: run.prompt,
    timeoutMs: DRAFT_TIMEOUT_MS,
    timeoutMessage: 'Claude Code took too long to answer.',
    maxStdout: MAX_STDOUT,
    maxStderr: 8 * 1024,
    signal: run.signal,
  };
  if (run.runtime.remote) {
    // A host's daemon builds the env there; only what is added travels.
    if (run.account?.explicitDir) overlay.CLAUDE_CONFIG_DIR = run.account.dir;
  } else {
    const env = { ...run.localEnv };
    // Unset and set-to-the-default are two logins to Claude Code (usage-ask.ts › accountEnv).
    if (run.account?.explicitDir) env.CLAUDE_CONFIG_DIR = run.account.dir;
    else if (run.account) delete env.CLAUDE_CONFIG_DIR;
    opts.env = env;
  }
  opts.overlayEnv = overlay;
  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await run.runtime.exec(bin, claudeDraftArgs(run.model), opts);
  } catch (err) {
    if (run.signal?.aborted) return { error: 'Cancelled.', code: 'ECANCELED' };
    const message = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown }).code;
    return { error: message, code: typeof code === 'string' ? code : undefined };
  }
  if (run.signal?.aborted) return { error: 'Cancelled.', code: 'ECANCELED' };
  const answer = readClaudeResult(result.stdout, result.stderr);
  if ('error' in answer && answer.code === 'EAUTH') {
    return {
      error: signedOutMessage(run.account, run.runtime.remote ? null : homedir()),
      code: 'EAUTH',
    };
  }
  return answer;
}

/**
 * Which login is signed out, so a user with two (`~/.claude` and a
 * `CLAUDE_CONFIG_DIR` alias) knows which one to sign in again.
 */
export function signedOutMessage(account: DraftAccount | null, home: string | null): string {
  if (!account) return 'Claude Code is not signed in. Run `claude`, then /login.';
  const dir =
    home && (account.dir === home || account.dir.startsWith(`${home}/`))
      ? `~${account.dir.slice(home.length)}`
      : account.dir;
  return account.explicitDir
    ? `Claude Code's login in ${dir} is signed out. Run \`CLAUDE_CONFIG_DIR=${dir} claude\`, then /login.`
    : `Claude Code's default login (${dir}) is signed out. Run \`claude\`, then /login.`;
}

/** Claude Code's `--output-format json` answer made into text or a reason. */
export function readClaudeResult(stdout: string, stderr = ''): DraftAnswer {
  let json: { is_error?: unknown; result?: unknown } | null;
  try {
    json = JSON.parse(stdout.trim()) as { is_error?: unknown; result?: unknown };
  } catch {
    json = null;
  }
  const result = typeof json?.result === 'string' ? json.result : null;
  if (json && json.is_error !== true && result !== null) return { text: result };
  const said = (result ?? stderr).trim();
  if (
    /not logged in|\/login|invalid api key|oauth|failed to authenticate|authentication_error/i.test(
      said,
    )
  ) {
    return { error: 'Claude Code is not signed in.', code: 'EAUTH' };
  }
  if (/rate limit|usage limit|limit reached|overloaded/i.test(said)) {
    return { error: 'Claude Code is over its usage limit right now.', code: 'ELIMIT' };
  }
  const line = said.split('\n').find((l) => l.trim()) ?? '';
  return {
    error: line ? `Claude Code: ${line.slice(0, 200)}` : 'Claude Code did not answer.',
    code: 'EAGENT',
  };
}
