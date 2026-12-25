import { type IpcMainInvokeEvent } from 'electron';
import { isTrustedSender } from '../../../src/main/ipc-util';
import {
  forwardedServerList,
  localServerUrl,
  serverPort,
  serverPorts,
  type ForwardedServer,
} from '../../../src/main/server-urls';
import {
  addTerminalTap,
  localShellPids,
  routedTerminalIds,
  sessionIdOfPty,
  sendToTerminalWindow,
  terminalDrivenBy,
  terminalHostOf,
  terminalsReady,
} from '../../../src/main/terminal';
import { probeServer, ServerChecks } from './server-check';
import { ServerDetector } from './server-detect';
import { listenerPids, listenerVerdict, processParents } from './server-owner';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';

/**
 * The dev servers each terminal announced
 * and, for a remote terminal, their port forwards
 * - Pro, moved here from
 * `terminal.ts` as it was. Fed through the terminal's output tap
 * (`addTerminalTap`): every routed chunk, each adopt replay once per
 * terminal, its end. `registerServers` starts it (browser/start-browser.ts).
 */

/**
 * Loopback URLs each terminal's programs announced - dev servers.
 * Fed every chunk, owned or not, so a
 * window that adopts the terminal later can ask for them.
 */
const servers = new ServerDetector();
/** Terminals whose adopt replay was read for servers (once each). */
const replayScanned = new Set<string>();

/**
 * Which of a LOCAL terminal's URLs are servers that run (server-check.ts):
 * the port answers and its listener is not another terminal's program. Only
 * those reach a window - an agent's reply naming `http://127.0.0.1:9` is text,
 * not a server (2026-11-13). A remote terminal's are announced as printed.
 */
const checks = new ServerChecks({
  probe: (url) => probeServer(url),
  owner: async (id, url) => {
    const port = serverPort(url);
    if (port === null) return 'ok';
    const [listeners, parents, shells] = await Promise.all([
      listenerPids(port),
      processParents(),
      localShellPids().catch(() => new Map<string, number>()),
    ]);
    return listenerVerdict(id, listeners, parents, shells);
  },
  onChange: (id) => pushServers(id),
});

/** The detector's URLs for a local terminal changed: check the new ones. */
function syncChecks(id: string): void {
  if (terminalHostOf(id)) return;
  checks.sync(id, servers.urls(id));
}

/**
 * Port forwarding for remote terminals' dev servers (hosts/port-forward.ts), set by index.ts while remote
 * sessions are wired. A remote terminal's `localhost` is its HOST's: its
 * servers are announced as printed (`open: false`) and nothing listens here
 * until the USER opens one (`forward:open` from any surface that opens a
 * server URL) - text a program prints never binds a local port by itself.
 * Once opened the forward is held by the TERMINAL (main's record of its
 * servers, `openedPorts`), never by a window, so a reload leaks nothing; it
 * goes with the server (the done mark), the tab, the exit or the host.
 */
export type ServerForwarder = {
  /** Open (or share) the forward of `hostId:port` for `ptyId`; the local port, or null. */
  hold: (ptyId: string, hostId: string, port: number) => Promise<number | null>;
  /**
   * The same, bound on this computer's `port` itself or not at all (a sign-in
   * whose browser comes back to `localhost:<port>`); released with the terminal.
   */
  holdFixed?: (ptyId: string, hostId: string, port: number) => Promise<number | null>;
  /** The ports `ptyId` still wants on `hostId`; the others are released. */
  setWanted: (ptyId: string, hostId: string, ports: number[]) => Promise<void>;
  /** The terminal is gone: its forwards are released. */
  release: (ptyId: string) => void;
  localPort: (hostId: string, port: number) => number | null;
  /** The local port this host port was forwarded to last time, or null. */
  remembered: (hostId: string, port: number) => number | null;
  /** Forwards opened or closed (a host removed): re-announce. */
  onChange: (listener: () => void) => () => void;
};
let serverForwarder: ServerForwarder | null = null;
let offForwarderChange: (() => void) | null = null;
/** The host ports the user opened per remote terminal (and that it still announces). */
const openedPorts = new Map<string, Set<number>>();
/** The host each remote terminal with servers runs on (host removal forgets them). */
const serverHosts = new Map<string, string>();

export function setServerForwarder(forwarder: ServerForwarder | null): void {
  offForwarderChange?.();
  offForwarderChange = null;
  serverForwarder = forwarder;
  if (forwarder) {
    offForwarderChange = forwarder.onChange(() => {
      for (const id of routedTerminalIds()) if (terminalHostOf(id)) pushServers(id);
    });
  }
}

/** What a window is told about a terminal's servers (`terminal:servers`, `serverList`). */
function serverPayload(id: string): {
  id: string;
  urls: string[];
  forwarded?: ForwardedServer[];
} {
  const hostId = terminalHostOf(id) ?? serverHosts.get(id) ?? null;
  if (!hostId) return { id, urls: checks.visible(id, servers.urls(id)) };
  const forwarder = serverForwarder;
  if (!forwarder) return { id, urls: [] };
  const opened = openedPorts.get(id);
  const list = forwardedServerList(
    servers.urls(id),
    hostId,
    (port) => (opened?.has(port) ? forwarder.localPort(hostId, port) : null),
    (port) => forwarder.remembered(hostId, port),
  );
  return { id, urls: list.urls, forwarded: list.forwarded };
}

/**
 * A remote terminal's servers changed: the forwards of ports it no longer
 * announces are released (an opened port stays opened while announced), and
 * its window is told.
 */
function syncForwards(id: string): void {
  const hostId = terminalHostOf(id);
  if (!hostId) return;
  serverHosts.set(id, hostId);
  const announced = new Set(serverPorts(servers.urls(id)));
  const opened = [...(openedPorts.get(id) ?? [])].filter((p) => announced.has(p));
  if (opened.length > 0) openedPorts.set(id, new Set(opened));
  else openedPorts.delete(id);
  pushServers(id);
  if (!serverForwarder) return;
  void serverForwarder
    .setWanted(id, hostId, opened)
    .catch(() => undefined)
    .then(() => pushServers(id));
}

/** The terminal's servers are forgotten: so are its forwards. */
function forgetServers(id: string): void {
  servers.forget(id);
  checks.forget(id);
  openedPorts.delete(id);
  serverHosts.delete(id);
  serverForwarder?.release(id);
}

/**
 * `forward:open` (hosts-ipc.ts): the user opened a remote terminal's server
 * from some surface - forward it now. Only for a terminal the asking window
 * drives, on a host, announcing that port; resolves with the local URL.
 */
export async function openServerForward(
  wcId: number,
  ptyId: string,
  port: number,
): Promise<{ url: string } | { error: string; code: string }> {
  if (!terminalDrivenBy(ptyId, wcId)) return { error: 'no such terminal', code: 'ENOENT' };
  const hostId = terminalHostOf(ptyId);
  if (!hostId) return { error: 'not a remote terminal', code: 'EINVAL' };
  const url = servers.urls(ptyId).find((u) => serverPort(u) === port);
  if (!url) return { error: 'that server is not running', code: 'ENOENT' };
  if (!serverForwarder) return { error: 'forwarding is off', code: 'EHOSTDOWN' };
  const local = await serverForwarder.hold(ptyId, hostId, port);
  // The server ended while the listener was bound: let it go again.
  if (local === null || !servers.urls(ptyId).some((u) => serverPort(u) === port)) {
    if (local !== null)
      void serverForwarder.setWanted(ptyId, hostId, [...(openedPorts.get(ptyId) ?? [])]);
    return { error: 'could not forward that port', code: 'EBUSY' };
  }
  serverHosts.set(ptyId, hostId);
  openedPorts.set(ptyId, new Set([...(openedPorts.get(ptyId) ?? []), port]));
  pushServers(ptyId);
  return { url: localServerUrl(url, local) ?? `http://127.0.0.1:${local}` };
}

/**
 * Whether a terminal of session `sessionId` running on `hostId` announces
 * host port `port` - one of `ptyIds` (a relayed `d0 browser` request's
 * terminal and the session's tabs) or the session's own conversation, setup
 * and Commands shells. A relayed open of such a port needs no confirm:
 * an agent driving a dev server it
 * started in another tab of the session works as before.
 */
export function sessionAnnouncesPort(
  hostId: string,
  sessionId: string,
  ptyIds: readonly string[],
  port: number,
): boolean {
  const sid = sessionId.toLowerCase();
  const ids = new Set(ptyIds);
  for (const id of routedTerminalIds()) if (sessionIdOfPty(id) === sid) ids.add(id);
  for (const id of ids) {
    if (terminalHostOf(id) !== hostId) continue;
    if (servers.urls(id).some((u) => serverPort(u) === port)) return true;
  }
  return false;
}

/**
 * The dev servers terminals `ids` announced, as `d0 servers` lists them:
 * a local terminal's only once
 * seen running (server-check.ts - printed is not running), a remote one's as
 * its host printed them (its `localhost` is the host's, where the agent runs).
 */
export function announcedServers(ids: Iterable<string>): { ptyId: string; url: string }[] {
  const out: { ptyId: string; url: string }[] = [];
  for (const id of new Set(ids)) {
    const urls = terminalHostOf(id) ? servers.urls(id) : checks.visible(id, servers.urls(id));
    for (const url of urls) out.push({ ptyId: id, url });
  }
  return out;
}

/**
 * The user stopped `hostId:port` (Settings › Hosts › Forwards): no terminal counts it as opened
 * any more, so a later server change
 * never re-binds it - the next open is the user's again.
 */
export function forgetOpenedPort(hostId: string, port: number): void {
  for (const [id, ports] of [...openedPorts]) {
    if (!ports.has(port) || (terminalHostOf(id) ?? serverHosts.get(id)) !== hostId) continue;
    ports.delete(port);
    if (ports.size === 0) openedPorts.delete(id);
    pushServers(id);
  }
}

/** A host was removed: its terminals' servers (and forwards) are forgotten. */
export function forgetHostServers(hostId: string): void {
  for (const [id, h] of [...serverHosts]) {
    if (h !== hostId) continue;
    forgetServers(id);
    pushServers(id);
  }
}

function pushServers(id: string): void {
  sendToTerminalWindow(id, 'terminal:servers', serverPayload(id));
}

/** The forwarder the hosts set (a host sign-in page's callback port binds through it). */
export function currentServerForwarder(): ServerForwarder | null {
  return serverForwarder;
}

const CHANNELS = ['terminal:serverList'] as const;

/** The detector on every terminal's output, and `terminal:serverList`. */
export function registerServers(ipc: IpcRegistrar): () => void {
  const offTap = addTerminalTap({
    data: (id, data) => {
      if (servers.feed(id, data).length === 0) return;
      // A remote terminal's localhost is its host's: announced as printed
      // until the user opens it (syncForwards, forward:open). A local one's
      // reach the window once checked (checks' onChange).
      if (terminalHostOf(id)) syncForwards(id);
      else syncChecks(id);
    },
    adopted: (id, replay, window) => {
      // A terminal this run of main never saw output from (it lived on in the
      // session daemon across a restart): read its servers off the replay ring.
      if (!replayScanned.has(id)) {
        // Once per terminal: chunks may already have arrived (a busy server
        // logging requests) without the line that named it - the ring has it.
        replayScanned.add(id);
        if (servers.feed(id, replay).length > 0) {
          syncForwards(id);
          syncChecks(id);
        }
      }
      // The window may have asked before this replay came back - tell it now.
      const payload = serverPayload(id);
      if (payload.urls.length > 0 && !window.isDestroyed())
        window.send('terminal:servers', payload);
    },
    gone: (id, window) => {
      const hadServers = serverPayload(id).urls.length > 0;
      forgetServers(id);
      replayScanned.delete(id);
      if (hadServers && window && !window.isDestroyed()) {
        window.send('terminal:servers', serverPayload(id));
      }
    },
  });
  // The dev servers each of these terminals announced (and that are still
  // up as far as the shell says): a window that starts showing a terminal
  // asks once; changes arrive as `terminal:servers` pushes.
  ipc.handle(
    'terminal:serverList',
    async (event: IpcMainInvokeEvent, payload: { ids?: unknown }) => {
      await terminalsReady();
      if (!isTrustedSender(event)) return [];
      const ids = payload?.ids;
      if (!Array.isArray(ids)) return [];
      const out: ReturnType<typeof serverPayload>[] = [];
      for (const id of ids) {
        if (typeof id !== 'string') continue;
        if (!terminalDrivenBy(id, event.sender.id)) continue;
        const entry = serverPayload(id);
        if (entry.urls.length > 0) out.push(entry);
      }
      return out;
    },
  );
  checks.start();
  return () => {
    offTap();
    checks.stop();
    for (const c of CHANNELS) ipc.removeHandler(c);
  };
}
