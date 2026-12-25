import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
  existsSync,
  type FSWatcher,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { USAGE_CAPTURE_HEADER, usageCaptureFileName } from '../main/usage/agent-usage-model';
import { createHostUsage, type HostUsage } from './host-usage-watch';
import type { UsageEvent, UsageGoneEvent } from './usage-protocol';

/**
 * The usage popover's host half: the remote daemon's watch over the captures
 * folder (real files in a temp dir, scanned by hand) and its `usageAsk`
 * (the two CLI exchanges stubbed - usage-ask.test.ts drives the real ones).
 */

let dir: string;
let home: string;
let usage: HostUsage | null = null;
let events: Array<UsageEvent | UsageGoneEvent>;
const alive = new Set<number>();

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'double0-host-usage-'));
  home = join(root, 'home');
  dir = join(root, 'captures');
  mkdirSync(dir, { recursive: true });
  mkdirSync(home);
  events = [];
  alive.clear();
});

afterEach(() => {
  usage?.dispose();
  usage = null;
  rmSync(join(dir, '..'), { recursive: true, force: true, maxRetries: 3 });
});

function start(over: Partial<Parameters<typeof createHostUsage>[0]> = {}): HostUsage {
  usage = createHostUsage({
    dir,
    home,
    env: () => ({ PATH: '/usr/bin' }),
    appVersion: '0.7.0',
    live: false,
    pidAlive: (pid) => alive.has(pid),
    ...over,
  });
  usage.onEvent((ev) => events.push(ev));
  return usage;
}

/** A whole second in the past: utimes and mtimeMs agree on it exactly. */
let clock = Math.floor(Date.now() / 1000) - 1000;

function write(ptyId: string, body: string): void {
  const file = join(dir, usageCaptureFileName(ptyId));
  writeFileSync(file, `${USAGE_CAPTURE_HEADER}\n${body}`);
  clock += 1;
  utimesSync(file, clock, clock);
}

const status = (five: number, apiMs: number, clockText = '10:00') =>
  JSON.stringify({
    rate_limits: { five_hour: { used_percentage: five, resets_at: 1_900_000_000 } },
    cost: { total_api_duration_ms: apiMs },
    clock: clockText,
  });

describe('host usage watch', () => {
  it('tells the clients about a capture once, and not about a status line repaint', () => {
    const u = start();
    write('conversation:a', `claude\n\n/home/emmaw/src\n${status(42, 1000)}`);
    u.scan();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'usage',
      ptyId: 'conversation:a',
      capture: { provider: 'claude', dirEnv: '' },
    });
    // The status line runs again every second: a new mtime, the same limits
    // and API time - no news, nothing crosses the bridge.
    write('conversation:a', `claude\n\n/home/emmaw/src\n${status(42, 1000, '10:01')}`);
    u.scan();
    expect(events).toHaveLength(1);
    // A turn finished: the API time moved - news.
    write('conversation:a', `claude\n\n/home/emmaw/src\n${status(44, 2500)}`);
    u.scan();
    expect(events).toHaveLength(2);
    // The latest capture is what a client attaching now gets.
    expect(u.list().captures).toEqual([
      expect.objectContaining({ ptyId: 'conversation:a', mtimeMs: clock * 1000 }),
    ]);
  });

  it('is news when the same pty runs Claude under another config dir', () => {
    const u = start();
    write('t', `claude\n\n/w\n${status(1, 1)}`);
    u.scan();
    write('t', `claude\n${home}/.claude-work\n/w\n${status(1, 1)}`);
    u.scan();
    expect(events.map((e) => e.type)).toEqual(['usage', 'usage']);
  });

  it('says a capture is gone once its file is (SessionEnd, the shell exited)', () => {
    const u = start();
    write('t', `claude\n\n/w\n{}`);
    u.scan();
    rmSync(join(dir, usageCaptureFileName('t')));
    u.scan();
    expect(events.map((e) => e.type)).toEqual(['usage', 'usage-gone']);
    expect(u.list().captures).toEqual([]);
  });

  it('judges a Codex pid on the host: a dead one removes the capture and is gone', () => {
    const u = start();
    alive.add(4242);
    write('codex-tab', `codex\n\n/w\n4242`);
    u.scan();
    expect(events).toEqual([expect.objectContaining({ type: 'usage', ptyId: 'codex-tab' })]);
    u.scan();
    expect(events).toHaveLength(1);
    alive.delete(4242);
    u.scan();
    expect(events.at(-1)).toEqual({ type: 'usage-gone', ptyId: 'codex-tab' });
    expect(existsSync(join(dir, usageCaptureFileName('codex-tab')))).toBe(false);
  });

  it('keeps a capture a new Codex in the same tab wrote, judging it by its own pid', () => {
    const u = start();
    alive.add(10);
    write('codex-tab', `codex\n\n/w\n10`);
    u.scan();
    // Codex 10 exits and Codex 11 starts in the same tab before the rescan.
    alive.delete(10);
    alive.add(11);
    write('codex-tab', `codex\n\n/w\n11`);
    u.scan();
    expect(events.map((e) => e.type)).toEqual(['usage', 'usage']);
    expect(existsSync(join(dir, usageCaptureFileName('codex-tab')))).toBe(true);
  });

  it('removes the capture of a pty the daemon no longer holds (a killed tab leaves no exit)', () => {
    const live = new Set(['kept', 'closed']);
    const u = start({ isGone: (id) => !live.has(id) });
    alive.add(77);
    write('kept', `claude\n\n/w\n{}`);
    write('closed', `codex\n\n/w\n77`);
    writeFileSync(join(dir, `${usageCaptureFileName('closed')}.statusline`), '');
    u.scan();
    expect(events.map((e) => e.type)).toEqual(['usage', 'usage']);
    // The tab is closed from the laptop: killed, and its Codex child (which
    // ignored the hangup) still runs - the pid alone would keep it mapped.
    live.delete('closed');
    u.scan();
    expect(events.at(-1)).toEqual({ type: 'usage-gone', ptyId: 'closed' });
    expect(existsSync(join(dir, usageCaptureFileName('closed')))).toBe(false);
    expect(existsSync(join(dir, `${usageCaptureFileName('closed')}.statusline`))).toBe(false);
    expect(u.list().captures.map((c) => c.ptyId)).toEqual(['kept']);
  });

  it('skips a partial write and the status line tables beside the captures', () => {
    const u = start();
    writeFileSync(join(dir, usageCaptureFileName('t')), 'double0-usage 1\nclau');
    writeFileSync(join(dir, `${usageCaptureFileName('t')}.statusline`), 'x\ty\n');
    u.scan();
    expect(events).toEqual([]);
  });

  it('watches the folder live and reads a new capture without a manual scan', async () => {
    rmSync(dir, { recursive: true, force: true });
    // The watch is driven by hand: waiting on real macOS file events failed
    // every attempt on the loaded release Mac (v0.7.4's check). What this
    // covers is ours - a change event leads to a (debounced) scan.
    let onChange: () => void = () => {};
    const closed: string[] = [];
    const fake = Object.assign(new EventEmitter(), {
      close: () => closed.push('closed'),
    }) as unknown as FSWatcher;
    const u = start({
      live: true,
      rescanMs: 60_000,
      watchDir: (watched, listener) => {
        expect(watched).toBe(dir);
        onChange = listener;
        return fake;
      },
    });
    // The watch made the folder (0700) - the status line script writes into it.
    expect(existsSync(dir)).toBe(true);
    write('live', `claude\n\n/w\n${status(7, 1)}`);
    // No event yet: the 60 s rescan is the only other reader.
    await new Promise((r) => setTimeout(r, 150));
    expect(events).toEqual([]);
    // A burst of events is one scan, 100 ms later.
    onChange();
    onChange();
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ type: 'usage', ptyId: 'live' });
    u.dispose();
    expect(closed).toEqual(['closed']);
  });
});

describe('host usage ask', () => {
  const asks: Array<{ provider: string; env: NodeJS.ProcessEnv }> = [];
  const fakeAsk = (provider: string) =>
    vi.fn(async (opts: { env: NodeJS.ProcessEnv }) => {
      asks.push({ provider, env: opts.env });
      return { ok: true as const, email: 'emmaw@example.com', plan: 'Max' };
    });

  beforeEach(() => {
    asks.length = 0;
  });

  it("asks the host's own CLI under the account's dir, found on the daemon's PATH", async () => {
    const u = start({
      which: (bin, path) => (path === '/usr/bin' ? `/usr/bin/${bin}` : null),
      askClaude: fakeAsk('claude'),
    });
    expect(
      await u.ask({
        provider: 'claude',
        dir: `${home}/.claude-work`,
        explicitDir: true,
        force: false,
      }),
    ).toEqual({ ok: true, email: 'emmaw@example.com', plan: 'Max' });
    expect(asks[0].env.CLAUDE_CONFIG_DIR).toBe(`${home}/.claude-work`);
  });

  it('refuses a folder outside its home that no live capture names', async () => {
    const u = start({ which: () => '/usr/bin/codex', askCodex: fakeAsk('codex') });
    expect(await u.ask({ provider: 'codex', dir: '/etc', explicitDir: true, force: true })).toEqual(
      { ok: false, error: 'Not an account folder on this host' },
    );
    expect(asks).toEqual([]);
    // A wrapper may pick a dir elsewhere - a live capture naming it allows it.
    alive.add(5);
    write('t', `codex\n/srv/codex-home\n/w\n5`);
    u.scan();
    expect(
      await u.ask({ provider: 'codex', dir: '/srv/codex-home', explicitDir: true, force: true }),
    ).toMatchObject({ ok: true });
  });

  it('says the CLI is missing on the host', async () => {
    const u = start({ which: () => null });
    expect(
      await u.ask({ provider: 'codex', dir: `${home}/.codex`, explicitDir: false, force: true }),
    ).toEqual({ ok: false, error: 'Codex CLI not found', notFound: true });
  });

  it('asks an account at most once a minute unless forced, and never twice at once', async () => {
    let now = 1_000_000;
    const ask = fakeAsk('codex');
    const u = start({ which: () => '/usr/bin/codex', askCodex: ask, now: () => now });
    const a = {
      provider: 'codex' as const,
      dir: `${home}/.codex`,
      explicitDir: false,
      force: false,
    };
    await Promise.all([u.ask(a), u.ask(a)]);
    expect(ask).toHaveBeenCalledTimes(1);
    now += 30_000;
    await u.ask(a);
    expect(ask).toHaveBeenCalledTimes(1);
    await u.ask({ ...a, force: true });
    expect(ask).toHaveBeenCalledTimes(2);
    now += 61_000;
    await u.ask(a);
    expect(ask).toHaveBeenCalledTimes(3);
  });
});
