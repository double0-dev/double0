import { describe, expect, it, vi } from 'vitest';
import { CliChatRouter } from './cli-chat-router';

function setup(inDaemon: Set<string>, daemon = true) {
  const local = {
    open: vi.fn(async () => [{ local: true }]),
    prompt: vi.fn(async () => ({ ok: true as const })),
    cancel: vi.fn(async () => true),
    respond: vi.fn(async () => true),
    answer: vi.fn(async () => true),
    setMode: vi.fn(async () => ({ ok: true as const })),
    release: vi.fn(),
    releaseViewer: vi.fn(),
    close: vi.fn(async () => {}),
    disposeAll: vi.fn(async () => {}),
  };
  const call = vi.fn(async (op: string) => (op === 'cliOpen' ? [{ remote: true }] : { ok: true }));
  const router = new CliChatRouter(local as never, async () =>
    daemon ? { here: async (id: string) => inDaemon.has(id), call: call as never } : null,
  );
  return { router, local, call };
}

describe('CliChatRouter', () => {
  it("runs a tab's chat beside its terminal in the daemon, else here", async () => {
    const { router, local, call } = setup(new Set(['in-daemon']));
    expect(await router.open('in-daemon', '3')).toEqual([{ remote: true }]);
    expect(call).toHaveBeenCalledWith('cliOpen', { ptyId: 'in-daemon', viewer: '3' });
    expect(await router.open('in-main', '3')).toEqual([{ local: true }]);
    expect(local.open).toHaveBeenCalledWith('in-main', '3');
    await router.prompt('in-daemon', 'hi');
    expect(call).toHaveBeenCalledWith('cliPrompt', { ptyId: 'in-daemon', text: 'hi', images: [] });
    expect(local.prompt).not.toHaveBeenCalled();
  });

  it('pages in the rest of a history too big for one daemon reply before answering', async () => {
    const history = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name }));
    const local = { release: vi.fn(), releaseViewer: vi.fn() };
    const call = vi.fn(async (op: string, args: Record<string, unknown>): Promise<unknown> => {
      if (op === 'cliOpen') return { chunks: history.slice(0, 2), total: 4 };
      if (op === 'cliHistory') {
        // One chunk a page, and never past the length the open reported: the
        // fifth came later, and reaches the window as a live chunk.
        const from = args.from as number;
        return history.slice(from, Math.min(from + 1, args.to as number));
      }
      return { ok: true };
    });
    const router = new CliChatRouter(local as never, async () => ({
      here: async () => true,
      call: call as never,
    }));
    expect(await router.open('t', '1')).toEqual(history.slice(0, 4));
    expect(call.mock.calls.filter(([op]) => op === 'cliHistory').map(([, a]) => a)).toEqual([
      { ptyId: 't', from: 2, to: 4 },
      { ptyId: 't', from: 3, to: 4 },
    ]);
    // A tab no longer followed mid-way answers what it had.
    call.mockImplementation(async (op: string) =>
      op === 'cliOpen' ? { chunks: history.slice(0, 2), total: 4 } : null,
    );
    expect(await router.open('t', '1')).toEqual(history.slice(0, 2));
  });

  it('follows a tab on one side only: moving to the daemon ends the watcher here', async () => {
    // Opened before the daemon routed the tab's spawn, then again once it
    // had: two watchers streamed the conversation twice (/clear/clear).
    const inDaemon = new Set<string>();
    const { router, local, call } = setup(inDaemon);
    await router.open('t', '1');
    expect(local.open).toHaveBeenCalledTimes(1);
    inDaemon.add('t');
    await router.open('t', '1');
    // The daemon's watcher takes the permission folder over: kept.
    expect(local.close).toHaveBeenCalledWith('t', { keepAsk: true });
    expect(call).toHaveBeenCalledWith('cliOpen', { ptyId: 't', viewer: '1' });
    // And back: the daemon lets go of this app's viewers there.
    inDaemon.delete('t');
    await router.open('t', '1');
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith('cliRelease', { ptyId: 't', viewer: '1' }),
    );
    expect(local.close).toHaveBeenCalledTimes(1);
  });

  it('pages only the conversation the first page named (a start-over answers no page)', async () => {
    const epoch = { type: 'CUSTOM', name: 'double0.epoch', value: { epoch: 'e1' }, timestamp: 1 };
    const call = vi.fn(async (op: string): Promise<unknown> => {
      if (op === 'cliOpen') return { chunks: [epoch], total: 3 };
      if (op === 'cliHistory') return [{ name: 'b' }, { name: 'c' }];
      return { ok: true };
    });
    const router = new CliChatRouter(
      { release: vi.fn(), releaseViewer: vi.fn() } as never,
      async () => ({
        here: async () => true,
        call: call as never,
      }),
    );
    await router.open('t', '1');
    expect(call).toHaveBeenCalledWith('cliHistory', { ptyId: 't', from: 1, to: 3, epoch: 'e1' });
  });

  it('with no daemon, everything stays here', async () => {
    const { router, local, call } = setup(new Set(['x']), false);
    await router.open('x', '1');
    expect(local.open).toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it("lets go of a window's daemon tabs when it closes, and of a closed tab's viewers", async () => {
    const { router, call } = setup(new Set(['a', 'b']));
    await router.open('a', '1');
    await router.open('b', '1');
    await router.open('b', '2');
    router.releaseViewer('1');
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledWith('cliRelease', { ptyId: 'a', viewer: '1' });
      expect(call).toHaveBeenCalledWith('cliRelease', { ptyId: 'b', viewer: '1' });
    });
    await router.close('b');
    await vi.waitFor(() =>
      expect(call).toHaveBeenCalledWith('cliRelease', { ptyId: 'b', viewer: '2' }),
    );
  });

  it('answers sensibly when the daemon call fails', async () => {
    const { router, call } = setup(new Set(['a']));
    call.mockRejectedValue(new Error('daemon connection closed'));
    expect(await router.open('a', '1')).toBeNull();
    expect(await router.prompt('a', 'hi')).toEqual({
      error: 'The session daemon is not reachable.',
    });
    expect(await router.cancel('a')).toBe(false);
  });
});
