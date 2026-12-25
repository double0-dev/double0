import { beforeEach, describe, expect, it, vi } from 'vitest';

// The updater's "check automatically" choice reaches main through this mirror:
// main defaults to checking, so a lost
// boot push would leave a user who turned checks off with checks on.

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});

async function load() {
  const settings = await import('./settings');
  const { mirrorAutoCheck } = await import('./auto-check-mirror');
  return { settings, mirrorAutoCheck };
}

describe('mirrorAutoCheck', () => {
  it("tells main the user's choice once when started", async () => {
    window.localStorage.setItem('double0-update-settings', JSON.stringify({ autoCheck: false }));
    const { mirrorAutoCheck } = await load();
    const sink = { setAutoCheck: vi.fn() };
    mirrorAutoCheck(sink);
    expect(sink.setAutoCheck).toHaveBeenCalledTimes(1);
    expect(sink.setAutoCheck).toHaveBeenCalledWith(false);
  });

  it('pushes every later change, and stops once disposed', async () => {
    const { settings, mirrorAutoCheck } = await load();
    const sink = { setAutoCheck: vi.fn() };
    const stop = mirrorAutoCheck(sink);
    settings.updateUpdateSettings({ autoCheck: false });
    expect(sink.setAutoCheck).toHaveBeenLastCalledWith(false);
    stop();
    settings.updateUpdateSettings({ autoCheck: true });
    expect(sink.setAutoCheck).toHaveBeenCalledTimes(2);
  });

  it('pushes a change made in another window (the storage event)', async () => {
    const { mirrorAutoCheck } = await load();
    const sink = { setAutoCheck: vi.fn() };
    mirrorAutoCheck(sink);
    window.localStorage.setItem('double0-update-settings', JSON.stringify({ autoCheck: false }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'double0-update-settings' }));
    expect(sink.setAutoCheck).toHaveBeenLastCalledWith(false);
  });
});
