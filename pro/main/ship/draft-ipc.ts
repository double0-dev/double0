import { ipcMain } from 'electron';
import { tmpdir } from 'node:os';
import type { IpcRegistrar } from '@main/pro-ipc';
import { NO_PROMPT_ENV, pathFor, runtimeFor, runtimeReady } from '@main/host-runtime';
import { isTrustedSender } from '@main/ipc-util';
import { resolveUserPath } from '@main/user-path';
import { setEnvPath } from '@main/env-path';
import { claudeAccountOfPtys, latestClaudeAccount } from '../usage/agent-usage';
import { commitDraftInput, requestDraftInput } from './draft-input';
import { isBranchName } from '../merge-requests/create';
import { readRequestTemplate } from './request-template';
import { commitDraftPrompt, requestDraftPrompt } from './draft-prompt';
import { BODY_MAX, REQUEST_BODY_MAX, parseCommitDraft } from './draft-parse';
import {
  DEFAULT_DRAFT_MODEL,
  MODEL_RE,
  runClaudeDraft,
  type DraftAccount,
  type DraftAnswer,
  type DraftRun,
} from './draft-cli';

/**
 * Commit message drafts for the Changes commit panel:
 * the staged changes read where the
 * repository lives, one headless run of the user's own Claude Code there, the
 * answer parsed into a summary and a description. Nothing goes to a service
 * of ours and nothing is committed - the renderer puts the text in the box.
 *
 * One draft per repository at a time (`EBUSY`); `ship:draftCancel` stops it.
 * The renderer names the repository and, for the account, the session's
 * terminals; the CLI comes from a fixed table and the model is one validated
 * argument.
 */

export type CommitDraftReply =
  { summary: string; description: string; model: string } | { error: string; code?: string };

const GIT_TIMEOUT_MS = 20_000;
/** Enough patch for the trimmer to choose from; the draft reads at most 40 KB of it. */
const MAX_PATCH = 2 * 1024 * 1024;
const MAX_PTY_IDS = 32;

const CHANNELS = [
  'ship:draftCommit',
  'ship:draftRequest',
  'ship:draftCancel',
  'ship:draftStatus',
] as const;

/**
 * Whether drafts can run for a repository: Claude Code on the machine it lives
 * on. `not-installed` and `host-down` let the UI say why before a click.
 */
export type DraftStatusReply =
  | { available: true }
  | { available: false; reason: 'not-installed' | 'host-down' }
  | { error: string; code?: string };

/** A lookup is a login-shell PATH walk: remembered briefly per machine. */
const STATUS_FRESH_MS = 15_000;

export type DraftDeps = {
  /** Runs the CLI (tests pass a fake). */
  run?: (run: DraftRun) => Promise<DraftAnswer>;
  /** The Claude login the session's terminals run under. */
  accountOf?: (ptyIds: readonly string[]) => (DraftAccount & { hostId?: string | null }) | null;
  /** The login used most recently on a machine, when the session's terminals name none. */
  latestAccount?: (hostId: string | null) => DraftAccount | null;
};

const isStr = (v: unknown, max = 4096): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max;

async function git(
  root: string,
  args: string[],
  maxStdout = 64 * 1024,
): Promise<{ code: number; out: string }> {
  const r = await runtimeFor(root).exec('git', args, {
    cwd: root,
    overlayEnv: NO_PROMPT_ENV,
    timeoutMs: GIT_TIMEOUT_MS,
    maxStdout,
  });
  return { code: r.code, out: r.stdout };
}

const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv'];

/** New files a draft over all changes reads, at most. */
const MAX_UNTRACKED = 50;

/**
 * Every uncommitted change - what the session drawer commits: tracked work
 * against HEAD (the index on an unborn branch) plus untracked files, each read
 * as a new-file patch (`diff --no-index` exits 1 when they differ).
 */
async function readAllChanges(root: string): Promise<{ patch: string; stat: string } | null> {
  const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  const against = head.code === 0 ? ['HEAD'] : ['--cached'];
  const [tracked, stat, others] = await Promise.all([
    git(root, ['diff', ...against, ...DIFF_FLAGS], MAX_PATCH),
    git(root, ['diff', ...against, '--stat=100', ...DIFF_FLAGS]),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  if (tracked.code !== 0 || others.code !== 0) return null;
  const untracked = others.out.split('\0').filter(Boolean);
  const patches: string[] = [];
  for (const path of untracked.slice(0, MAX_UNTRACKED)) {
    const r = await git(
      root,
      ['diff', '--no-index', ...DIFF_FLAGS, '--', '/dev/null', path],
      256 * 1024,
    );
    if (r.code === 0 || r.code === 1) patches.push(r.out);
  }
  const listed = untracked.map((p) => ` ${p} (new file)`);
  if (untracked.length > MAX_UNTRACKED)
    listed.push(` … ${untracked.length - MAX_UNTRACKED} more new files not read`);
  return {
    patch: [tracked.out, ...patches].filter((p) => p.trim()).join('\n'),
    stat: [stat.out.trimEnd(), ...listed].filter(Boolean).join('\n'),
  };
}

/** The draft's input text, or why there is nothing to describe. */
async function readCommitSource(
  root: string,
  amend: boolean,
  all: boolean,
): Promise<{ input: string } | { error: string; code: string }> {
  const [staged, subjects, branch] = await Promise.all([
    all
      ? readAllChanges(root)
      : Promise.all([
          git(root, ['diff', '--cached', ...DIFF_FLAGS], MAX_PATCH),
          git(root, ['diff', '--cached', '--stat=100', ...DIFF_FLAGS]),
        ]).then(([patch, stat]) =>
          patch.code === 0 ? { patch: patch.out, stat: stat.code === 0 ? stat.out : '' } : null,
        ),
    git(root, ['log', '-20', '--format=%s']),
    git(root, ['symbolic-ref', '--short', '-q', 'HEAD']),
  ]);
  if (!staged) return { error: 'Could not read the changes.', code: 'EGIT' };
  let amended: { message: string; patch: string } | null = null;
  if (amend) {
    const [message, own] = await Promise.all([
      git(root, ['log', '-1', '--format=%B']),
      git(root, ['show', '--format=', ...DIFF_FLAGS, 'HEAD'], MAX_PATCH),
    ]);
    if (message.code === 0 && own.code === 0) amended = { message: message.out, patch: own.out };
  }
  if (!staged.patch.trim() && !amended) {
    return all
      ? { error: 'There are no changes to describe.', code: 'EEMPTY' }
      : { error: 'Nothing is staged.', code: 'EEMPTY' };
  }
  return {
    input: commitDraftInput({
      branch: branch.code === 0 ? branch.out.trim() || null : null,
      subjects: subjects.code === 0 ? subjects.out.split('\n') : [],
      stat: staged.stat,
      patch: staged.patch,
      amend: amended,
      scope: all ? 'all' : 'staged',
    }),
  };
}

/**
 * What a request draft reads: the branch's commits and its diff against the
 * target as the remote has it (`origin/<base>` when fetched - the request's
 * real base - else the local branch).
 */
async function readRequestSource(
  root: string,
  base: string,
  head: string | null,
): Promise<{ input: string } | { error: string; code: string }> {
  const remoteBase = await git(root, [
    'rev-parse',
    '--verify',
    '-q',
    `refs/remotes/origin/${base}`,
  ]);
  const baseRef = remoteBase.code === 0 ? `origin/${base}` : base;
  // A branch picked as the source may exist only on the remote.
  let headRef = head ?? 'HEAD';
  if (head) {
    const local = await git(root, ['rev-parse', '--verify', '-q', `refs/heads/${head}`]);
    if (local.code !== 0) headRef = `origin/${head}`;
  }
  const headName = head ?? (await git(root, ['symbolic-ref', '--short', '-q', 'HEAD'])).out.trim();
  const [log, stat, patch] = await Promise.all([
    git(root, ['log', '-60', '--format=%s%n%n%b%x1e', `${baseRef}..${headRef}`, '--'], 256 * 1024),
    git(root, ['diff', '--stat=100', ...DIFF_FLAGS, `${baseRef}...${headRef}`, '--']),
    git(root, ['diff', ...DIFF_FLAGS, `${baseRef}...${headRef}`, '--'], MAX_PATCH),
  ]);
  if (log.code !== 0 || patch.code !== 0) {
    return { error: `Could not compare the branch with ${base}.`, code: 'EGIT' };
  }
  const commits = log.out
    .split('\x1e')
    .map((c) => c.trim())
    .filter(Boolean);
  if (!commits.length)
    return { error: `The branch has no commits that ${base} does not have.`, code: 'EEMPTY' };
  return {
    input: requestDraftInput({
      head: headName || headRef,
      base,
      commits,
      stat: stat.code === 0 ? stat.out : '',
      patch: patch.out,
      template: await readRequestTemplate(root, headRef),
    }),
  };
}

export function registerShipDraftsIpc(
  ipc: IpcRegistrar = ipcMain,
  deps: DraftDeps = {},
): () => void {
  const run = deps.run ?? runClaudeDraft;
  const accountOf = deps.accountOf ?? claudeAccountOfPtys;
  const latestAccount = deps.latestAccount ?? latestClaudeAccount;
  const running = new Map<string, AbortController>();
  const statusCache = new Map<string, { at: number; reply: DraftStatusReply }>();

  /** A commit message (`commit`) or a pull / merge request's text (`request`). */
  const handleDraft = async (
    event: unknown,
    payload: unknown,
    kind: 'commit' | 'request',
  ): Promise<CommitDraftReply> => {
    if (!isTrustedSender(event as Parameters<typeof isTrustedSender>[0])) {
      return { error: 'Untrusted sender', code: 'EACCES' };
    }
    const p = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<
      string,
      unknown
    >;
    if (!isStr(p.root) || !pathFor(p.root).isAbsolute(p.root)) {
      return { error: 'Invalid repository.', code: 'EINVAL' };
    }
    const root = p.root;
    if (
      (p.amend !== undefined && typeof p.amend !== 'boolean') ||
      (p.all !== undefined && typeof p.all !== 'boolean') ||
      (p.body !== undefined && typeof p.body !== 'boolean')
    ) {
      return { error: 'Invalid request.', code: 'EINVAL' };
    }
    if (
      kind === 'request' &&
      (!isBranchName(p.base) || (p.head !== undefined && !isBranchName(p.head)))
    ) {
      return { error: 'Invalid branch.', code: 'EINVAL' };
    }
    const model = p.model === undefined || p.model === '' ? DEFAULT_DRAFT_MODEL : p.model;
    if (typeof model !== 'string' || !MODEL_RE.test(model)) {
      return { error: 'That model name is not valid.', code: 'EINVAL' };
    }
    const ptyIds = p.ptyIds === undefined ? [] : p.ptyIds;
    if (
      !Array.isArray(ptyIds) ||
      ptyIds.length > MAX_PTY_IDS ||
      !ptyIds.every((id) => isStr(id, 256))
    ) {
      return { error: 'Invalid request.', code: 'EINVAL' };
    }
    if (running.has(root)) return { error: 'A draft is already running.', code: 'EBUSY' };
    const controller = new AbortController();
    running.set(root, controller);
    try {
      await runtimeReady();
      const runtime = runtimeFor(root);
      let source: { input: string } | { error: string; code: string };
      try {
        source =
          kind === 'commit'
            ? await readCommitSource(root, p.amend === true, p.all === true)
            : await readRequestSource(
                root,
                p.base as string,
                (p.head as string | undefined) ?? null,
              );
      } catch (err) {
        return hostError(err) ?? { error: 'Could not read the changes.', code: 'EGIT' };
      }
      if ('error' in source) return source;
      if (controller.signal.aborted) return { error: 'Cancelled.', code: 'ECANCELED' };
      // The tab's account only where it lives: a laptop login never runs on a host.
      const found = accountOf(ptyIds as string[]);
      const hostId = runtime.remote?.hostId ?? null;
      // No tab of the session runs Claude: the login used last there, never
      // the app's own environment (the unset default may be long signed out).
      const pick = found && (found.hostId ?? null) === hostId ? found : latestAccount(hostId);
      const account = pick ? { dir: pick.dir, explicitDir: pick.explicitDir } : null;
      const body = p.body !== false;
      const answer = await run({
        runtime,
        prompt:
          kind === 'commit'
            ? commitDraftPrompt(source.input, { body })
            : requestDraftPrompt(source.input, { body }),
        model,
        account,
        localEnv: runtime.remote ? {} : setEnvPath({ ...process.env }, await resolveUserPath()),
        // Never the repository: its CLAUDE.md and settings are not for this run.
        cwd: runtime.remote ? '/tmp' : tmpdir(),
        signal: controller.signal,
      });
      if ('error' in answer) return hostError(answer) ?? answer;
      const draft = parseCommitDraft(answer.text, kind === 'request' ? REQUEST_BODY_MAX : BODY_MAX);
      if ('error' in draft) return { error: draft.error, code: 'EAGENT' };
      // A summary-only ask drops a body the model added anyway.
      return { ...draft, description: body ? draft.description : '', model };
    } finally {
      if (running.get(root) === controller) running.delete(root);
    }
  };

  ipc.handle('ship:draftCommit', (event, payload: unknown) =>
    handleDraft(event, payload, 'commit'),
  );
  // Title + description for a new request: the branch against its target.
  ipc.handle('ship:draftRequest', (event, payload: unknown) =>
    handleDraft(event, payload, 'request'),
  );

  // No root: this computer (Settings). A host that is away is said as such -
  // never this computer's CLI for a host repository.
  ipc.handle('ship:draftStatus', async (event, payload: unknown): Promise<DraftStatusReply> => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender', code: 'EACCES' };
    const root = (payload as { root?: unknown } | null)?.root;
    if (root !== undefined && (!isStr(root) || !pathFor(root).isAbsolute(root))) {
      return { error: 'Invalid repository.', code: 'EINVAL' };
    }
    await runtimeReady();
    const runtime = runtimeFor(root ?? null);
    const machine = runtime.remote?.hostId ?? '';
    const hit = statusCache.get(machine);
    if (hit && Date.now() - hit.at < STATUS_FRESH_MS) return hit.reply;
    let reply: DraftStatusReply;
    try {
      reply = (await runtime.which('claude'))
        ? { available: true }
        : { available: false, reason: 'not-installed' };
    } catch (err) {
      // Away hosts are asked again next time, never remembered.
      return hostError(err)
        ? { available: false, reason: 'host-down' }
        : { error: 'Could not look for Claude Code.', code: 'ENOENT' };
    }
    statusCache.set(machine, { at: Date.now(), reply });
    return reply;
  });

  ipc.handle('ship:draftCancel', (event, payload: unknown) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender', code: 'EACCES' };
    const root = (payload as { root?: unknown } | null)?.root;
    if (!isStr(root)) return { error: 'Invalid repository.', code: 'EINVAL' };
    running.get(root)?.abort();
    return { ok: true as const };
  });

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
    for (const c of running.values()) c.abort();
    running.clear();
    statusCache.clear();
  };
}

/** A host that is away, said as such - never a laptop fallback. */
function hostError(err: unknown): { error: string; code: string } | null {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'EHOSTDOWN') return { error: 'The server is not connected.', code: 'EHOSTDOWN' };
  return null;
}
