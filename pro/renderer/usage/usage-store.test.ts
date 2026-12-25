import { afterEach, describe, expect, it, vi } from 'vitest';

// An answer of another shape (an error) taken for a snapshot crashed the
// status bar's `snapshot.accounts.map` and with it the whole window at launch
// (0.8.4, 2026-11-18).
const REFUSED = { error: 'Untrusted sender' };

async function storeWith(usage: Record<string, unknown>) {
  vi.resetModules();
  vi.stubGlobal('window', { api: { usage } });
  return import('./usage-store');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('usage store', () => {
  it('keeps the empty snapshot when main answers an error', async () => {
    const store = await storeWith({
      onChanged: () => () => {},
      get: async () => REFUSED,
      refresh: async () => REFUSED,
    });
    expect(store.getUsageSnapshot()).toEqual({ accounts: [], ptys: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getUsageSnapshot()).toEqual({ accounts: [], ptys: {} });
    await store.refreshUsage(true);
    expect(store.getUsageSnapshot()).toEqual({ accounts: [], ptys: {} });
  });

  it('takes a real snapshot from main', async () => {
    const snapshot = { accounts: [], ptys: { 'conversation:s1': 'claude:~/.claude' } };
    const store = await storeWith({
      onChanged: () => () => {},
      get: async () => snapshot,
      refresh: async () => snapshot,
    });
    store.getUsageSnapshot();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getUsageSnapshot()).toEqual(snapshot);
  });

  it('lets a push that lands meanwhile win over the first answer', async () => {
    const newer = { accounts: [], ptys: { 'conversation:s2': 'codex:~/.codex' } };
    let push: (s: unknown) => void = () => undefined;
    let release: (s: unknown) => void = () => undefined;
    const get = vi
      .fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise((r) => (release = r)));
    const store = await storeWith({
      onChanged: (cb: (s: unknown) => void) => {
        push = cb;
        return () => undefined;
      },
      get,
      refresh: get,
    });
    store.getUsageSnapshot();
    await new Promise((r) => setTimeout(r, 0));
    push(newer);
    release({ accounts: [], ptys: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getUsageSnapshot()).toEqual(newer);
  });
});
