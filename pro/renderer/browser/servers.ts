// Dev servers the terminals of this window announced.
// Main reads every pty's output (main/browser/server-detect.ts)
// and pushes the list per terminal; this keeps it for the views - the terminal's
// "Open preview" chip, the hold-+ menu, the new-tab page, the Commands dock.

import { useSyncExternalStore } from 'react';

let snapshot: ReadonlyMap<string, readonly string[]> = new Map();
/** `ptyId|origin` the user dismissed the chip for (until that server goes away). */
let dismissed: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const seeded = new Set<string>();
let subscribed = false;

function emit(): void {
  for (const l of listeners) l();
}

/**
 * A server of a terminal on a remote host.
 * Until the user opens it, main announces it as the host printed it
 * (`open: false`) and nothing listens on this machine; opening it from any
 * surface goes through `resolveServerUrl` (main's `forward:open`), after which
 * main announces the forward's local `127.0.0.1:<port>` URL instead.
 */
export type ForwardedServer = {
  /** The announced URL: the host's as printed, or the local forward's once open. */
  url: string;
  hostId: string;
  /** The port on the host. */
  port: number;
  /** `localhost:5173` as the host printed it. */
  remote: string;
  /** A local forward listens for it. */
  open: boolean;
  /** Forwarded to this local port last time (a restored tab may re-open it). */
  remembered: number | null;
};

type KnownServer = ForwardedServer & { ptyId: string };

/** Each terminal's forwarded / forwardable servers, as main last announced them. */
let forwardsByPty: ReadonlyMap<string, readonly KnownServer[]> = new Map();
/** URL → its server, over EVERY terminal (two may announce one URL). */
let forwards: ReadonlyMap<string, KnownServer> = new Map();

function rebuildForwards(): void {
  const union = new Map<string, KnownServer>();
  for (const list of forwardsByPty.values()) {
    for (const f of list) if (!union.has(f.url)) union.set(f.url, f);
  }
  forwards = union;
}

/** A chip's dismissal key: a remote server by host and port (its URL changes when opened). */
function dismissKey(ptyId: string, url: string): string {
  const f = forwardsByPty.get(ptyId)?.find((x) => x.url === url);
  return f ? `${ptyId}|host:${f.hostId}:${f.port}` : `${ptyId}|${origin(url)}`;
}

const sameServer = (x: ForwardedServer, y: ForwardedServer): boolean =>
  x.url === y.url &&
  x.hostId === y.hostId &&
  x.port === y.port &&
  x.remote === y.remote &&
  x.open === y.open &&
  x.remembered === y.remembered;

function setUrls(
  ptyId: string,
  urls: readonly string[],
  forwarded: readonly ForwardedServer[] = [],
): void {
  const mine: KnownServer[] = forwarded
    .filter((f) => urls.includes(f.url))
    .map((f) => ({ ...f, ptyId }));
  const before = forwardsByPty.get(ptyId) ?? [];
  const forwardsChanged =
    before.length !== mine.length || before.some((f, i) => !sameServer(f, mine[i]));
  // A forward the user stopped (Settings › Hosts › Forwards) while its server
  // still runs: the server is announced as printed again, and so is its chip -
  // opening it had dismissed the chip under the same host-and-port key, which
  // would otherwise have kept it hidden until the server restarted.
  const stopped = before
    .filter(
      (b) => b.open && mine.some((m) => !m.open && m.hostId === b.hostId && m.port === b.port),
    )
    .map((b) => `${ptyId}|host:${b.hostId}:${b.port}`)
    .filter((k) => dismissed.has(k));
  if (stopped.length > 0) dismissed = new Set([...dismissed].filter((k) => !stopped.includes(k)));
  if (forwardsChanged) {
    const byPty = new Map(forwardsByPty);
    if (mine.length === 0) byPty.delete(ptyId);
    else byPty.set(ptyId, mine);
    forwardsByPty = byPty;
    rebuildForwards();
  }
  const current = snapshot.get(ptyId) ?? [];
  if (current.length === urls.length && current.every((u, i) => u === urls[i])) {
    if (forwardsChanged || stopped.length > 0) emit();
    return;
  }
  const map = new Map(snapshot);
  if (urls.length === 0) map.delete(ptyId);
  else map.set(ptyId, [...urls]);
  snapshot = map;
  // A server that went away takes its dismissal with it: the next start shows the chip again.
  const live = new Set(urls.map((u) => dismissKey(ptyId, u)));
  const keep = new Set([...dismissed].filter((k) => !k.startsWith(`${ptyId}|`) || live.has(k)));
  if (keep.size !== dismissed.size) dismissed = keep;
  emit();
}

function origin(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
}

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  window.api?.terminal?.onServers?.((id, urls, forwarded) => setUrls(id, urls, forwarded));
}

/**
 * Start tracking these terminals: asks main once per terminal for what it
 * already announced (a reload, an adopted session) - pushes do the rest.
 */
export function trackServers(ptyIds: readonly string[]): void {
  ensureSubscribed();
  const fresh = ptyIds.filter((id) => !seeded.has(id));
  if (fresh.length === 0) return;
  for (const id of fresh) seeded.add(id);
  void window.api?.terminal
    ?.serverList?.(fresh)
    .then((list) => {
      // Anything but a list leaves the ids unasked, so the next track asks again.
      if (!Array.isArray(list)) {
        for (const id of fresh) seeded.delete(id);
        return;
      }
      for (const { id, urls, forwarded } of list) setUrls(id, urls, forwarded);
    })
    .catch(() => {
      for (const id of fresh) seeded.delete(id);
    });
}

export function subscribeServers(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Every terminal's servers, oldest first per terminal. */
export function getServers(): ReadonlyMap<string, readonly string[]> {
  return snapshot;
}

export function useServers(): ReadonlyMap<string, readonly string[]> {
  return useSyncExternalStore(subscribeServers, () => snapshot);
}

/** The servers a terminal runs. */
export function useTerminalServers(ptyId: string | null | undefined): readonly string[] {
  const map = useServers();
  return (ptyId && map.get(ptyId)) || EMPTY;
}

const EMPTY: readonly string[] = [];

/** Where a server URL runs (a remote terminal's), or null for a local one. */
export function getServerForward(url: string | null | undefined): ForwardedServer | null {
  return (url && forwards.get(url)) || null;
}

export function useServerForward(url: string | null | undefined): ForwardedServer | null {
  return useSyncExternalStore(subscribeServers, () => getServerForward(url));
}

/** The URL with its origin replaced by `withOrigin`'s (path, query and hash kept). */
function moveOrigin(url: string, withOrigin: string): string {
  try {
    const from = new URL(url);
    const to = new URL(withOrigin);
    const path = from.pathname === '/' ? '' : from.pathname;
    return `${to.protocol}//${to.host}${path}${from.search}${from.hash}`;
  } catch {
    return withOrigin;
  }
}

/**
 * The URL to open for a server URL: unchanged for a local one or an open
 * forward; for a remote server not opened yet, main forwards it now - THE
 * user action that binds a local port - and its local URL comes
 * back. Null when main refused (the server ended, the per-host cap).
 */
export async function resolveServerUrl(url: string): Promise<string | null> {
  const f = forwards.get(url);
  if (!f || f.open) return url;
  const res = await window.api?.hosts?.openForward?.(f.ptyId, f.port);
  if (!res || !('url' in res)) return null;
  return moveOrigin(url, res.url);
}

/** Whether opening this URL must go through `resolveServerUrl` first. */
export function needsForward(url: string | null | undefined): boolean {
  const f = url ? forwards.get(url) : undefined;
  return !!f && !f.open;
}

/**
 * A browser tab restored onto `127.0.0.1:<port>` (a relaunch): the remote
 * server not opened yet whose forward had that local port last time, or
 * null. Re-opening it repeats the user's earlier action.
 */
export function restoredServerFor(url: string | null | undefined): ForwardedServer | null {
  if (!url) return null;
  let port: number;
  try {
    const u = new URL(url);
    if (u.hostname !== '127.0.0.1' || !u.port) return null;
    port = Number(u.port);
  } catch {
    return null;
  }
  for (const f of forwards.values()) if (!f.open && f.remembered === port) return f;
  return null;
}

/**
 * A browser tab on an open forward's local `127.0.0.1:<port>`: what the
 * address bar and the tab name it - the host and the server's port, as the
 * chip does (`build-box:5173`) - or null for any other page. The page still
 * loads from the local port; only the label changes. `labelOf` names a host
 * (Settings › Hosts); a host it does not know keeps the plain origin.
 */
export function forwardedAddress(
  url: string | null | undefined,
  labelOf: (hostId: string) => string | null | undefined,
): string | null {
  const f = openForwardAt(url);
  const label = f ? labelOf(f.hostId) : null;
  return f && label ? `${label}:${f.port}` : null;
}

/** The open forward whose local origin `url` is on, or null. */
export function openForwardAt(url: string | null | undefined): ForwardedServer | null {
  if (!url) return null;
  const o = origin(url);
  for (const f of forwards.values()) if (f.open && origin(f.url) === o) return f;
  return null;
}

export type SessionServer = { url: string; ptyId: string };

/**
 * The servers of a session's terminals (its layout's ptys plus its command
 * shells, `commands:<sessionId>:…`), one per origin, in tab order.
 */
export function sessionServers(
  map: ReadonlyMap<string, readonly string[]>,
  ptyIds: readonly string[],
  sessionId: string | null,
): SessionServer[] {
  const out: SessionServer[] = [];
  const seen = new Set<string>();
  const ids = [...ptyIds];
  if (sessionId)
    for (const id of map.keys())
      if (id.startsWith(`commands:${sessionId}:`) && !ids.includes(id)) ids.push(id);
  for (const ptyId of ids) {
    for (const url of map.get(ptyId) ?? []) {
      const o = origin(url);
      if (seen.has(o)) continue;
      seen.add(o);
      out.push({ url, ptyId });
    }
  }
  return out;
}

/** Hide the chip for this server on this terminal (it comes back on the next start). */
export function dismissServer(ptyId: string, url: string): void {
  const key = dismissKey(ptyId, url);
  if (dismissed.has(key)) return;
  dismissed = new Set([...dismissed, key]);
  emit();
}

export function useServerDismissed(ptyId: string, url: string | undefined): boolean {
  return useSyncExternalStore(
    subscribeServers,
    () => !!url && dismissed.has(dismissKey(ptyId, url)),
  );
}

/** Tests only. */
export function resetServersForTests(): void {
  snapshot = new Map();
  dismissed = new Set();
  forwards = new Map();
  forwardsByPty = new Map();
  seeded.clear();
  subscribed = false;
}

/** Tests only. */
export function isDismissedForTests(ptyId: string, url: string): boolean {
  return dismissed.has(dismissKey(ptyId, url));
}

/** Tests only: what main would push. */
export function pushServersForTests(
  ptyId: string,
  urls: string[],
  forwarded: ForwardedServer[] = [],
): void {
  setUrls(ptyId, urls, forwarded);
}
