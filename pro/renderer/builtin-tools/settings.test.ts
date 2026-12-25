import { beforeEach, describe, expect, it, vi } from 'vitest';

// The store reads localStorage at import: seed first, import fresh per test.
async function fresh(stored?: unknown) {
  vi.resetModules();
  if (stored !== undefined)
    window.localStorage.setItem('double0-builtin-tools', JSON.stringify(stored));
  const set = vi.fn(async () => ({ ok: true as const }));
  (window as unknown as { api: unknown }).api = { builtinTools: { set } };
  const store = await import('./settings');
  const note = await import('./unavailable-tab');
  return { ...store, ...note, set };
}

beforeEach(() => {
  window.localStorage.clear();
});

describe('the built-in tools store', () => {
  it('has both tools on by default and tells main at boot', async () => {
    const { getBuiltinTools, set } = await fresh();
    expect(getBuiltinTools()).toEqual({ browser: true, devices: true, insights: true });
    expect(set).toHaveBeenCalledWith({ browser: true, devices: true, insights: true });
  });

  it('keeps what the window booted with while a change waits for a reload', async () => {
    // The slots are registered once per window: the boot copy must not move,
    // or the Settings row would stop offering the reload that applies it.
    const { bootBuiltinTools, getBuiltinTools, updateBuiltinTools, set } = await fresh();
    updateBuiltinTools({ browser: false });
    expect(getBuiltinTools()).toEqual({ browser: false, devices: true, insights: true });
    expect(bootBuiltinTools()).toEqual({ browser: true, devices: true, insights: true });
    expect(set).toHaveBeenLastCalledWith({ browser: false, devices: true, insights: true });
    expect(JSON.parse(window.localStorage.getItem('double0-builtin-tools')!)).toEqual({
      browser: false,
      devices: true,
      insights: true,
    });
  });

  it('boots a window with what was saved, malformed fields reading as on', async () => {
    const { bootBuiltinTools } = await fresh({ browser: false, devices: 'off' });
    expect(bootBuiltinTools()).toEqual({ browser: false, devices: true, insights: true });
  });

  it('follows another window’s change through the storage event', async () => {
    const { getBuiltinTools, set } = await fresh();
    window.localStorage.setItem(
      'double0-builtin-tools',
      JSON.stringify({ browser: true, devices: false }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'double0-builtin-tools' }));
    expect(getBuiltinTools()).toEqual({ browser: true, devices: false, insights: true });
    expect(set).toHaveBeenLastCalledWith({ browser: true, devices: false, insights: true });
  });

  it('turns usage insights off live, telling main and every listener', async () => {
    // Unlike the tabs, insights are no slot: their surfaces follow the
    // switch at once and main stops indexing on the same message.
    const { getBuiltinTools, subscribeBuiltinTools, updateBuiltinTools, set } = await fresh();
    const seen = vi.fn();
    subscribeBuiltinTools(seen);
    updateBuiltinTools({ insights: false });
    expect(getBuiltinTools().insights).toBe(false);
    expect(seen).toHaveBeenLastCalledWith({ browser: true, devices: true, insights: false });
    expect(set).toHaveBeenLastCalledWith({ browser: true, devices: true, insights: false });
  });

  it('names a turned-off tool on its saved tabs, and leaves other kinds to core', async () => {
    const { unavailableTabNote } = await fresh({ browser: false, devices: false });
    expect(unavailableTabNote('browser')?.title).toBe('Built-in browser is off');
    expect(unavailableTabNote('device')?.title).toBe('Device tab is off');
    expect(unavailableTabNote('something-else')).toBeUndefined();
    const on = await fresh({ browser: true, devices: true, insights: true });
    expect(on.unavailableTabNote('browser')).toBeUndefined();
  });
});
