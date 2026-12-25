import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The hosts store (`double0-hosts`, MACHINE_LOCAL): what a stored host must
 * hold, the Add host form's checks - the target reaches an ssh argv in main,
 * so an option-shaped one is refused here too - and the mirror to main.
 */

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
});

async function load(sync = vi.fn(async () => true)) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      hosts: { sync },
    },
  });
  const store = await import('./hosts-store');
  return { store, sync };
}

describe('validateHostDraft', () => {
  it('accepts an alias, user@host and user@host:port', async () => {
    const { store } = await load();
    expect(store.validateHostDraft({ label: 'Build box', target: 'build-box', port: '' })).toEqual({
      ok: true,
      target: 'build-box',
      port: null,
    });
    expect(
      store.validateHostDraft({ label: 'Build box', target: 'emmaw@build-box:2222', port: '' }),
    ).toEqual({ ok: true, target: 'emmaw@build-box', port: 2222 });
    expect(
      store.validateHostDraft({ label: 'Build box', target: 'emmaw@build-box', port: '2200' }),
    ).toEqual({ ok: true, target: 'emmaw@build-box', port: 2200 });
  });

  it('refuses an option-shaped target, a bad port and an empty name', async () => {
    const { store } = await load();
    // `-oProxyCommand=…` would be an ssh option, not a host.
    const bad = store.validateHostDraft({ label: '', target: '-oProxyCommand=x', port: '99999' });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(Object.keys(bad.errors).sort()).toEqual(['label', 'port', 'target']);
    expect(store.validateHostDraft({ label: 'x', target: 'a b', port: '' }).ok).toBe(false);
    expect(store.validateHostDraft({ label: 'x', target: 'build-box', port: '22a' }).ok).toBe(
      false,
    );
  });
});

describe('the store', () => {
  it('drops stored entries that do not hold up instead of repairing them', async () => {
    window.localStorage.setItem(
      'double0-hosts',
      JSON.stringify([
        { id: 'h1', label: 'Build box', target: 'emmaw@build-box', port: null, addedAt: 1 },
        { id: 'h2', label: 'Evil', target: '-oProxyCommand=x', port: null, addedAt: 1 },
        { id: 'h1', label: 'Duplicate', target: 'build-box', port: null, addedAt: 1 },
        { id: 'h3', label: 'Port', target: 'build-box', port: 0, addedAt: 1 },
      ]),
    );
    const { store, sync } = await load();
    expect(store.getHosts().map((h) => h.id)).toEqual(['h1']);
    expect(store.getHosts()[0]).toMatchObject({ forwardAgent: false, useInstalledNode: false });
    // Main keeps no copy across launches: told at load.
    expect(sync).toHaveBeenCalledWith(store.getHosts());
  });

  it('persists add / update / remove and mirrors each to main', async () => {
    const { store, sync } = await load();
    sync.mockClear();
    const host = store.addHost({
      label: 'Build box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    });
    expect(JSON.parse(window.localStorage.getItem('double0-hosts')!)).toHaveLength(1);
    expect(sync).toHaveBeenLastCalledWith([host]);
    store.updateHost(host.id, { useInstalledNode: true });
    expect(store.getHost(host.id)?.useInstalledNode).toBe(true);
    // An update that would break the guard is ignored.
    store.updateHost(host.id, { target: '-x' });
    expect(store.getHost(host.id)?.target).toBe('emmaw@build-box');
    store.removeHost(host.id);
    expect(store.getHosts()).toEqual([]);
    expect(sync).toHaveBeenLastCalledWith([]);
  });

  it('re-reads on another window’s write', async () => {
    const { store } = await load();
    window.localStorage.setItem(
      'double0-hosts',
      JSON.stringify([{ id: 'h9', label: 'Mini', target: 'mini', port: null, addedAt: 2 }]),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'double0-hosts' }));
    expect(store.getHosts().map((h) => h.label)).toEqual(['Mini']);
  });
});
