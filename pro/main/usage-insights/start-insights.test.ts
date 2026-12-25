import { describe, expect, it, vi } from 'vitest';
import type { FeatureRegistrar, IpcListener } from '@main/pro-ipc';

// Only the switch is under test: everything startInsights itself reaches is stubbed.
vi.mock('electron', () => ({ app: { getAppPath: () => '/app' } }));
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('@main/ipc-util', () => ({ isTrustedSender: () => true }));
vi.mock('@main/host-runtime', () => ({ runtimeFor: () => ({}) }));
vi.mock('../../../src/main/db/client', () => ({ getDb: async () => ({}) }));
vi.mock('../../../src/main/db/ipc', () => ({
  onSessionRowChanged: () => () => {},
  onSessionRowDeleted: () => () => {},
}));
vi.mock('../merge-requests', () => ({ listMergeRequests: async () => ({}) }));
vi.mock('../usage/agent-usage', () => ({ onUsageAccounts: () => () => {} }));

const { INSIGHTS_OFF, startInsightsWhileOn } = await import('./start-insights');
const { INSIGHTS_CHANNELS } = await import('./insights-ipc');

function harness(initiallyOn: boolean) {
  const handlers = new Map<string, IpcListener>();
  const ipc: FeatureRegistrar = {
    handle: (channel, listener) => {
      // Electron throws on a second handler for a channel: so must the fake.
      if (handlers.has(channel)) throw new Error(`second handler for ${channel}`);
      handlers.set(channel, listener);
    },
    removeHandler: (channel) => void handlers.delete(channel),
    on: () => () => {},
  };
  let on = initiallyOn;
  let changed: (() => void) | null = null;
  const stop = vi.fn();
  const start = vi.fn(() => {
    // The real one registers every insights channel.
    for (const c of INSIGHTS_CHANNELS) ipc.handle(c, () => 'live');
    return () => {
      stop();
      for (const c of INSIGHTS_CHANNELS) ipc.removeHandler(c);
    };
  });
  const dispose = startInsightsWhileOn({
    ipc,
    userData: '/tmp/none',
    windows: () => [],
    enabled: () => on,
    onChange: (l) => {
      changed = l;
      return () => (changed = null);
    },
    start,
  });
  const flip = (next: boolean): void => {
    on = next;
    changed?.();
  };
  const ask = (channel: string) => handlers.get(channel)!({} as never);
  return { handlers, start, stop, flip, ask, dispose };
}

describe('usage insights behind the Settings switch', () => {
  it('starts nothing while off, and still answers every insights call', () => {
    const h = harness(false);
    expect(h.start).not.toHaveBeenCalled();
    // A window that still asks gets an answer, never "no handler registered".
    expect(h.ask('insights:glance')).toEqual(INSIGHTS_OFF);
    expect(h.ask('insights:query')).toEqual(INSIGHTS_OFF);
    expect(h.ask('insights:status')).toBeNull();
    expect([...h.handlers.keys()].sort()).toEqual([...INSIGHTS_CHANNELS].sort());
  });

  it('stops indexing and recording the moment it is turned off, and starts again when on', () => {
    const h = harness(true);
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.ask('insights:glance')).toBe('live');
    h.flip(false);
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.ask('insights:glance')).toEqual(INSIGHTS_OFF);
    h.flip(false);
    expect(h.stop).toHaveBeenCalledTimes(1);
    h.flip(true);
    expect(h.start).toHaveBeenCalledTimes(2);
    expect(h.ask('insights:glance')).toBe('live');
  });

  it('lets go of every handler on dispose, on or off', () => {
    const on = harness(true);
    on.dispose();
    expect(on.stop).toHaveBeenCalledTimes(1);
    expect(on.handlers.size).toBe(0);
    const off = harness(false);
    off.dispose();
    expect(off.handlers.size).toBe(0);
  });
});
