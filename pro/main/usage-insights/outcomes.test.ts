import { describe, expect, it, vi } from 'vitest';
import { baseOf, basesOf, parseShortstat, sessionOutcome, type OutcomeDeps } from './outcomes';

const SHA = 'a'.repeat(40);
const run = (out: Record<string, string>): OutcomeDeps['exec'] =>
  vi.fn(async (_folder: string, args: string[]) => {
    const key = args.join(' ');
    return key in out
      ? { code: 0, stdout: out[key], stderr: '' }
      : { code: 128, stdout: '', stderr: 'no' };
  });

describe('sessionOutcome', () => {
  it('counts commits and lines since the recorded start, and finds the branch request', async () => {
    const exec = run({
      'rev-parse --abbrev-ref HEAD': 'feature/login\n',
      [`rev-list --count ${SHA}..HEAD`]: '3\n',
      [`diff --shortstat ${SHA}`]: ' 4 files changed, 120 insertions(+), 8 deletions(-)\n',
    });
    const requests = vi.fn(async () => [
      { number: 7, url: 'https://example.com/acme/pull/7', draft: false, sourceBranch: 'other' },
      {
        number: 241,
        url: 'https://example.com/acme/pull/241',
        draft: true,
        sourceBranch: 'feature/login',
      },
    ]);
    expect(
      await sessionOutcome(
        '/work/acme/.worktree/login',
        { sha: SHA, branch: 'feature/login' },
        { exec, requests },
      ),
    ).toEqual({
      commits: 3,
      added: 120,
      removed: 8,
      branch: 'feature/login',
      request: { number: 241, url: 'https://example.com/acme/pull/241', draft: true },
    });
  });

  // A session from before the feature has no recorded start: unknown, never zero.
  it('reads unknown without a recorded start, and survives git failing', async () => {
    const exec = run({});
    expect(
      await sessionOutcome('/w', undefined, { exec, requests: async () => null }),
    ).toMatchObject({ commits: null, added: null });
    expect(exec).not.toHaveBeenCalled();
    expect(
      await sessionOutcome('/w', { sha: SHA, branch: null }, { exec, requests: async () => null }),
    ).toMatchObject({ commits: null, request: null });
  });

  it('records a start from HEAD, never from a detached or broken checkout', async () => {
    expect(
      await baseOf(
        '/w',
        run({ 'rev-parse HEAD': `${SHA}\n`, 'rev-parse --abbrev-ref HEAD': 'fix/webhook\n' }),
      ),
    ).toEqual({ sha: SHA, branch: 'fix/webhook' });
    expect(
      await baseOf(
        '/w',
        run({ 'rev-parse HEAD': `${SHA}\n`, 'rev-parse --abbrev-ref HEAD': 'HEAD\n' }),
      ),
    ).toEqual({ sha: SHA, branch: null });
    expect(await baseOf('/w', run({}))).toBeNull();
  });

  it('parses shortstat and keeps the latest start per session', () => {
    expect(parseShortstat(' 1 file changed, 1 insertion(+)')).toEqual({ added: 1, removed: 0 });
    expect(
      basesOf([
        { t: 1, e: 'base', session: 's', sha: 'b'.repeat(40), branch: 'x' },
        { t: 2, e: 'base', session: 's', sha: SHA, branch: 'y' },
      ]).get('s'),
    ).toEqual({ sha: SHA, branch: 'y' });
  });
});
