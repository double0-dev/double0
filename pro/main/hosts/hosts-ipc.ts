import { type WebContents } from 'electron';
import { isTrustedSender } from '../../../src/main/ipc-util';
import { parseHostConfig, type HostConfig, type HostStatus } from './host-config';
import type { HostDirListing } from '../../daemon/remote-fs';
import type { SessionManifest } from './session-manifests';
import type { ForwardInfo } from './port-forward';
import type { HostKeyInfo, SaveKeyResult } from './host-keys';
import {
  signInAgent,
  type AgentAction,
  type AgentAuthRow,
  type SignInAgentId,
} from './agent-sign-in';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';

/**
 * The `hosts:*` IPC behind Settings › Hosts, the Add host dialog and Add
 * project's remote folder picker. The
 * renderer's hosts store (`double0-hosts`) is the source of the host list and
 * mirrors it here with `hosts:sync`; main answers with each host's state
 * (`hosts:changed`) and asks for the login tab when ssh needs the user
 * (`hosts:login`).
 *
 * Every argument is checked: a host id is an id, never an option-shaped
 * string; a host's target passes the ssh guard (host-config.ts) before it can
 * reach an argv.
 */
const CHANNELS = [
  'hosts:sync',
  'hosts:statuses',
  'hosts:connect',
  'hosts:disconnect',
  'hosts:remove',
  'hosts:readDir',
  'hosts:loginCommand',
  'hosts:loginClosed',
  'hosts:requestLogin',
  'hosts:removeRuntime',
  'hosts:removeEverything',
  'hosts:forgetSession',
  'hosts:sessions',
  'forward:open',
  'hosts:forwards',
  'hosts:forwardStop',
  'hosts:forwardPort',
  'hosts:setKey',
  'hosts:keyInfo',
  'hosts:removeKey',
  'hosts:agentAuth',
  'hosts:signInOpen',
  'hosts:signInAction',
] as const;

/** Who holds a forward, as Settings › Hosts › Forwards names it. */
export type ForwardHolder = {
  kind: 'pty' | 'agent' | 'manual';
  /** The terminal behind a `pty` / `agent` holder (the renderer names its session). */
  ptyId?: string;
  /** The chat session behind an agent holder of a chat (`agent:chat:<sid>`). */
  sessionId?: string;
  label: string;
};

export type ForwardRow = {
  port: number;
  localPort: number;
  streams: number;
  holders: ForwardHolder[];
};

/** main's holder keys (index.ts) → what the list shows; an unknown key falls away. */
export function forwardHolder(key: string): ForwardHolder | null {
  if (key.startsWith('signin:')) {
    return { kind: 'pty', ptyId: key.slice(7), label: 'Agent sign-in' };
  }
  if (key.startsWith('pty:')) return { kind: 'pty', ptyId: key.slice(4), label: 'Terminal' };
  if (key.startsWith('agent:chat:')) {
    return { kind: 'agent', sessionId: key.slice(11), label: 'Chat agent' };
  }
  if (key.startsWith('agent:')) {
    return { kind: 'agent', ptyId: key.slice(6), label: 'Agent (d0 browser)' };
  }
  if (key.startsWith('manual:')) return { kind: 'manual', label: 'Opened by hand' };
  return null;
}

/** One host's live forwards for the list, by host port. */
export function forwardRows(list: ForwardInfo[], hostId: string): ForwardRow[] {
  return list
    .filter((f) => f.hostId === hostId)
    .sort((a, b) => a.port - b.port)
    .map((f) => ({
      port: f.port,
      localPort: f.localPort,
      streams: f.streams,
      holders: f.holders.map(forwardHolder).filter((h): h is ForwardHolder => h !== null),
    }));
}

export type HostsManagerLike = {
  sync(configs: HostConfig[]): void;
  statuses(): HostStatus[];
  connect(hostId: string, opts?: { afterLogin?: boolean }): Promise<HostStatus>;
  /** Settings › Hosts › Disconnect - idle until Connect, terminals keep running there. */
  disconnect(hostId: string): Promise<void>;
  remove(hostId: string): Promise<void>;
  readDir(hostId: string, path: string): Promise<HostDirListing>;
  loginCommand(hostId: string): string | null;
  loginClosed(hostId: string): void;
  /** One login tab per host at a time, whichever window asks (host-manager.ts). */
  claimLogin(hostId: string): boolean;
  /** Settings › Hosts › Remove runtime - refused while sessions run there. */
  removeRuntime(hostId: string): Promise<void>;
  /** Settings › Hosts › Remove everything - all of ~/.double0, same refusals. */
  removeEverything(hostId: string): Promise<void>;
  /** The sessions with a live terminal on the host. */
  remoteSessions(hostId: string): Promise<SessionManifest[]>;
  /** Drop a session's manifest on the host - archived, deleted or moved away. */
  forgetSession(hostId: string, sessionId: string): Promise<boolean>;
};

export type HostsIpcDeps = {
  manager: HostsManagerLike;
  /**
   * A host's own private key (host-keys.ts): Add host › Authentication ›
   * Private key. The key text comes in once and never goes back out - the
   * renderer only ever sees the fingerprint.
   */
  keys?: {
    save: (hostId: string, key: unknown) => Promise<SaveKeyResult>;
    info: (hostId: string) => Promise<HostKeyInfo | null>;
    remove: (hostId: string) => Promise<void>;
  };
  /** After a sync: connect the hosts remote projects live on. */
  afterSync?: () => void;
  /**
   * `forward:open` - the user opened a remote terminal's dev server
   * (terminal.ts › openServerForward): forward it, answer the local URL.
   */
  openForward?: (
    wcId: number,
    ptyId: string,
    port: number,
  ) => Promise<{ url: string } | { error: string; code?: string }>;
  /**
   * Settings › Hosts › Forwards: the live forwards, the
   * user's Stop, and "Forward a port…" - an open the user asked for by hand,
   * so it needs no announced server.
   */
  forwards?: {
    list: (hostId: string) => ForwardRow[];
    stop: (hostId: string, port: number) => boolean;
    open: (
      hostId: string,
      port: number,
    ) => Promise<{ url: string } | { error: string; code?: string }>;
  };
  /** Agent sign-in on a host. */
  signIn?: AgentSignInDeps;
};

type IpcError = { error: string; code?: string };

export type AgentSignInDeps = {
  /** Every known CLI's sign-in state on the host, read there (agent-sign-in.ts). */
  auth: (hostId: string) => Promise<{ agents: AgentAuthRow[] } | IpcError>;
  /**
   * "Open sign-in page": the URL the window's sign-in terminal printed,
   * vetted and opened by main (terminal.ts › openSignInPage).
   */
  open: (
    wcId: number,
    ptyId: string,
    url: string,
  ) => Promise<{ ok: true; forwarded: number | null } | IpcError>;
  /** A dialog button: type an agent's install / login into its host terminal. */
  action: (
    wcId: number,
    ptyId: string,
    agent: SignInAgentId,
    action: AgentAction,
  ) => { ok: true } | IpcError;
};

const isPort = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;

const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
export const isHostId = (v: unknown): v is string => typeof v === 'string' && HOST_ID_RE.test(v);

/** At most this many hosts per sync - a renderer flooding main gets nothing. */
const MAX_HOSTS = 64;

export function registerHostsIpc(deps: HostsIpcDeps, ipc: IpcRegistrar): () => void {
  const { manager } = deps;

  // The whole list, every time it changes. An entry that fails the guard is
  // dropped (and with it its connection), never half-trusted.
  ipc.handle('hosts:sync', (event, hosts: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (!Array.isArray(hosts) || hosts.length > MAX_HOSTS) return false;
    const configs: HostConfig[] = [];
    const ids = new Set<string>();
    for (const raw of hosts) {
      const config = parseHostConfig(raw);
      if (!config || ids.has(config.id)) continue;
      ids.add(config.id);
      configs.push(config);
    }
    manager.sync(configs);
    deps.afterSync?.();
    return true;
  });

  ipc.handle('hosts:statuses', (event) => {
    if (!isTrustedSender(event)) return [];
    return manager.statuses();
  });

  ipc.handle('hosts:connect', async (event, hostId: unknown, opts: unknown) => {
    if (!isTrustedSender(event)) return null;
    if (!isHostId(hostId)) return null;
    // The login tab's "ssh got through" (host-login-dialog.tsx): only a literal true counts.
    const afterLogin =
      typeof opts === 'object' &&
      opts !== null &&
      (opts as { afterLogin?: unknown }).afterLogin === true;
    try {
      return await (afterLogin ? manager.connect(hostId, { afterLogin }) : manager.connect(hostId));
    } catch {
      return null;
    }
  });

  ipc.handle('hosts:disconnect', async (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (!isHostId(hostId)) return false;
    await manager.disconnect(hostId);
    return true;
  });

  ipc.handle('hosts:remove', async (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (!isHostId(hostId)) return false;
    await manager.remove(hostId);
    await deps.keys?.remove(hostId).catch(() => undefined);
    return true;
  });

  ipc.handle('hosts:setKey', async (event, payload: { hostId?: unknown; key?: unknown }) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted sender' };
    const hostId = payload?.hostId;
    if (!isHostId(hostId)) return { ok: false, error: 'bad host' };
    if (!deps.keys) return { ok: false, error: 'not available' };
    try {
      return await deps.keys.save(hostId, payload?.key);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipc.handle('hosts:keyInfo', async (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return null;
    if (!isHostId(hostId) || !deps.keys) return null;
    return deps.keys.info(hostId).catch(() => null);
  });

  ipc.handle('hosts:removeKey', async (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (!isHostId(hostId) || !deps.keys) return false;
    await deps.keys.remove(hostId);
    return true;
  });

  ipc.handle('hosts:readDir', async (event, payload: { hostId?: unknown; path?: unknown }) => {
    if (!isTrustedSender(event)) return { error: 'untrusted sender' };
    const hostId = payload?.hostId;
    const path = payload?.path;
    if (!isHostId(hostId)) return { error: 'bad host' };
    if (
      typeof path !== 'string' ||
      path.length === 0 ||
      path.length > 4096 ||
      path.includes('\0') ||
      !(path === '~' || path.startsWith('~/') || path.startsWith('/'))
    ) {
      return { error: 'bad path' };
    }
    try {
      return await manager.readDir(hostId, path);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return /unreachable/i.test(message)
        ? { error: 'Host is unreachable', code: 'EHOSTDOWN' }
        : { error: message };
    }
  });

  ipc.handle('hosts:loginCommand', (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return null;
    if (!isHostId(hostId)) return null;
    return manager.loginCommand(hostId);
  });

  ipc.handle('hosts:loginClosed', (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (!isHostId(hostId)) return false;
    manager.loginClosed(hostId);
    return true;
  });

  // A window wants to show the login tab (the Add host dialog saw
  // `needs-login`): granted only when no other window shows one for that host
  // - main's own ask (`hosts:login`) and every window's go through the same
  // claim, so two login terminals never race one ssh prompt.
  ipc.handle('hosts:requestLogin', (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (!isHostId(hostId)) return false;
    return manager.claimLogin(hostId);
  });

  // Remove the runtime from a host, or everything double0 put
  // there: only when connected and no terminal lives there - the manager
  // refuses otherwise, with a code the dialog words (EHOSTDOWN / EBUSY).
  for (const [channel, scope] of [
    ['hosts:removeRuntime', 'runtime'],
    ['hosts:removeEverything', 'all'],
  ] as const) {
    ipc.handle(channel, async (event, hostId: unknown) => {
      if (!isTrustedSender(event)) return { error: 'untrusted sender', code: 'EACCES' };
      if (!isHostId(hostId)) return { error: 'bad host', code: 'EINVAL' };
      try {
        await (scope === 'all' ? manager.removeEverything(hostId) : manager.removeRuntime(hostId));
        return { ok: true };
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        return {
          error: err instanceof Error ? err.message : String(err),
          ...(typeof code === 'string' ? { code } : {}),
        };
      }
    });
  }

  ipc.handle(
    'hosts:forgetSession',
    async (event, payload: { hostId?: unknown; sessionId?: unknown }) => {
      if (!isTrustedSender(event)) return false;
      if (!isHostId(payload?.hostId) || typeof payload.sessionId !== 'string') return false;
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(payload.sessionId)
      ) {
        return false;
      }
      try {
        return await manager.forgetSession(payload.hostId, payload.sessionId);
      } catch {
        return false;
      }
    },
  );

  ipc.handle('hosts:sessions', async (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return { error: 'untrusted sender', code: 'EACCES' };
    if (!isHostId(hostId)) return { error: 'bad host', code: 'EINVAL' };
    try {
      return { sessions: await manager.remoteSessions(hostId) };
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      return {
        error: err instanceof Error ? err.message : String(err),
        ...(typeof code === 'string' ? { code } : {}),
      };
    }
  });

  // A remote terminal's server, opened by the user:
  // nothing listens on this machine before this call. The terminal
  // must be one the asking window drives and announce that port right now.
  ipc.handle(
    'forward:open',
    async (event: { sender?: { id?: number } }, payload: { ptyId?: unknown; port?: unknown }) => {
      if (!isTrustedSender(event as never)) return { error: 'untrusted sender', code: 'EACCES' };
      const ptyId = payload?.ptyId;
      const port = payload?.port;
      if (typeof ptyId !== 'string' || ptyId.length === 0 || ptyId.length > 200 || !isPort(port)) {
        return { error: 'bad arguments', code: 'EINVAL' };
      }
      if (!deps.openForward) return { error: 'forwarding is off', code: 'EHOSTDOWN' };
      const wcId = event.sender?.id;
      if (typeof wcId !== 'number') return { error: 'no window', code: 'EINVAL' };
      try {
        return await deps.openForward(wcId, ptyId, port);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipc.handle('hosts:forwards', (event, payload: { hostId?: unknown }) => {
    if (!isTrustedSender(event)) return { error: 'untrusted sender', code: 'EACCES' };
    if (!isHostId(payload?.hostId)) return { error: 'bad host', code: 'EINVAL' };
    return { forwards: deps.forwards?.list(payload.hostId) ?? [] };
  });

  ipc.handle('hosts:forwardStop', (event, payload: { hostId?: unknown; port?: unknown }) => {
    if (!isTrustedSender(event)) return { error: 'untrusted sender', code: 'EACCES' };
    if (!isHostId(payload?.hostId) || !isPort(payload?.port)) {
      return { error: 'bad arguments', code: 'EINVAL' };
    }
    return { stopped: deps.forwards?.stop(payload.hostId, payload.port) ?? false };
  });

  ipc.handle('hosts:forwardPort', async (event, payload: { hostId?: unknown; port?: unknown }) => {
    if (!isTrustedSender(event)) return { error: 'untrusted sender', code: 'EACCES' };
    if (!isHostId(payload?.hostId) || !isPort(payload?.port)) {
      return { error: 'bad arguments', code: 'EINVAL' };
    }
    if (!deps.forwards) return { error: 'forwarding is off', code: 'EHOSTDOWN' };
    try {
      return await deps.forwards.open(payload.hostId, payload.port);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipc.handle('hosts:agentAuth', async (event, hostId: unknown) => {
    if (!isTrustedSender(event)) return { error: 'untrusted sender', code: 'EACCES' };
    if (!isHostId(hostId)) return { error: 'bad host', code: 'EINVAL' };
    if (!deps.signIn) return { error: 'not available', code: 'ENOTSUP' };
    try {
      return await deps.signIn.auth(hostId);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipc.handle(
    'hosts:signInOpen',
    async (event: { sender?: { id?: number } }, payload: { ptyId?: unknown; url?: unknown }) => {
      if (!isTrustedSender(event as never)) return { error: 'untrusted sender', code: 'EACCES' };
      const ptyId = payload?.ptyId;
      const url = payload?.url;
      if (
        typeof ptyId !== 'string' ||
        ptyId.length === 0 ||
        ptyId.length > 200 ||
        typeof url !== 'string' ||
        url.length === 0 ||
        url.length > 8192
      ) {
        return { error: 'bad arguments', code: 'EINVAL' };
      }
      if (!deps.signIn) return { error: 'not available', code: 'ENOTSUP' };
      const wcId = event.sender?.id;
      if (typeof wcId !== 'number') return { error: 'no window', code: 'EINVAL' };
      try {
        return await deps.signIn.open(wcId, ptyId, url);
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipc.handle(
    'hosts:signInAction',
    (
      event: { sender?: { id?: number } },
      payload: { ptyId?: unknown; agent?: unknown; action?: unknown },
    ) => {
      if (!isTrustedSender(event as never)) return { error: 'untrusted sender', code: 'EACCES' };
      const ptyId = payload?.ptyId;
      const agent = typeof payload?.agent === 'string' ? signInAgent(payload.agent) : null;
      const action = payload?.action;
      if (
        typeof ptyId !== 'string' ||
        ptyId.length === 0 ||
        ptyId.length > 200 ||
        !agent ||
        (action !== 'login' && action !== 'install')
      ) {
        return { error: 'bad arguments', code: 'EINVAL' };
      }
      if (!deps.signIn) return { error: 'not available', code: 'ENOTSUP' };
      const wcId = event.sender?.id;
      if (typeof wcId !== 'number') return { error: 'no window', code: 'EINVAL' };
      return deps.signIn.action(wcId, ptyId, agent.id, action);
    },
  );

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}

/** A forward opened, closed or changed holders: every window's list re-reads. */
export function pushForwardsChanged(windows: WebContents[]): void {
  for (const wc of windows) if (!wc.isDestroyed()) wc.send('hosts:forwardsChanged');
}

/** Every window hears every host's state. */
export function pushHostStatuses(windows: WebContents[], statuses: HostStatus[]): void {
  for (const wc of windows) if (!wc.isDestroyed()) wc.send('hosts:changed', statuses);
}

/** The main window shows the login tab for a host ssh needs the user for. */
export function pushLoginNeeded(wc: WebContents | null, hostId: string): void {
  if (wc && !wc.isDestroyed()) wc.send('hosts:login', { hostId });
}
