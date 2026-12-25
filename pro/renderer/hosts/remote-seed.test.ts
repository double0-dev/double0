import { describe, expect, it } from 'vitest';
import {
  SEED_CAP_BYTES,
  decodeRemoteSeed,
  rememberTicks,
  rememberedTicks,
  seedRows,
  tickedBytes,
  validTicks,
  withinSeedCap,
} from './remote-seed';

const entries = [
  { path: '.env', kind: 'file' as const, bytes: 120 },
  { path: 'config/master.key', kind: 'file' as const, bytes: 32 },
  { path: 'node_modules/', kind: 'dir' as const, bytes: 400_000_000 },
  { path: 'apps/web/.next/', kind: 'dir' as const },
  { path: '.worktree/', kind: 'dir' as const, locked: 'never copied' },
];

const mac = { localPlatform: 'darwin-arm64', hostLabel: 'build-box' };

describe('seedRows', () => {
  it('disables build output when the host is another platform, never offers locked folders', () => {
    expect(seedRows(entries, { ...mac, hostPlatform: 'linux-x64' })).toEqual([
      { path: '.env', kind: 'file', bytes: 120, state: 'ok' },
      { path: 'config/master.key', kind: 'file', bytes: 32, state: 'ok' },
      {
        path: 'node_modules/',
        kind: 'dir',
        bytes: 400_000_000,
        state: 'refused',
        note: "built for this computer's OS - run the setup command on build-box",
      },
      {
        path: 'apps/web/.next/',
        kind: 'dir',
        state: 'refused',
        note: "built for this computer's OS - run the setup command on build-box",
      },
    ]);
  });

  it('offers build output marked (never ticked) on the same platform', () => {
    const rows = seedRows(entries, { ...mac, hostPlatform: 'darwin-arm64' });
    expect(rows.find((r) => r.path === 'node_modules/')).toMatchObject({
      state: 'output',
      note: 'build output',
    });
  });

  it('treats a host whose platform is unknown as another platform', () => {
    const rows = seedRows(entries, { ...mac, hostPlatform: null });
    expect(rows.find((r) => r.path === 'node_modules/')?.state).toBe('refused');
  });
});

describe('ticks', () => {
  const rows = seedRows(entries, { ...mac, hostPlatform: 'darwin-arm64' });

  it('sums the ticked sizes and says when one is unknown', () => {
    expect(tickedBytes(rows, ['.env', 'config/master.key'])).toEqual({
      bytes: 152,
      unknown: false,
    });
    expect(tickedBytes(rows, ['.env', 'apps/web/.next/'])).toEqual({ bytes: 120, unknown: true });
  });

  it('holds the ticks to the 64 MiB cap', () => {
    expect(SEED_CAP_BYTES).toBe(64 * 1024 * 1024);
    expect(withinSeedCap(rows, ['.env'])).toBe(true);
    expect(withinSeedCap(rows, ['.env', 'node_modules/'])).toBe(false);
  });

  it('drops a remembered tick that is no longer offered - never ticks it silently', () => {
    const cross = seedRows(entries, { ...mac, hostPlatform: 'linux-x64' });
    expect(validTicks(cross, ['node_modules/', '.env', 'gone.txt', '.worktree/'])).toEqual([
      '.env',
    ]);
  });
});

describe('the memory, per project pair', () => {
  it('starts with nothing for a pair never used, and keeps an emptied list', () => {
    let m = decodeRemoteSeed(null);
    expect(rememberedTicks(m, 'local-1', 'host-1')).toBeNull();
    m = rememberTicks(m, 'local-1', 'host-1', ['.env']);
    m = rememberTicks(m, 'local-1', 'host-2', []);
    expect(rememberedTicks(m, 'local-1', 'host-1')).toEqual(['.env']);
    expect(rememberedTicks(m, 'local-1', 'host-2')).toEqual([]);
    expect(rememberedTicks(decodeRemoteSeed(JSON.stringify(m)), 'local-1', 'host-1')).toEqual([
      '.env',
    ]);
  });

  it('reads anything malformed as nothing remembered', () => {
    expect(decodeRemoteSeed('{oops')).toEqual({});
    expect(decodeRemoteSeed('[1,2]')).toEqual({});
    expect(decodeRemoteSeed(JSON.stringify({ a: { b: { paths: 'x' } } }))).toEqual({
      a: { b: { paths: [] } },
    });
  });
});
