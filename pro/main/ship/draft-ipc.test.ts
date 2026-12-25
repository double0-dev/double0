import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import type { DraftAnswer, DraftRun } from './draft-cli';

/**
 * The commit message draft IPC over real repositories: what the model is
 * given (the staged patch, never the unstaged one; the amended commit), the
 * refusals (untrusted sender, bad payloads, nothing staged, one draft at a
 * time), the account it runs under, cancel, and the parsed answer. The CLI
 * itself is a fake - draft-cli.test.ts covers the argv.
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) =>
      handlers.set(channel, fn),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));
vi.mock('@main/user-path', () => ({
  resolveUserPath: async () => '/usr/bin:/bin',
  findOnPath: async () => null,
}));

const { registerShipDraftsIpc } = await import('./draft-ipc');

const trusted = (() => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };
})();
const foreign = (() => {
  const mainFrame = { url: 'https://evil.example/' };
  return { senderFrame: mainFrame, sender: { mainFrame, id: 2 } };
})();

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Emma Wilson',
      GIT_AUTHOR_EMAIL: 'emmaw@example.com',
      GIT_COMMITTER_NAME: 'Emma Wilson',
      GIT_COMMITTER_EMAIL: 'emmaw@example.com',
    },
  });

type Reply = {
  summary?: string;
  description?: string;
  model?: string;
  error?: string;
  code?: string;
};

let base: string;
let root: string;
let runs: DraftRun[];
let answerWith: (run: DraftRun) => Promise<DraftAnswer>;
let account: { dir: string; explicitDir: boolean; hostId?: string | null } | null;
let latest: Map<string | null, { dir: string; explicitDir: boolean }>;
let dispose: () => void;

const draft = (payload: unknown, event: unknown = trusted): Promise<Reply> =>
  (handlers.get('ship:draftCommit') as (e: unknown, p: unknown) => Promise<Reply>)(event, payload);
const cancel = (payload: unknown, event: unknown = trusted): unknown =>
  handlers.get('ship:draftCancel')?.(event, payload);

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'ship-draft-'));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

beforeEach(() => {
  dispose?.();
  root = mkdtempSync(join(base, 'repo-'));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'app.ts'), 'export const a = 1;\n');
  git(root, 'add', 'app.ts');
  git(root, 'commit', '-q', '-m', 'Add the app module');
  git(root, 'switch', '-q', '-c', 'add-export');
  runs = [];
  account = null;
  latest = new Map();
  answerWith = async () => ({ text: 'Add the export dialog\n\nExports go to one file.' });
  dispose = registerShipDraftsIpc(undefined, {
    run: (run) => {
      runs.push(run);
      return answerWith(run);
    },
    accountOf: () => account,
    latestAccount: (hostId) => latest.get(hostId) ?? null,
  });
});

function stageExport(): void {
  writeFileSync(join(root, 'export.ts'), 'export function exportAll() {}\n');
  git(root, 'add', 'export.ts');
}

describe('ship:draftCommit', () => {
  it('drafts from the staged patch only and parses the answer', async () => {
    stageExport();
    writeFileSync(join(root, 'app.ts'), 'export const a = 2; // unstaged\n');
    await expect(draft({ root })).resolves.toEqual({
      summary: 'Add the export dialog',
      description: 'Exports go to one file.',
      model: 'haiku',
    });
    const prompt = runs[0].prompt;
    expect(prompt).toContain('+export function exportAll() {}');
    expect(prompt).not.toContain('unstaged');
    expect(prompt).toContain('Branch: add-export');
    expect(prompt).toContain('Add the app module');
    // Never started in the repository (its CLAUDE.md is not for this run).
    expect(runs[0].cwd).not.toBe(root);
    expect(runs[0].model).toBe('haiku');
  });

  it('reads every uncommitted change for the drawer - unstaged and untracked too', async () => {
    stageExport();
    writeFileSync(join(root, 'app.ts'), 'export const a = 2; // unstaged\n');
    writeFileSync(join(root, 'notes.md'), '# Release notes\n');
    await expect(draft({ root, all: true })).resolves.toMatchObject({
      summary: 'Add the export dialog',
    });
    const prompt = runs[0].prompt;
    expect(prompt).toContain('+export function exportAll() {}');
    expect(prompt).toContain('+export const a = 2; // unstaged');
    expect(prompt).toContain('+# Release notes');
    expect(prompt).toContain('notes.md (new file)');
    expect(prompt).toContain('Changed files:');
  });

  it('refuses a drawer draft with no changes at all', async () => {
    await expect(draft({ root, all: true })).resolves.toEqual({
      error: 'There are no changes to describe.',
      code: 'EEMPTY',
    });
    expect(runs).toHaveLength(0);
  });

  it('asks for and answers a summary alone when the description is off', async () => {
    stageExport();
    await expect(draft({ root, body: false })).resolves.toEqual({
      summary: 'Add the export dialog',
      description: '',
      model: 'haiku',
    });
    expect(runs[0].prompt).toContain('Write the summary line only');
    await draft({ root });
    expect(runs[1].prompt).toContain('Always add a body');
  });

  it('refuses when nothing is staged, without running the agent', async () => {
    await expect(draft({ root })).resolves.toEqual({ error: 'Nothing is staged.', code: 'EEMPTY' });
    expect(runs).toHaveLength(0);
  });

  it('describes the amended commit when amending with nothing staged', async () => {
    await expect(draft({ root, amend: true })).resolves.toMatchObject({
      summary: 'Add the export dialog',
    });
    expect(runs[0].prompt).toContain(
      'The commit being amended - its current message:\nAdd the app module',
    );
    expect(runs[0].prompt).toContain('+export const a = 1;');
  });

  it('runs under the session agent account found through its terminals', async () => {
    stageExport();
    account = { dir: '/Users/emmaw/.claude-work', explicitDir: true, hostId: null };
    await draft({ root, ptyIds: ['conversation:s1'] });
    expect(runs[0].account).toEqual({ dir: '/Users/emmaw/.claude-work', explicitDir: true });
    // An account on a host never runs a laptop repository's draft.
    account = { dir: '/home/emmaw/.claude', explicitDir: true, hostId: 'h1' };
    await draft({ root, ptyIds: ['conversation:s1'] });
    expect(runs[1].account).toBeNull();
  });

  it('falls back to the login used last on that machine, never the bare default', async () => {
    // A user who runs Claude through a CLAUDE_CONFIG_DIR alias: the app's own
    // env is the default login, which had been signed out for days.
    stageExport();
    latest.set(null, { dir: '/Users/emmaw/.claude-personal', explicitDir: true });
    latest.set('h1', { dir: '/home/emmaw/.claude', explicitDir: false });
    await draft({ root, ptyIds: ['terminal:plain'] });
    expect(runs[0].account).toEqual({ dir: '/Users/emmaw/.claude-personal', explicitDir: true });
    // The session's own agent still wins.
    account = { dir: '/Users/emmaw/.claude-work', explicitDir: true, hostId: null };
    await draft({ root, ptyIds: ['conversation:s1'] });
    expect(runs[1].account).toEqual({ dir: '/Users/emmaw/.claude-work', explicitDir: true });
  });

  it('passes the chosen model and refuses one that is not a plain name', async () => {
    stageExport();
    await expect(draft({ root, model: 'sonnet' })).resolves.toMatchObject({ model: 'sonnet' });
    expect(runs[0].model).toBe('sonnet');
    await expect(draft({ root, model: '--dangerously-skip-permissions' })).resolves.toMatchObject({
      code: 'EINVAL',
    });
    expect(runs).toHaveLength(1);
  });

  it('refuses an untrusted sender and bad payloads', async () => {
    stageExport();
    await expect(draft({ root }, foreign)).resolves.toMatchObject({ code: 'EACCES' });
    for (const bad of [
      null,
      'x',
      { root: '' },
      { root: 'relative/path' },
      { root: 42 },
      { root, amend: 'yes' },
      { root, all: 1 },
      { root, body: 'no' },
      { root, ptyIds: 'conversation:s1' },
      { root, ptyIds: [1] },
      { root, ptyIds: Array.from({ length: 33 }, (_, i) => `p${i}`) },
    ]) {
      await expect(draft(bad), JSON.stringify(bad)).resolves.toMatchObject({ code: 'EINVAL' });
    }
    expect(runs).toHaveLength(0);
  });

  it('runs one draft per repository at a time, and cancel stops it', async () => {
    stageExport();
    let release!: (a: DraftAnswer) => void;
    answerWith = (run) =>
      new Promise((resolve) => {
        release = resolve;
        run.signal?.addEventListener('abort', () =>
          resolve({ error: 'Cancelled.', code: 'ECANCELED' }),
        );
      });
    const first = draft({ root });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    await expect(draft({ root })).resolves.toMatchObject({ code: 'EBUSY' });
    expect(cancel({ root })).toEqual({ ok: true });
    await expect(first).resolves.toEqual({ error: 'Cancelled.', code: 'ECANCELED' });
    // Free again once the first has ended.
    answerWith = async () => ({ text: 'Add it' });
    await expect(draft({ root })).resolves.toMatchObject({ summary: 'Add it' });
    void release;
  });

  it('turns an unusable answer into an error, never a message', async () => {
    stageExport();
    answerWith = async () => ({ text: "I'm sorry, I can't help with that." });
    await expect(draft({ root })).resolves.toMatchObject({ code: 'EAGENT' });
    answerWith = async () => ({ error: 'Claude Code is not signed in.', code: 'EAUTH' });
    await expect(draft({ root })).resolves.toEqual({
      error: 'Claude Code is not signed in.',
      code: 'EAUTH',
    });
  });
});

describe('ship:draftCancel', () => {
  it('refuses an untrusted sender and answers ok with nothing running', () => {
    expect(cancel({ root }, foreign)).toMatchObject({ code: 'EACCES' });
    expect(cancel({})).toMatchObject({ code: 'EINVAL' });
    expect(cancel({ root })).toEqual({ ok: true });
  });
});

describe('ship:draftStatus', () => {
  const status = (payload: unknown, event: unknown = trusted): Promise<unknown> =>
    (handlers.get('ship:draftStatus') as (e: unknown, p: unknown) => Promise<unknown>)(
      event,
      payload,
    );

  /** A runtime that only answers `which` (the status check needs nothing else). */
  async function withRuntime(
    which: () => Promise<string | null>,
    hostId: string | null,
    fn: () => Promise<void>,
  ): Promise<void> {
    const { setRuntimeResolver, localRuntime } = await import('@main/host-runtime');
    const restore = setRuntimeResolver(() => ({
      ...localRuntime,
      remote: hostId ? { hostId } : undefined,
      which,
    }));
    try {
      await fn();
    } finally {
      restore();
    }
  }

  it('says Claude Code is there when the machine finds it', async () => {
    await withRuntime(
      async () => '/usr/local/bin/claude',
      null,
      async () => {
        await expect(status({ root })).resolves.toEqual({ available: true });
        // No root: this computer, for Settings.
        await expect(status({})).resolves.toEqual({ available: true });
      },
    );
  });

  it('says it is not installed, so the button can say so before a click', async () => {
    await withRuntime(
      async () => null,
      null,
      async () => {
        await expect(status({ root })).resolves.toEqual({
          available: false,
          reason: 'not-installed',
        });
      },
    );
  });

  it('reads a host that is away as away, never as this computer', async () => {
    const which = vi.fn(async () => {
      throw Object.assign(new Error('not connected'), { code: 'EHOSTDOWN' });
    });
    await withRuntime(which, 'h1', async () => {
      await expect(status({ root })).resolves.toEqual({ available: false, reason: 'host-down' });
      // Never remembered: the next ask goes to the host again.
      await status({ root });
      expect(which).toHaveBeenCalledTimes(2);
    });
  });

  it('refuses an untrusted sender and a bad root', async () => {
    await expect(status({ root }, foreign)).resolves.toMatchObject({ code: 'EACCES' });
    await expect(status({ root: 'relative' })).resolves.toMatchObject({ code: 'EINVAL' });
    await expect(status({ root: 7 })).resolves.toMatchObject({ code: 'EINVAL' });
  });
});

describe('ship:draftRequest', () => {
  const draftRequest = (payload: unknown, event: unknown = trusted): Promise<Reply> =>
    (handlers.get('ship:draftRequest') as (e: unknown, p: unknown) => Promise<Reply>)(
      event,
      payload,
    );

  beforeEach(() => {
    // `main` as the remote has it: the request's real base.
    git(root, 'update-ref', 'refs/remotes/origin/main', 'main');
  });

  it("reads the branch's commits and diff against the remote target, and the template", async () => {
    mkdirSync(join(root, '.github'));
    writeFileSync(join(root, '.github', 'pull_request_template.md'), '## What\n\n## Why\n');
    stageExport();
    git(root, 'add', '.github');
    git(root, 'commit', '-q', '-m', 'Add the export dialog', '-m', 'Exports go to one file.');
    await expect(draftRequest({ root, base: 'main' })).resolves.toMatchObject({
      summary: 'Add the export dialog',
      description: 'Exports go to one file.',
    });
    const prompt = runs[0].prompt;
    expect(prompt).toContain('pull request');
    expect(prompt).toContain('Source branch: add-export');
    expect(prompt).toContain('Target branch: main');
    expect(prompt).toContain('Add the export dialog\n\nExports go to one file.');
    expect(prompt).toContain('+export function exportAll() {}');
    expect(prompt).toContain("The repository's request template:\n## What");
    // main's own commit is not the branch's.
    expect(prompt).not.toContain('Commits on the branch (newest first):\nAdd the app module');
  });

  it('reads a source branch the clone has only on the remote', async () => {
    stageExport();
    git(root, 'commit', '-q', '-m', 'Add the export dialog');
    // Only origin has it: the local branch goes away.
    git(root, 'update-ref', 'refs/remotes/origin/release-export', 'add-export');
    git(root, 'switch', '-q', 'main');
    git(root, 'branch', '-q', '-D', 'add-export');
    await expect(
      draftRequest({ root, base: 'main', head: 'release-export' }),
    ).resolves.toMatchObject({ summary: 'Add the export dialog' });
    expect(runs[0].prompt).toContain('Source branch: release-export');
    expect(runs[0].prompt).toContain('+export function exportAll() {}');
  });

  it('refuses a branch with nothing the target lacks, without running the agent', async () => {
    await expect(draftRequest({ root, base: 'main' })).resolves.toMatchObject({ code: 'EEMPTY' });
    expect(runs).toHaveLength(0);
  });

  it('refuses a target or source that is not a branch name', async () => {
    for (const bad of [
      { root },
      { root, base: '--output=x' },
      { root, base: 'main', head: 'a..b' },
    ]) {
      await expect(draftRequest(bad), JSON.stringify(bad)).resolves.toMatchObject({
        code: 'EINVAL',
      });
    }
    expect(runs).toHaveLength(0);
  });
});
