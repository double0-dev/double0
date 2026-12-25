import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { HostConfigPayload, HostStatusPayload } from '../../src/preload/index';
import type { SessionManifest } from '../main/hosts/session-manifests';
import type { ForwardRow } from '../main/hosts/hosts-ipc';
import type { HostKeyInfo, SaveKeyResult } from '../main/hosts/host-keys';
import type { AgentAction, AgentAuthRow, SignInAgentId } from '../main/hosts/agent-sign-in';
import type { FolderOrigin, ScannedFolder } from '../main/hosts/projects-origins';

/**
 * The remote hosts' bridges - Pro: `window.api.hosts`, `.handover`
 * and `.projects`, spread in by `proPreload.bridges`. An app without extensions has
 * none; its host status feed reads `hosts` only when it is there.
 */

export type RemoteSessionManifestPayload = SessionManifest;

/** One side of a session handover (main/handover-git.ts › inspectSide). */
export type HandoverSide = {
  repoRoot: string;
  branch: string | null;
  dirty: boolean;
  originUrl: string | null;
  head: string | null;
  /** How messages name this machine: a host's label, this computer's name (never in a commit). */
  machine: string;
  /** origin's default branch, null when unknown - a handover never moves it. */
  defaultBranch: string | null;
};
export type HandoverErr = { error: string; code?: string };

export const hostsBridge = {
  /** The whole hosts store (`double0-hosts`), every time it changes. */
  sync: (hosts: HostConfigPayload[]): Promise<boolean> => ipcRenderer.invoke('hosts:sync', hosts),
  statuses: (): Promise<HostStatusPayload[]> => ipcRenderer.invoke('hosts:statuses'),
  /**
   * Connect (or reconnect now); resolves with the host's state once settled.
   * `afterLogin`: the login tab just got through (a refusal now is final
   * where no shared master keeps the sign-in - Windows).
   */
  connect: (hostId: string, opts?: { afterLogin?: boolean }): Promise<HostStatusPayload | null> =>
    opts
      ? ipcRenderer.invoke('hosts:connect', hostId, opts)
      : ipcRenderer.invoke('hosts:connect', hostId),
  /** Drop the connection and stay idle until Connect (terminals keep running there). */
  disconnect: (hostId: string): Promise<boolean> => ipcRenderer.invoke('hosts:disconnect', hostId),
  remove: (hostId: string): Promise<boolean> => ipcRenderer.invoke('hosts:remove', hostId),
  /** Keep a host's own private key (checked by ssh-keygen in main); never read back. */
  setKey: (hostId: string, key: string): Promise<SaveKeyResult> =>
    ipcRenderer.invoke('hosts:setKey', { hostId, key }),
  keyInfo: (hostId: string): Promise<HostKeyInfo | null> =>
    ipcRenderer.invoke('hosts:keyInfo', hostId),
  removeKey: (hostId: string): Promise<boolean> => ipcRenderer.invoke('hosts:removeKey', hostId),
  /** The user opened a remote terminal's dev server: forward it, get the local URL. */
  openForward: (
    ptyId: string,
    port: number,
  ): Promise<{ url: string } | { error: string; code?: string }> =>
    ipcRenderer.invoke('forward:open', { ptyId, port }),
  /**
   * Settings › Hosts › Remove runtime: stops the host's idle daemons and
   * deletes `~/.double0/runtime` and `node` there. Refused while a terminal
   * runs on the host or it is not connected.
   */
  removeRuntime: (hostId: string): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:removeRuntime', hostId),
  removeEverything: (hostId: string): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:removeEverything', hostId),
  /** Drop a session's manifest on its host (archived, deleted, moved away). */
  forgetSession: (hostId: string, sessionId: string): Promise<boolean> =>
    ipcRenderer.invoke('hosts:forgetSession', { hostId, sessionId }),
  /** The sessions with a live terminal on the host, from their manifests. */
  sessions: (
    hostId: string,
  ): Promise<{ sessions: RemoteSessionManifestPayload[] } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:sessions', hostId),
  /** A host's folders (`~` = its home), realpath'd - the remote folder picker. */
  readDir: (
    hostId: string,
    path: string,
  ): Promise<
    | { path: string; entries: { name: string; isDir: boolean; isRepo?: boolean }[] }
    | { error: string; code?: string }
  > => ipcRenderer.invoke('hosts:readDir', { hostId, path }),
  /** Settings › Hosts › Forwards: the host's live forwards and who holds each. */
  forwards: (
    hostId: string,
  ): Promise<{ forwards: ForwardRow[] } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:forwards', { hostId }),
  /** Stop a forward, whoever holds it - nothing re-binds it until the user opens it again. */
  forwardStop: (
    hostId: string,
    port: number,
  ): Promise<{ stopped: boolean } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:forwardStop', { hostId, port }),
  /** "Forward a port…": the user's own open; resolves with the local URL. */
  forwardPort: (
    hostId: string,
    port: number,
  ): Promise<{ url: string } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:forwardPort', { hostId, port }),
  /** A forward opened, closed or changed holders (re-read `forwards`). */
  onForwardsChanged: (cb: () => void): (() => void) => {
    const handler = (): void => cb();
    ipcRenderer.on('hosts:forwardsChanged', handler);
    return () => ipcRenderer.removeListener('hosts:forwardsChanged', handler);
  },
  /** Every known agent CLI's sign-in state on a host. */
  agentAuth: (
    hostId: string,
  ): Promise<{ agents: AgentAuthRow[] } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:agentAuth', hostId),
  /**
   * "Open sign-in page": main vets the URL a sign-in terminal printed against
   * the agent's own origins, forwards its callback port if it has one, opens it.
   */
  signInOpen: (
    ptyId: string,
    url: string,
  ): Promise<{ ok: true; forwarded: number | null } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:signInOpen', { ptyId, url }),
  /** A dialog button: main types the agent's install or login into the host terminal. */
  signInAction: (
    ptyId: string,
    agent: SignInAgentId,
    action: AgentAction,
  ): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('hosts:signInAction', { ptyId, agent, action }),
  /** The ssh line the login tab runs (passwords, passphrases, host keys go there). */
  loginCommand: (hostId: string): Promise<string | null> =>
    ipcRenderer.invoke('hosts:loginCommand', hostId),
  loginClosed: (hostId: string): Promise<boolean> =>
    ipcRenderer.invoke('hosts:loginClosed', hostId),
  /** May this window show the host's login tab? False while another one does. */
  requestLogin: (hostId: string): Promise<boolean> =>
    ipcRenderer.invoke('hosts:requestLogin', hostId),
  onChanged: (cb: (statuses: HostStatusPayload[]) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, statuses: HostStatusPayload[]): void => cb(statuses);
    ipcRenderer.on('hosts:changed', handler);
    return () => ipcRenderer.removeListener('hosts:changed', handler);
  },
  /** ssh needs the user for this host: show its login tab. */
  onLoginNeeded: (cb: (hostId: string) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, payload: { hostId: string }): void => cb(payload.hostId);
    ipcRenderer.on('hosts:login', handler);
    return () => ipcRenderer.removeListener('hosts:login', handler);
  },
};

/**
 * "Move session to …" (main/handover.ts):
 * each side's git state, the WIP commit + push on the source, the fetch +
 * worktree on the target and the Claude transcript move. The renderer drives
 * the steps (lib/session/handover.ts).
 */
export const handoverBridge = {
  inspect: (path: string): Promise<HandoverSide | HandoverErr> =>
    ipcRenderer.invoke('handover:inspect', { path }),
  /** `toHostId`: where the session moves (null = this computer) - the WIP commit names it. */
  commitPush: (
    cwd: string,
    branch: string,
    toHostId: string | null,
  ): Promise<{ committed: boolean; pushed: true; clean: boolean; head: string } | HandoverErr> =>
    ipcRenderer.invoke('handover:commitPush', { cwd, branch, toHostId }),
  prepareTarget: (
    repoRoot: string,
    branch: string,
    worktreePath: string,
  ): Promise<{ worktreePath: string; head: string } | HandoverErr> =>
    ipcRenderer.invoke('handover:prepareTarget', { repoRoot, branch, worktreePath }),
  transcript: (args: {
    fromCwd: string;
    fromSessionId: string;
    toCwd: string;
    toSessionId: string;
  }): Promise<
    | { ok: true; claudeSessionId: string; bytes: number }
    | { ok: false; reason: 'no-conversation' }
    | HandoverErr
  > => ipcRenderer.invoke('handover:transcript', args),
  /** Is `branch` checked out in a worktree on the target? Asked before anything changes. */
  targetCheck: (
    repoRoot: string,
    branch: string,
  ): Promise<{ checkedOutAt: string | null } | HandoverErr> =>
    ipcRenderer.invoke('handover:targetCheck', { repoRoot, branch }),
  /** End every shell of the session that moved away (any window's) and drop its host manifest. */
  endSource: (sessionId: string, folder: string): Promise<{ ended: string[] } | HandoverErr> =>
    ipcRenderer.invoke('handover:endSource', { sessionId, folder }),
};

/**
 * Which repository each project folder is a checkout of, on any machine
 * - Run on and the handover find a sibling by it.
 */
export const projectsBridge = {
  origins: (
    hostId: string | null,
    paths: string[],
  ): Promise<{ origins: FolderOrigin[] } | { error: string; code?: string }> =>
    ipcRenderer.invoke('projects:origins', { hostId, paths }),
  /** The bounded look for a clone on a host nobody added as a project yet. */
  scanHost: (
    hostId: string,
  ): Promise<{ folders: ScannedFolder[]; truncated: boolean } | { error: string; code?: string }> =>
    ipcRenderer.invoke('projects:scanHost', { hostId }),
};
