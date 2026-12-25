import { connect } from 'node:net';
import { serverOrigin } from './server-detect';

/**
 * Which of a local terminal's announced URLs are servers that really run
 * there.
 *
 * The detector reads text, and text is not a server: an agent's reply or a
 * doc it prints names loopback URLs too (`http://127.0.0.1:9`, a recipe's
 * dummy API host, raised "Dev server ready" over a Claude tab - 2026-11-13).
 * So a URL becomes a chip only once its port takes a connection and its
 * listener is not another terminal's program, and a server that stops
 * answering loses its chip - an agent's background server never prints the
 * shell's `done` mark that clears the others.
 *
 * Remote terminals are not checked here: their `localhost` is the host's,
 * and they are announced as printed until the user opens one (servers.ts).
 *
 * Pure node (no Electron); `servers.ts` owns one.
 */

/** Startup probes after a URL is printed (ms after the previous): a server may print before it listens. */
export const STARTUP_PROBES_MS = [0, 500, 1000, 2000, 4000, 8000] as const;
/** How often every tracked URL is probed again. */
export const SWEEP_MS = 30_000;
/** A live server is hidden only after this many refused probes in a row. */
export const MISSES_TO_HIDE = 2;
/** The newest URLs per terminal that are checked; older ones never show. */
export const MAX_TRACKED = 32;

export type ProbeResult = 'open' | 'closed';
/** `other`: the listener runs in another terminal - this one only named it. */
export type OwnerVerdict = 'ok' | 'other';

export type ServerCheckDeps = {
  probe(url: string): Promise<ProbeResult>;
  owner(id: string, url: string): Promise<OwnerVerdict>;
  /** The URLs `visible` returns for `id` changed. */
  onChange(id: string): void;
};

type State = 'checking' | 'live' | 'down' | 'other';
type Entry = { url: string; state: State; misses: number; busy: boolean };

export class ServerChecks {
  private readonly ptys = new Map<string, Map<string, Entry>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: ServerCheckDeps) {}

  /** Start the periodic re-check. */
  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.ptys.clear();
  }

  /** The detector's URLs for `id` now: new ones start checking, gone ones are dropped. */
  sync(id: string, urls: readonly string[]): void {
    const wanted = urls.slice(-MAX_TRACKED);
    let entries = this.ptys.get(id);
    if (!entries) {
      if (wanted.length === 0) return;
      entries = new Map();
      this.ptys.set(id, entries);
    }
    const origins = new Set(wanted.map(serverOrigin));
    let changed = false;
    for (const [origin, e] of [...entries]) {
      if (origins.has(origin)) continue;
      entries.delete(origin);
      if (e.state === 'live') changed = true;
    }
    for (const url of wanted) {
      const origin = serverOrigin(url);
      if (entries.has(origin)) continue;
      const e: Entry = { url, state: 'checking', misses: 0, busy: false };
      entries.set(origin, e);
      this.startup(id, origin, e, 0);
    }
    if (entries.size === 0) this.ptys.delete(id);
    if (changed) this.deps.onChange(id);
  }

  /** `urls` (the detector's, in order) narrowed to the servers that are up. */
  visible(id: string, urls: readonly string[]): string[] {
    const entries = this.ptys.get(id);
    if (!entries) return [];
    return urls.filter((u) => entries.get(serverOrigin(u))?.state === 'live');
  }

  forget(id: string): void {
    this.ptys.delete(id);
  }

  /** Probe every tracked URL that is not mid-startup (the periodic re-check). */
  sweep(): void {
    for (const [id, entries] of this.ptys) {
      for (const [origin, e] of entries) {
        if (e.state === 'checking' || e.busy) continue;
        void this.check(id, origin, e);
      }
    }
  }

  private current(id: string, origin: string, e: Entry): boolean {
    return this.ptys.get(id)?.get(origin) === e;
  }

  private startup(id: string, origin: string, e: Entry, step: number): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.current(id, origin, e)) return;
      void this.check(id, origin, e).then(() => {
        if (!this.current(id, origin, e) || e.state !== 'checking') return;
        if (step + 1 < STARTUP_PROBES_MS.length) this.startup(id, origin, e, step + 1);
        // Never came up: the sweep keeps asking, a late server still shows.
        else e.state = 'down';
      });
    }, STARTUP_PROBES_MS[step]);
    t.unref?.();
    this.timers.add(t);
  }

  private async check(id: string, origin: string, e: Entry): Promise<void> {
    if (e.busy) return;
    e.busy = true;
    try {
      const result = await this.deps.probe(e.url).catch((): ProbeResult => 'closed');
      if (!this.current(id, origin, e)) return;
      if (result === 'closed') {
        if (e.state === 'live') {
          e.misses += 1;
          if (e.misses >= MISSES_TO_HIDE) this.set(id, e, 'down');
        } else if (e.state === 'other') {
          // The other terminal's server went: whoever listens next is asked again.
          e.state = 'down';
        }
        return;
      }
      e.misses = 0;
      if (e.state === 'live' || e.state === 'other') return;
      const verdict = await this.deps.owner(id, e.url).catch((): OwnerVerdict => 'ok');
      if (!this.current(id, origin, e)) return;
      this.set(id, e, verdict === 'other' ? 'other' : 'live');
    } finally {
      e.busy = false;
    }
  }

  private set(id: string, e: Entry, state: State): void {
    const was = e.state === 'live';
    e.state = state;
    e.misses = 0;
    if (was !== (state === 'live')) this.deps.onChange(id);
  }
}

/** The addresses a loopback URL's host answers on. */
export function probeAddresses(url: string): string[] {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return [];
  }
  if (host === '127.0.0.1') return ['127.0.0.1'];
  if (host === '[::1]' || host === '::1') return ['::1'];
  // localhost, *.localhost (and 0.0.0.0, already rewritten to localhost).
  return ['127.0.0.1', '::1'];
}

/**
 * Whether something listens behind a loopback URL: a TCP connect, closed at
 * once. Only a refusal counts as closed - a connect that hangs means a
 * listener with a full backlog, which is a server.
 */
export async function probeServer(url: string, timeoutMs = 1000): Promise<ProbeResult> {
  let port: number;
  try {
    const u = new URL(url);
    port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  } catch {
    return 'closed';
  }
  const results = await Promise.all(
    probeAddresses(url).map((host) => connectOnce(host, port, timeoutMs)),
  );
  return results.includes('open') ? 'open' : 'closed';
}

function connectOnce(host: string, port: number, timeoutMs: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (r: ProbeResult) => {
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(timeoutMs, () => done('open'));
    socket.once('connect', () => done('open'));
    // ECONNREFUSED, or no such address (an IPv6-less machine's ::1).
    socket.once('error', () => done('closed'));
  });
}
