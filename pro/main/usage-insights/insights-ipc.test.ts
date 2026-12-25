import { beforeEach, describe, expect, it, vi } from 'vitest';

const trust = { trusted: true };
vi.mock('@main/ipc-util', () => ({ isTrustedSender: () => trust.trusted }));

import type { FeatureRegistrar } from '@main/pro-ipc';

const { registerInsightsIpc } = await import('./insights-ipc');

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function setup() {
  const handlers = new Map<string, Handler>();
  const ipc = {
    handle: (channel: string, fn: Handler) => void handlers.set(channel, fn),
    removeHandler: (channel: string) => void handlers.delete(channel),
    on: () => () => {},
  } as unknown as FeatureRegistrar;
  const client = {
    index: vi.fn(async () => 123),
    query: vi.fn(async () => ({ ok: 'result' }) as never),
    glance: vi.fn(async () => ({ ok: 'glance' }) as never),
    cancel: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  const sent: unknown[] = [];
  const win = {
    isDestroyed: () => false,
    webContents: { send: (_c: string, v: unknown) => sent.push(v) },
  };
  const clearRecorded = vi.fn(async () => {});
  const indexer = registerInsightsIpc({
    ipc,
    client,
    sources: () => ({ claudeDirs: ['/home/emmaw/.claude'], codexDirs: [], opencodeDb: null }),
    windows: () => [win as never],
    clearRecorded,
    outcomes: async (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { commits: 1 } as never])),
    now: () => 99,
  });
  const call = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender: {} }, ...args);
  return { handlers, client, sent, indexer, call, clearRecorded };
}

const QUERY = {
  roots: [{ key: 'p:1', path: '/work/acme' }],
  include: null,
  period: '7d',
  sessionKeys: {},
};

beforeEach(() => {
  trust.trusted = true;
});

describe('insights IPC', () => {
  it('indexes before the first query of a run, then answers from the worker', async () => {
    const { call, client } = setup();
    expect(await call('insights:query', QUERY)).toEqual({ result: { ok: 'result' } });
    expect(client.index).toHaveBeenCalledTimes(1);
    await call('insights:query', QUERY);
    expect(client.index).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenCalledWith(QUERY, 99);
  });

  it('refuses an untrusted sender and a malformed or option-shaped query', async () => {
    const { call, client } = setup();
    expect(await call('insights:query', { ...QUERY, period: 'forever' })).toEqual({
      error: 'Invalid query',
    });
    expect(await call('insights:query', { ...QUERY, extra: true })).toEqual({
      error: 'Invalid query',
    });
    expect(await call('insights:query', 'roots')).toEqual({ error: 'Invalid query' });
    trust.trusted = false;
    expect(await call('insights:query', QUERY)).toEqual({ error: 'Untrusted sender' });
    expect(await call('insights:clearRecorded')).toEqual({ error: 'Untrusted sender' });
    expect(client.query).not.toHaveBeenCalled();
  });

  it('runs one pass at a time and pushes the status to every window', async () => {
    const { indexer, client, sent } = setup();
    const a = indexer.refresh();
    const b = indexer.refresh();
    expect(a).toBe(b);
    await a;
    expect(client.index).toHaveBeenCalledTimes(1);
    expect(indexer.status()).toMatchObject({
      state: 'idle',
      lastIndexed: 123,
      folders: ['/home/emmaw/.claude'],
    });
    expect(sent.at(-1)).toMatchObject({ state: 'idle' });
  });

  it('reports a failed pass as an error status', async () => {
    const { indexer, client } = setup();
    client.index.mockRejectedValueOnce(new Error('disk gone'));
    await indexer.refresh();
    expect(indexer.status()).toMatchObject({ state: 'error', error: 'disk gone' });
  });

  // The sidebar asks at every window's start: before the run's first pass it
  // must not start the worker (the launch budget) - it answers null.
  it('answers the glance only after a pass, and outcomes for valid session ids only', async () => {
    const { call, client, indexer } = setup();
    expect(await call('insights:glance', QUERY)).toEqual({ glance: null });
    expect(client.glance).not.toHaveBeenCalled();
    await indexer.refresh();
    expect(await call('insights:glance', QUERY)).toEqual({ glance: { ok: 'glance' } });
    const id = '11111111-1111-4111-8111-111111111111';
    expect(await call('insights:outcomes', { sessions: [id] })).toEqual({
      outcomes: { [id]: { commits: 1 } },
    });
    expect(await call('insights:outcomes', { sessions: ['../../etc'] })).toEqual({
      error: 'Invalid request',
    });
    expect(await call('insights:outcomes', { sessions: [id], folder: '/' })).toEqual({
      error: 'Invalid request',
    });
  });

  it('clears what was recorded, and removes every handler on dispose', async () => {
    const { call, clearRecorded, indexer, handlers } = setup();
    expect(await call('insights:clearRecorded')).toEqual({ ok: true });
    expect(clearRecorded).toHaveBeenCalled();
    indexer.dispose();
    expect(handlers.size).toBe(0);
  });
});
