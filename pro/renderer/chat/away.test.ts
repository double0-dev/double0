import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';

const { signalStatusChange } = vi.hoisted(() => ({ signalStatusChange: vi.fn() }));
vi.mock('../notifications/notifications', () => ({ signalStatusChange }));

const { raiseAwayAlerts, resetAwayAlertsForTests } = await import('./away');

beforeEach(() => {
  signalStatusChange.mockClear();
  resetAwayAlertsForTests();
});

describe('raiseAwayAlerts', () => {
  it('raises each change through the live alert path, asking main only once', async () => {
    const awayReport = vi.fn(async () => [
      { sessionId: 's1', prev: 'active', next: 'finished' },
      { sessionId: 's2', prev: 'active', next: 'needs-input' },
      { sessionId: 's3', prev: 'active', next: 'bogus' },
    ]);
    stubApi({ chat: { awayReport } });
    raiseAwayAlerts();
    raiseAwayAlerts();
    await vi.waitFor(() => expect(signalStatusChange).toHaveBeenCalledTimes(2));
    expect(signalStatusChange).toHaveBeenCalledWith('s1', 'active', 'finished');
    expect(signalStatusChange).toHaveBeenCalledWith('s2', 'active', 'needs-input');
    expect(awayReport).toHaveBeenCalledTimes(1);
  });

  it("raises a host's alerts that come after the report", async () => {
    let late: ((c: Array<{ sessionId: string; prev: string; next: string }>) => void) | null = null;
    stubApi({
      chat: {
        awayReport: vi.fn(async () => []),
        onAwayLate: vi.fn((cb) => {
          late = cb;
          return () => {};
        }),
      },
    });
    raiseAwayAlerts();
    raiseAwayAlerts();
    expect(late).not.toBeNull();
    late!([{ sessionId: 'h-1', prev: 'active', next: 'finished' }]);
    expect(signalStatusChange).toHaveBeenCalledWith('h-1', 'active', 'finished');
  });

  it('does nothing without the bridge', () => {
    stubApi({});
    expect(() => raiseAwayAlerts()).not.toThrow();
  });
});
