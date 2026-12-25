import { describe, expect, it, vi } from 'vitest';
import type { ExecOptions, HostRuntime } from '@main/host-runtime';
import {
  claudeDraftArgs,
  readClaudeResult,
  runClaudeDraft,
  signedOutMessage,
  type DraftRun,
} from './draft-cli';

type Exec = (
  file: string,
  args: string[],
  opts?: ExecOptions,
) => Promise<{
  code: number;
  stdout: string;
  stderr: string;
}>;

const answer = (result: string, isError = false): string =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: isError, result });

function fakeRuntime(
  exec: Exec,
  opts: { remote?: string; which?: string | null } = {},
): HostRuntime {
  return {
    remote: opts.remote ? { hostId: opts.remote } : undefined,
    exec,
    which: async () => (opts.which === undefined ? '/usr/local/bin/claude' : opts.which),
  } as unknown as HostRuntime;
}

function run(runtime: HostRuntime, over: Partial<DraftRun> = {}): DraftRun {
  return {
    runtime,
    prompt: 'PROMPT',
    model: 'haiku',
    account: null,
    localEnv: { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/Users/emmaw/.claude-old' },
    cwd: '/tmp',
    ...over,
  };
}

describe('claudeDraftArgs', () => {
  it('runs print mode with no tools, no saved session, no settings and no MCP servers', () => {
    const args = claudeDraftArgs('haiku');
    expect(args[0]).toBe('-p');
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual([
      '--tools',
      '',
    ]);
    expect(args).toContain('--no-session-persistence');
    expect(
      args.slice(args.indexOf('--setting-sources'), args.indexOf('--setting-sources') + 2),
    ).toEqual(['--setting-sources', '']);
    expect(args).toContain('--strict-mcp-config');
    expect(args.slice(-2)).toEqual(['--model', 'haiku']);
  });
});

describe('runClaudeDraft', () => {
  it('sends the prompt on stdin with the status hooks silenced', async () => {
    const exec = vi.fn<Exec>(async () => ({ code: 0, stdout: answer('Add it'), stderr: '' }));
    await expect(runClaudeDraft(run(fakeRuntime(exec)))).resolves.toEqual({ text: 'Add it' });
    const [file, , opts] = exec.mock.calls[0];
    expect(file).toBe('/usr/local/bin/claude');
    expect(opts).toMatchObject({ input: 'PROMPT', cwd: '/tmp', timeoutMs: 60_000 });
    // Set, the shims exec the plain CLI: no markers into any terminal.
    expect(opts?.overlayEnv).toEqual({ DOUBLE0_STATUS_OWNER: 'draft' });
  });

  it("runs under the session agent's config dir, set or unset as the agent had it", async () => {
    const exec = vi.fn<Exec>(async () => ({ code: 0, stdout: answer('x'), stderr: '' }));
    await runClaudeDraft(
      run(fakeRuntime(exec), { account: { dir: '/Users/emmaw/.claude-work', explicitDir: true } }),
    );
    expect(exec.mock.calls[0][2]?.env?.CLAUDE_CONFIG_DIR).toBe('/Users/emmaw/.claude-work');
    await runClaudeDraft(
      run(fakeRuntime(exec), { account: { dir: '/Users/emmaw/.claude', explicitDir: false } }),
    );
    // The default login is the variable UNSET - set to ~/.claude is another login.
    expect(exec.mock.calls[1][2]?.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    expect(exec.mock.calls[1][2]?.env?.PATH).toBe('/usr/bin');
  });

  it('sends only what it adds to a host, never the laptop env', async () => {
    const exec = vi.fn<Exec>(async () => ({ code: 0, stdout: answer('x'), stderr: '' }));
    await runClaudeDraft(
      run(fakeRuntime(exec, { remote: 'h1' }), {
        account: { dir: '/home/emmaw/.claude-work', explicitDir: true },
      }),
    );
    const opts = exec.mock.calls[0][2];
    expect(opts?.env).toBeUndefined();
    expect(opts?.overlayEnv).toEqual({
      DOUBLE0_STATUS_OWNER: 'draft',
      CLAUDE_CONFIG_DIR: '/home/emmaw/.claude-work',
    });
  });

  it('refuses a model name that could be a flag before running anything', async () => {
    const exec = vi.fn<Exec>();
    for (const model of ['--dangerously-skip-permissions', '', 'a b', 'x'.repeat(65)]) {
      await expect(runClaudeDraft(run(fakeRuntime(exec), { model }))).resolves.toMatchObject({
        code: 'EINVAL',
      });
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it('says when Claude Code is not installed', async () => {
    const exec = vi.fn<Exec>();
    await expect(runClaudeDraft(run(fakeRuntime(exec, { which: null })))).resolves.toEqual({
      error: 'Claude Code is not installed.',
      code: 'ENOENT',
    });
  });

  it('reads a cancel as cancelled, whatever the process reported', async () => {
    const controller = new AbortController();
    const exec = vi.fn<Exec>(async () => {
      controller.abort();
      return { code: 143, stdout: '', stderr: '' };
    });
    await expect(
      runClaudeDraft(run(fakeRuntime(exec), { signal: controller.signal })),
    ).resolves.toEqual({ error: 'Cancelled.', code: 'ECANCELED' });
  });

  it('passes a timeout or a host error on with its code', async () => {
    const exec = vi.fn<Exec>(async () => {
      throw Object.assign(new Error('not connected'), { code: 'EHOSTDOWN' });
    });
    await expect(runClaudeDraft(run(fakeRuntime(exec)))).resolves.toEqual({
      error: 'not connected',
      code: 'EHOSTDOWN',
    });
  });
});

describe('readClaudeResult', () => {
  it('names a signed-out CLI', () => {
    // Claude Code 2.1.330 with no login: exit 1, this JSON.
    expect(readClaudeResult(answer('Not logged in · Please run /login', true))).toEqual({
      error: 'Claude Code is not signed in.',
      code: 'EAUTH',
    });
  });

  it('reads an expired login as signed out', () => {
    // Claude Code 2.1.338 on a login whose refresh token had expired.
    expect(
      readClaudeResult(
        answer('Failed to authenticate: OAuth session expired and could not be refreshed', true),
      ),
    ).toMatchObject({ code: 'EAUTH' });
  });

  it('says which login is signed out', () => {
    const home = '/Users/emmaw';
    expect(
      signedOutMessage({ dir: '/Users/emmaw/.claude-personal', explicitDir: true }, home),
    ).toBe(
      "Claude Code's login in ~/.claude-personal is signed out. Run `CLAUDE_CONFIG_DIR=~/.claude-personal claude`, then /login.",
    );
    expect(signedOutMessage({ dir: '/Users/emmaw/.claude', explicitDir: false }, home)).toBe(
      "Claude Code's default login (~/.claude) is signed out. Run `claude`, then /login.",
    );
    // A host's path stays as it is.
    expect(signedOutMessage({ dir: '/root/.claude', explicitDir: false }, null)).toContain(
      '(/root/.claude)',
    );
    expect(signedOutMessage(null, home)).toBe(
      'Claude Code is not signed in. Run `claude`, then /login.',
    );
  });

  it('names a usage limit', () => {
    expect(readClaudeResult(answer('Claude usage limit reached', true))).toMatchObject({
      code: 'ELIMIT',
    });
  });

  it('falls back to the first line of what it said', () => {
    expect(readClaudeResult('', 'error: unknown option\nmore')).toEqual({
      error: 'Claude Code: error: unknown option',
      code: 'EAGENT',
    });
    expect(readClaudeResult('', '')).toEqual({
      error: 'Claude Code did not answer.',
      code: 'EAGENT',
    });
  });
});
