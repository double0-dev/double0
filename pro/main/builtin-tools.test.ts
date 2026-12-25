import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcListener, IpcRegistrar } from '@main/pro-ipc';

const trust = { trusted: true };
vi.mock('@main/ipc-util', () => ({ isTrustedSender: () => trust.trusted }));

const {
  BUILTIN_TOOLS_FILE,
  builtinToolRefusal,
  builtinTools,
  decodeBuiltinTools,
  onBuiltinToolsChanged,
  registerBuiltinToolsIpc,
  resetBuiltinToolsForTest,
} = await import('./builtin-tools');

type Handler = IpcListener;

let dir: string;
let handlers: Map<string, Handler>;
let dispose: () => void;

const ipc = (): IpcRegistrar => ({
  handle: (channel, listener) => void handlers.set(channel, listener),
  removeHandler: (channel) => void handlers.delete(channel),
});
const set = (value: unknown) => handlers.get('builtinTools:set')!({} as never, value);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'builtin-tools-'));
  handlers = new Map();
  trust.trusted = true;
  resetBuiltinToolsForTest();
});

afterEach(() => {
  dispose?.();
  rmSync(dir, { recursive: true, force: true });
});

describe('the built-in tools switches in main', () => {
  it('reads a missing or malformed value as every tool on', () => {
    expect(decodeBuiltinTools(null)).toEqual({ browser: true, devices: true, insights: true });
    expect(decodeBuiltinTools({ browser: 'no', devices: false, insights: 1 })).toEqual({
      browser: true,
      devices: false,
      insights: true,
    });
  });

  it('starts from the persisted copy, so a d0 call before any window booted follows the user', () => {
    writeFileSync(join(dir, BUILTIN_TOOLS_FILE), JSON.stringify({ browser: false }));
    dispose = registerBuiltinToolsIpc(ipc(), dir);
    expect(builtinTools()).toEqual({ browser: false, devices: true, insights: true });
    expect(builtinToolRefusal('browser')).toMatch(/built-in browser is turned off/);
    expect(builtinToolRefusal('device')).toBeNull();
  });

  it('applies and persists what the renderer mirrors', () => {
    dispose = registerBuiltinToolsIpc(ipc(), dir);
    expect(set({ browser: true, devices: false, insights: false })).toEqual({ ok: true });
    expect(builtinTools()).toEqual({ browser: true, devices: false, insights: false });
    expect(builtinToolRefusal('device')).toMatch(/device tab is turned off/);
    expect(builtinToolRefusal('browser')).toBeNull();
    // Other namespaces are never refused here.
    expect(builtinToolRefusal('commands')).toBeNull();
    const file = join(dir, BUILTIN_TOOLS_FILE);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      browser: true,
      devices: false,
      insights: false,
    });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses an untrusted sender and a malformed payload, changing nothing', () => {
    dispose = registerBuiltinToolsIpc(ipc(), dir);
    trust.trusted = false;
    expect(set({ browser: false, devices: false, insights: false })).toEqual({
      error: 'Untrusted sender',
    });
    trust.trusted = true;
    for (const bad of [
      null,
      false,
      [],
      { browser: false },
      { browser: 0, devices: false, insights: true },
      // An older window's two switches: the insights switch is never guessed.
      { browser: false, devices: false },
    ])
      expect(set(bad)).toHaveProperty('error');
    expect(set({ browser: false, devices: false, insights: true, extra: true })).toHaveProperty(
      'error',
    );
    expect(builtinTools()).toEqual({ browser: true, devices: true, insights: true });
  });

  it('tells its listeners of a change, and only of a change', () => {
    dispose = registerBuiltinToolsIpc(ipc(), dir);
    const seen = vi.fn();
    onBuiltinToolsChanged(seen);
    set({ browser: true, devices: true, insights: true });
    expect(seen).not.toHaveBeenCalled();
    set({ browser: true, devices: true, insights: false });
    expect(seen).toHaveBeenCalledWith({ browser: true, devices: true, insights: false });
  });

  it('removes its handler on dispose', () => {
    dispose = registerBuiltinToolsIpc(ipc(), dir);
    dispose();
    expect(handlers.has('builtinTools:set')).toBe(false);
  });
});
