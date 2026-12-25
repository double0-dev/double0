import { ipcRenderer } from 'electron';
import type { D0ActivityEntry } from '../main/d0/d0-activity';
import type { D0ActivityItem } from '../main/d0/d0-ipc';

/** What main asks the window about a session it shows (pro/main/d0/d0-main.ts › D0Ask). */
export type D0AgentRequest = {
  reqId: string;
  op:
    | 'resolve'
    | 'run-command'
    | 'open-file'
    | 'open-tab'
    | 'confirm-tab-command'
    | 'notify'
    | 'confirm-session-new'
    | 'launch-session'
    | 'confirm-session-send'
    | 'send-to-session'
    | 'rule-notify'
    | 'send-ci-log'
    | 'cancel';
  ptyId?: string;
  sessionId?: string;
  /** The terminal that asked (open-file, open-tab, confirm-tab-command, notify). */
  callerPtyId?: string;
  /** A saved command (run-command), or command text (confirm-tab-command). */
  command?: { id: string; name: string; command: string; openPreview: boolean } | string;
  file?: { path: string; line?: number; column?: number };
  tab?: { ptyId: string; title: string; command: string };
  text?: string;
  hostLabel?: string;
  /** `cancel`: the request whose question main withdrew. */
  of?: string;
  /** `confirm-session-new`: the branch and the prompt asked for. */
  branch?: string;
  prompt?: string;
  /** `launch-session`: the caller's project and what the user allowed. */
  projectId?: string;
  launch?: {
    sessionId: string;
    branch: string;
    prompt: string;
    template: { command: string; agentLabel: string };
  };
  /** `confirm-session-send`: the session to prompt, and whether the caller started it. */
  targetId?: string;
  targetLabel?: string;
  child?: boolean;
  /** `send-ci-log`: a rule's failed CI run and its jobs' masked logs. */
  ci?: {
    pipeline: string;
    ref: string;
    sha: string;
    jobs: { job: string; log: string; truncated: boolean }[];
  };
};

/**
 * `d0`: main's asks about the sessions
 * this window shows, the activity feed, and the user's own side - the list,
 * Undo and Keep - behind the `agentTools` feature.
 */
export const d0Bridge = {
  onAgentRequest: (cb: (req: D0AgentRequest) => void): (() => void) => {
    const listener = (_e: unknown, req: D0AgentRequest): void => cb(req);
    ipcRenderer.on('d0:agentRequest', listener);
    return () => {
      ipcRenderer.removeListener('d0:agentRequest', listener);
    };
  },
  agentReply: (reqId: string, result: unknown): void =>
    ipcRenderer.send('d0:agentReply', { reqId, result }),
  /** An agent acted (`added`), or the user undid something (`changed`). */
  onActivity: (
    cb: (ev: { kind: 'added' | 'changed'; entry: D0ActivityEntry }) => void,
  ): (() => void) => {
    const listener = (
      _e: unknown,
      ev: { kind: 'added' | 'changed'; entry: D0ActivityEntry },
    ): void => cb(ev);
    ipcRenderer.on('d0:activity', listener);
    return () => {
      ipcRenderer.removeListener('d0:activity', listener);
    };
  },
  /** The newest entries first (one project's, when named), each saying whether its Undo still applies. */
  activityList: (projectId?: string): Promise<D0ActivityItem[]> =>
    ipcRenderer.invoke('d0:activityList', projectId ? { projectId } : {}),
  undo: (id: string): Promise<{ ok: true } | { error: string; code: string }> =>
    ipcRenderer.invoke('d0:undo', { id }),
  /** Keep an agent's saved command: the user's from now on. */
  keepCommand: (id: string): Promise<{ ok: true } | { error: string; code: string }> =>
    ipcRenderer.invoke('d0:keepCommand', { id }),
};
