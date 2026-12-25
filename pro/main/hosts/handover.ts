import { hostname } from 'node:os';
import type nodePath from 'node:path';
import { isTrustedSender } from '../../../src/main/ipc-util';
import {
  branchCheckedOutAt,
  commitAndPush,
  handoverCommitMessage,
  inspectSide,
  isHandoverError,
  isSafeBranchName,
  prepareTarget,
  type GitRun,
  type GitRunResult,
  type HandoverError,
} from './handover-git';
import { rewriteTranscriptCwd } from '../agent-chat/claude-transcript';
import {
  claudeConfigDir,
  claudeProjectSlug,
  claudeSessionRecordsDir,
} from '../../../src/main/agent-resume';
import type { HostFs } from '../../../src/main/host-runtime';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';

/**
 * The `handover:*` IPC behind "Move session to …".
 * The renderer drives the steps (lib/session/handover.ts) and owns
 * the rows; main does what needs a machine: read a side's git state, commit
 * and push on the source, fetch and cut the worktree on the target, and move
 * the Claude transcript with its `cwd` rewritten, pinning the new tab's record
 * so its launch resolves `--resume` (agent-resume.ts) on the target.
 *
 * Every path resolves to its machine through the injected deps - main passes
 * host-runtime's `runtimeFor`, so a remote side's git and files run on that
 * host over its bridge and this module never knows which is which.
 */
const CHANNELS = [
  'handover:inspect',
  'handover:commitPush',
  'handover:prepareTarget',
  'handover:transcript',
  'handover:targetCheck',
  'handover:endSource',
] as const;

type ErrResult = { error: string; code?: string };

export type AgentDirs = {
  /** Per-tab Claude session records (`<userData>/claude-sessions`, `~/.double0/claude-sessions`). */
  recordsDir: string;
  /** Claude Code's config dir there (`CLAUDE_CONFIG_DIR`, else `~/.claude`). */
  configDir: string;
};

export type HandoverDeps = {
  /** git in `cwd`, on the machine it lives on (git.ts › runGit). */
  run: GitRun;
  /** The files of the machine `path` lives on. */
  fsFor: (path: string) => HostFs;
  /** The path grammar of that machine (POSIX for any remote host). */
  pathFor: (path: string) => typeof nodePath.posix;
  agentDirsFor: (path: string) => Promise<AgentDirs>;
  /** How messages name the machine `path` is on: a host's label, this computer's name. */
  machineLabel: (path: string) => string;
  /**
   * The user's label of the host `path` is on; null = this computer. The WIP
   * commit names only these - it is pushed, and this computer's own name
   * must not land in shared history.
   */
  hostLabelOf: (path: string) => string | null;
  /** A known host's label, null for an id this machine does not know. */
  hostLabel: (hostId: string) => string | null;
  /** A refused push / fetch in the Changes tool's words (git.ts › remoteGitError). */
  remoteError: (cwd: string, r: GitRunResult, fallback: string) => ErrResult;
  /**
   * End every shell of the session that moved away (whichever window owns
   * them) and drop its host manifest; resolves with the ids ended.
   */
  endSession: (sessionId: string, folder: string) => Promise<string[]>;
};

const UNTRUSTED: ErrResult = { error: 'Untrusted sender', code: 'EACCES' };
const INVALID: ErrResult = { error: 'Invalid arguments', code: 'EINVAL' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

function errorOf(err: unknown): ErrResult {
  if ((err as NodeJS.ErrnoException | null)?.code === 'EHOSTDOWN') {
    return { error: 'Host is unreachable', code: 'EHOSTDOWN' };
  }
  // A transcript past MAX_TRANSCRIPT_BYTES: the dialog shows the message.
  if ((err as NodeJS.ErrnoException | null)?.code === 'EFBIG' && err instanceof Error) {
    return { error: err.message, code: 'EFBIG' };
  }
  return { error: err instanceof Error ? err.message : String(err), code: 'EHANDOVER' };
}

export function registerHandoverIpc(deps: HandoverDeps, ipc: IpcRegistrar): () => void {
  /** An absolute path on its machine, never option-shaped, no NUL. */
  const isPath = (v: unknown): v is string =>
    typeof v === 'string' &&
    v.length > 0 &&
    v.length < 4096 &&
    !v.includes('\0') &&
    !v.startsWith('-') &&
    deps.pathFor(v).isAbsolute(v);

  /** A push / fetch failure: the host's credentials wording when it was refused. */
  const shaped = (cwd: string, r: HandoverError, fallback: string): ErrResult => {
    if (r.stderr !== undefined) {
      const remote = deps.remoteError(cwd, { code: 1, stdout: '', stderr: r.stderr }, fallback);
      // A plain failure keeps the module's own message and code.
      if (remote.code) return remote;
    }
    return { error: r.error, code: r.code };
  };

  ipc.handle('handover:inspect', async (event, payload: { path?: unknown }) => {
    if (!isTrustedSender(event)) return UNTRUSTED;
    if (!isPath(payload?.path)) return INVALID;
    try {
      const facts = await inspectSide(deps.run, payload.path);
      if (isHandoverError(facts)) return { error: facts.error, code: facts.code };
      return { ...facts, machine: deps.machineLabel(payload.path) };
    } catch (err) {
      return errorOf(err);
    }
  });

  ipc.handle(
    'handover:commitPush',
    async (event, payload: { cwd?: unknown; branch?: unknown; toHostId?: unknown }) => {
      if (!isTrustedSender(event)) return UNTRUSTED;
      if (!isPath(payload?.cwd) || !isSafeBranchName(payload.branch)) return INVALID;
      const toHostId = payload.toHostId ?? null;
      if (toHostId !== null && typeof toHostId !== 'string') return INVALID;
      const toLabel = toHostId === null ? null : deps.hostLabel(toHostId);
      if (toHostId !== null && toLabel === null) return INVALID;
      const cwd = payload.cwd;
      try {
        const message = handoverCommitMessage(deps.hostLabelOf(cwd), toLabel);
        const r = await commitAndPush(deps.run, cwd, payload.branch, message);
        return isHandoverError(r) ? shaped(cwd, r, 'Could not push') : r;
      } catch (err) {
        return errorOf(err);
      }
    },
  );

  // Before anything is committed or pushed: is the branch already
  // checked out in a worktree on the target? The move would stop there.
  ipc.handle(
    'handover:targetCheck',
    async (event, payload: { repoRoot?: unknown; branch?: unknown }) => {
      if (!isTrustedSender(event)) return UNTRUSTED;
      if (!isPath(payload?.repoRoot) || !isSafeBranchName(payload.branch)) return INVALID;
      try {
        const at = await branchCheckedOutAt(deps.run, payload.repoRoot, payload.branch);
        if (isHandoverError(at)) return { error: at.error, code: at.code };
        return { checkedOutAt: at };
      } catch (err) {
        return errorOf(err);
      }
    },
  );

  // The session that moved away: every shell it has ends - its agent must
  // not keep working on the old copy - whichever window owns them, and its
  // host manifest goes so no other laptop opens it.
  ipc.handle(
    'handover:endSource',
    async (event, payload: { sessionId?: unknown; folder?: unknown }) => {
      if (!isTrustedSender(event)) return UNTRUSTED;
      if (!isUuid(payload?.sessionId) || !isPath(payload.folder)) return INVALID;
      try {
        return { ended: await deps.endSession(payload.sessionId.toLowerCase(), payload.folder) };
      } catch (err) {
        return errorOf(err);
      }
    },
  );

  ipc.handle(
    'handover:prepareTarget',
    async (event, payload: { repoRoot?: unknown; branch?: unknown; worktreePath?: unknown }) => {
      if (!isTrustedSender(event)) return UNTRUSTED;
      if (
        !isPath(payload?.repoRoot) ||
        !isPath(payload.worktreePath) ||
        !isSafeBranchName(payload.branch)
      ) {
        return INVALID;
      }
      const repoRoot = payload.repoRoot;
      try {
        const r = await prepareTarget(deps.run, repoRoot, payload.branch, payload.worktreePath, {
          targetLabel: deps.machineLabel(repoRoot),
          ensureIgnored: (root) => ensureWorktreeIgnored(deps, root),
        });
        return isHandoverError(r) ? shaped(repoRoot, r, 'Could not fetch') : r;
      } catch (err) {
        return errorOf(err);
      }
    },
  );

  ipc.handle(
    'handover:transcript',
    async (
      event,
      payload: {
        fromCwd?: unknown;
        fromSessionId?: unknown;
        toCwd?: unknown;
        toSessionId?: unknown;
      },
    ) => {
      if (!isTrustedSender(event)) return UNTRUSTED;
      if (
        !isPath(payload?.fromCwd) ||
        !isPath(payload.toCwd) ||
        !isUuid(payload.fromSessionId) ||
        !isUuid(payload.toSessionId)
      ) {
        return INVALID;
      }
      try {
        return await moveTranscript(deps, {
          fromCwd: payload.fromCwd,
          fromSessionId: payload.fromSessionId.toLowerCase(),
          toCwd: payload.toCwd,
          toSessionId: payload.toSessionId.toLowerCase(),
        });
      } catch (err) {
        return errorOf(err);
      }
    },
  );

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}

/** `.worktree/` in the repo's .gitignore, as git:worktreeAdd keeps it. Best-effort. */
async function ensureWorktreeIgnored(deps: HandoverDeps, repoRoot: string): Promise<void> {
  const path = deps.pathFor(repoRoot).join(repoRoot, '.gitignore');
  const fs = deps.fsFor(path);
  const existing = await fs.readFile(path, 'utf8').catch(() => '');
  if (/^\.worktree\/?\s*$/m.test(existing)) return;
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  await fs.writeFile(path, `${existing}${prefix}.worktree/\n`, 'utf8');
}

/**
 * The largest conversation a handover copies (64 MiB, the most a host sends
 * in one transfer): a transcript is stat'ed before it is read, so one a host
 * grew past it is refused with a reason the dialog shows, never read whole.
 */
export const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

/** A transcript's text, null when there is none; refused past MAX_TRANSCRIPT_BYTES. */
async function readTranscript(fs: HostFs, path: string): Promise<string | null> {
  const info = await fs.stat(path).catch(() => null);
  if (!info?.isFile()) return null;
  if (info.size > MAX_TRANSCRIPT_BYTES) {
    const mb = (n: number): string => `${Math.ceil(n / (1024 * 1024))} MB`;
    throw Object.assign(
      new Error(
        `The conversation is too large to copy (${mb(info.size)}, the limit is ${mb(MAX_TRANSCRIPT_BYTES)})`,
      ),
      { code: 'EFBIG' },
    );
  }
  return readText(fs, path);
}

async function readText(fs: HostFs, path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf8');
  } catch {
    return null;
  }
}

export type TranscriptMove =
  { ok: true; claudeSessionId: string; bytes: number } | { ok: false; reason: 'no-conversation' };

/**
 * Step 4: the conversation the source tab is in - its record's live id, else
 * the tab's own uuid - read from the transcript the SessionStart hook named
 * (`<record>.transcript`), else from Claude's own layout under the source's
 * config dir (the cwd's slug, then any project folder holding the id), copied
 * into the target's config dir under the slug of the target folder with every
 * entry's `cwd` rewritten, and pinned as the target tab's record. Probed (CLI
 * 2.1.316): `claude --resume <id>` finds a copy placed that way, across
 * config dirs and homes; a folder without one is refused.
 */
export async function moveTranscript(
  deps: HandoverDeps,
  a: { fromCwd: string; fromSessionId: string; toCwd: string; toSessionId: string },
): Promise<TranscriptMove> {
  const fromFs = deps.fsFor(a.fromCwd);
  const fromPath = deps.pathFor(a.fromCwd);
  const from = await deps.agentDirsFor(a.fromCwd);
  const record = fromPath.join(from.recordsDir, a.fromSessionId);
  const recorded = (await readText(fromFs, record))?.trim().toLowerCase() ?? null;
  const ids = [...new Set([recorded, a.fromSessionId].filter((v): v is string => isUuid(v)))];

  let found: { id: string; text: string } | null = null;
  for (const id of ids) {
    const file = `${id}.jsonl`;
    const candidates: string[] = [];
    // The hook's own note of where the live transcript is (only for that id).
    if (id === recorded) {
      const named = (await readText(fromFs, `${record}.transcript`))?.trim();
      if (named && fromPath.isAbsolute(named) && fromPath.basename(named) === file) {
        candidates.push(named);
      }
    }
    const projects = fromPath.join(from.configDir, 'projects');
    candidates.push(fromPath.join(projects, claudeProjectSlug(a.fromCwd), file));
    for (const path of candidates) {
      const text = await readTranscript(fromFs, path);
      if (text !== null) {
        found = { id, text };
        break;
      }
    }
    if (!found) {
      // A folder name Claude chose differently: any project folder with the id.
      const dirs = await fromFs.readdir(projects).catch(() => [] as string[]);
      for (const dir of dirs) {
        const text = await readTranscript(fromFs, fromPath.join(projects, String(dir), file));
        if (text !== null) {
          found = { id, text };
          break;
        }
      }
    }
    if (found) break;
  }
  if (!found) return { ok: false, reason: 'no-conversation' };

  const toFs = deps.fsFor(a.toCwd);
  const toPath = deps.pathFor(a.toCwd);
  const to = await deps.agentDirsFor(a.toCwd);
  const folder = toPath.join(to.configDir, 'projects', claudeProjectSlug(a.toCwd));
  await toFs.mkdir(folder, { recursive: true });
  const body = rewriteTranscriptCwd(found.text, a.toCwd);
  await toFs.writeFile(toPath.join(folder, `${found.id}.jsonl`), body, { mode: 0o600 });
  await toFs.mkdir(to.recordsDir, { recursive: true });
  // The new tab's record: its launch resumes this conversation, not a fresh
  // one under its own uuid (agent-resume.ts › resolveClaudeSession).
  await toFs.writeFile(toPath.join(to.recordsDir, a.toSessionId), found.id, { mode: 0o600 });
  return { ok: true, claudeSessionId: found.id, bytes: Buffer.byteLength(body) };
}

/** This computer's name for the WIP commit: the host name without `.local`. */
export function localMachineName(name = hostname()): string {
  return name.replace(/\.local$/i, '') || 'this computer';
}

/**
 * Where the records and the Claude config dir are on each machine: this
 * one's from userData and the env, a host's asked once per host (its login
 * env may set CLAUDE_CONFIG_DIR / DOUBLE0_HOME) and kept.
 */
export function agentDirsResolver(opts: {
  userData: string;
  remoteHostOf: (path: string) => string | null;
  exec: (path: string, script: string) => Promise<{ code: number; stdout: string }>;
}): (path: string) => Promise<AgentDirs> {
  const cache = new Map<string, Promise<AgentDirs>>();
  return (path) => {
    const hostId = opts.remoteHostOf(path);
    if (!hostId) {
      return Promise.resolve({
        recordsDir: claudeSessionRecordsDir(opts.userData),
        configDir: claudeConfigDir(process.env),
      });
    }
    let dirs = cache.get(hostId);
    if (!dirs) {
      dirs = opts
        .exec(path, REMOTE_AGENT_DIRS_SCRIPT)
        .then((r) => {
          const [recordsDir, configDir] = r.stdout.split('\n').map((l) => l.trim());
          if (r.code !== 0 || !recordsDir?.startsWith('/') || !configDir?.startsWith('/')) {
            throw new Error('Could not read the agent folders on the host');
          }
          return { recordsDir, configDir };
        })
        .catch((err: unknown) => {
          cache.delete(hostId);
          throw err;
        });
      cache.set(hostId, dirs);
    }
    return dirs;
  };
}

/** The remote materializer's records folder and the host's Claude config dir. */
export const REMOTE_AGENT_DIRS_SCRIPT =
  'printf "%s\\n%s\\n" "${DOUBLE0_HOME:-$HOME/.double0}/claude-sessions" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';
