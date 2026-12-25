import { describe, expect, it, vi } from 'vitest';

/**
 * The git client's half of `window.api.git` (pro/preload/git.ts): pure
 * marshalling, like core's bridge (src/preload/index.test.ts) - an argument
 * that lands in the wrong field reaches main as a wrong path or message.
 */

const invoke = vi.fn(async () => ({}));
vi.mock('electron', () => ({ ipcRenderer: { invoke } }));

const { gitClientBridge } = await import('./git');

const callOf = (fn: () => unknown): [string, unknown] => {
  invoke.mockClear();
  fn();
  expect(invoke, 'expected the call to reach ipcRenderer.invoke').toHaveBeenCalledTimes(1);
  return invoke.mock.calls[0] as unknown as [string, unknown];
};

describe('git client argument marshalling', () => {
  it('keeps cwd first and the file second for a git diff', () => {
    const [channel, payload] = callOf(() =>
      gitClientBridge.diff('/repo', 'README.md', { staged: true }),
    );
    expect(channel).toBe('git:diff');
    expect(payload).toMatchObject({ cwd: '/repo', path: 'README.md', staged: true });
  });

  it('marshals a three-argument resolve without losing the content', () => {
    expect(callOf(() => gitClientBridge.resolve('/repo', 'README.md', '# merged\n'))).toEqual([
      'git:resolve',
      { cwd: '/repo', path: 'README.md', content: '# merged\n' },
    ]);
  });

  it('passes a commit’s summary and description apart', () => {
    const [, payload] = callOf(() => gitClientBridge.commit('/repo', 'Add it', 'Why: because.'));
    expect(payload).toMatchObject({ summary: 'Add it', description: 'Why: because.' });
  });
});
