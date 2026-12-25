import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Check for updates automatically": a localStorage setting. Main owns the
 * check timers and learns the choice from Pro's mirror
 * (pro/renderer/updates/auto-check-mirror.ts) - the store itself never talks to
 * main (an app without extensions has
 * no updater).
 */

describe('update-settings', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('defaults to on', async () => {
    const mod = await import('./settings');
    expect(mod.getUpdateSettings()).toEqual({ autoCheck: true });
  });

  it('reads a stored choice, sanitizing junk back to the default', async () => {
    window.localStorage.setItem('double0-update-settings', JSON.stringify({ autoCheck: false }));
    let mod = await import('./settings');
    expect(mod.getUpdateSettings().autoCheck).toBe(false);

    vi.resetModules();
    window.localStorage.setItem('double0-update-settings', '{"autoCheck":"yes"}');
    mod = await import('./settings');
    expect(mod.getUpdateSettings().autoCheck).toBe(true);
  });

  it('update persists and notifies subscribers', async () => {
    const mod = await import('./settings');
    const seen: boolean[] = [];
    mod.subscribeUpdateSettings((s) => seen.push(s.autoCheck));
    mod.updateUpdateSettings({ autoCheck: false });
    expect(seen).toEqual([false]);
    expect(JSON.parse(window.localStorage.getItem('double0-update-settings')!)).toEqual({
      autoCheck: false,
    });
  });

  it('never talks to main itself - a push at module load would go nowhere', async () => {
    // The store loads before main.tsx installs the extension; the boot push
    // lives in Pro's mirror, started at install.
    const setAutoCheck = vi.fn();
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { updater: { setAutoCheck } },
    });
    const mod = await import('./settings');
    mod.updateUpdateSettings({ autoCheck: false });
    expect(setAutoCheck).not.toHaveBeenCalled();
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: undefined });
  });
});
