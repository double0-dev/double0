import { createServer, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MISSES_TO_HIDE,
  probeAddresses,
  probeServer,
  ServerChecks,
  STARTUP_PROBES_MS,
  SWEEP_MS,
  type OwnerVerdict,
  type ProbeResult,
} from './server-check';

/** A fake machine: which origins answer and whose they are. */
function world() {
  const open = new Set<string>();
  const owners = new Map<string, OwnerVerdict>();
  const changes: string[] = [];
  const probe = vi.fn<(url: string) => Promise<ProbeResult>>(async (url) =>
    open.has(new URL(url).origin) ? 'open' : 'closed',
  );
  const owner = vi.fn<(id: string, url: string) => Promise<OwnerVerdict>>(
    async (_id, url) => owners.get(new URL(url).origin) ?? 'ok',
  );
  const checks = new ServerChecks({ probe, owner, onChange: (id) => changes.push(id) });
  return { open, owners, changes, probe, owner, checks };
}

const startupTotal = STARTUP_PROBES_MS.reduce<number>((a, b) => a + b, 0);

describe('ServerChecks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never shows a URL whose port nobody listens on', async () => {
    // The bug: an agent's reply quoting `http://127.0.0.1:9` (a recipe's dummy
    // API host) raised a "Dev server ready" chip over a Claude tab.
    const w = world();
    w.checks.sync('a', ['http://127.0.0.1:9']);
    await vi.advanceTimersByTimeAsync(startupTotal + 100);
    expect(w.checks.visible('a', ['http://127.0.0.1:9'])).toEqual([]);
    expect(w.probe).toHaveBeenCalledTimes(STARTUP_PROBES_MS.length);
    expect(w.changes).toEqual([]);
  });

  it('shows a server once its port answers', async () => {
    const w = world();
    w.open.add('http://localhost:5173');
    w.checks.sync('a', ['http://localhost:5173']);
    // Not before the probe answered.
    expect(w.checks.visible('a', ['http://localhost:5173'])).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.checks.visible('a', ['http://localhost:5173'])).toEqual(['http://localhost:5173']);
    expect(w.changes).toEqual(['a']);
    // Settled: no more startup probes.
    await vi.advanceTimersByTimeAsync(startupTotal);
    expect(w.probe).toHaveBeenCalledTimes(1);
  });

  it('waits for a server that prints its URL before it listens', async () => {
    const w = world();
    w.checks.sync('a', ['http://localhost:3000']);
    await vi.advanceTimersByTimeAsync(1600);
    expect(w.checks.visible('a', ['http://localhost:3000'])).toEqual([]);
    w.open.add('http://localhost:3000');
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.checks.visible('a', ['http://localhost:3000'])).toEqual(['http://localhost:3000']);
  });

  it('shows a server that came up after the startup probes at the next sweep', async () => {
    const w = world();
    w.checks.sync('a', ['http://localhost:3000']);
    await vi.advanceTimersByTimeAsync(startupTotal + 100);
    w.open.add('http://localhost:3000');
    w.checks.sweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.checks.visible('a', ['http://localhost:3000'])).toEqual(['http://localhost:3000']);
  });

  it('hides a server another terminal runs, and asks again once it stopped', async () => {
    // An agent naming the dev server that runs in the next tab: the chip
    // belongs to that tab, not this one.
    const w = world();
    w.open.add('http://localhost:5173');
    w.owners.set('http://localhost:5173', 'other');
    w.checks.sync('agent', ['http://localhost:5173']);
    await vi.advanceTimersByTimeAsync(startupTotal + 100);
    expect(w.checks.visible('agent', ['http://localhost:5173'])).toEqual([]);
    expect(w.owner).toHaveBeenCalledTimes(1);
    // Still the other tab's: the sweep does not ask whose it is again.
    w.checks.sweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.owner).toHaveBeenCalledTimes(1);
    // It stopped, and this terminal's own server took the port.
    w.open.delete('http://localhost:5173');
    w.checks.sweep();
    await vi.advanceTimersByTimeAsync(0);
    w.open.add('http://localhost:5173');
    w.owners.set('http://localhost:5173', 'ok');
    w.checks.sweep();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.checks.visible('agent', ['http://localhost:5173'])).toEqual(['http://localhost:5173']);
  });

  it('hides a server that stopped answering, only after repeated refusals', async () => {
    // An agent's background server never prints the shell's done mark: the
    // sweep is the only thing that notices it went.
    const w = world();
    w.open.add('http://localhost:4000');
    w.checks.sync('a', ['http://localhost:4000']);
    await vi.advanceTimersByTimeAsync(0);
    w.checks.start();
    w.open.delete('http://localhost:4000');
    for (let i = 1; i < MISSES_TO_HIDE; i++) {
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      expect(w.checks.visible('a', ['http://localhost:4000'])).toEqual(['http://localhost:4000']);
    }
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(w.checks.visible('a', ['http://localhost:4000'])).toEqual([]);
    expect(w.changes).toEqual(['a', 'a']);
    // Back up (a restart): shown again.
    w.open.add('http://localhost:4000');
    await vi.advanceTimersByTimeAsync(SWEEP_MS);
    expect(w.checks.visible('a', ['http://localhost:4000'])).toEqual(['http://localhost:4000']);
    w.checks.stop();
  });

  it('drops what the detector cleared and ignores a probe that answers after', async () => {
    const w = world();
    let answer: (r: ProbeResult) => void = () => undefined;
    w.probe.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    w.checks.sync('a', ['http://localhost:5173']);
    await vi.advanceTimersByTimeAsync(0);
    // The program ended (done mark): the detector's list is empty.
    w.checks.sync('a', []);
    answer('open');
    await vi.advanceTimersByTimeAsync(0);
    expect(w.checks.visible('a', ['http://localhost:5173'])).toEqual([]);
    expect(w.owner).not.toHaveBeenCalled();
    expect(w.changes).toEqual([]);
  });

  it('tells the window when a shown server is cleared', async () => {
    const w = world();
    w.open.add('http://localhost:5173');
    w.checks.sync('a', ['http://localhost:5173']);
    await vi.advanceTimersByTimeAsync(0);
    w.checks.sync('a', []);
    expect(w.changes).toEqual(['a', 'a']);
  });

  it('keeps the detector order and only the servers that run', async () => {
    const w = world();
    w.open.add('http://localhost:6006');
    w.open.add('http://localhost:3000');
    const urls = ['http://localhost:3000/app', 'http://127.0.0.1:9', 'http://localhost:6006'];
    w.checks.sync('a', urls);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.checks.visible('a', urls)).toEqual([
      'http://localhost:3000/app',
      'http://localhost:6006',
    ]);
  });
});

describe('probeServer', () => {
  let server: Server | null = null;
  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = null;
  });

  async function listen(host: string): Promise<number> {
    server = createServer((s) => s.destroy());
    await new Promise<void>((r) => server!.listen(0, host, () => r()));
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : 0;
  }

  it('answers open for a listening port, through localhost too', async () => {
    const port = await listen('127.0.0.1');
    expect(await probeServer(`http://127.0.0.1:${port}`)).toBe('open');
    expect(await probeServer(`http://localhost:${port}/app`)).toBe('open');
  });

  it('answers closed for a port nobody listens on', async () => {
    const port = await listen('127.0.0.1');
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    expect(await probeServer(`http://127.0.0.1:${port}`)).toBe('closed');
  });

  it('tries the loopback addresses a host name stands for', () => {
    expect(probeAddresses('http://127.0.0.1:3000')).toEqual(['127.0.0.1']);
    expect(probeAddresses('http://[::1]:3000')).toEqual(['::1']);
    expect(probeAddresses('http://localhost:3000')).toEqual(['127.0.0.1', '::1']);
    expect(probeAddresses('http://app.localhost:3000')).toEqual(['127.0.0.1', '::1']);
  });
});
