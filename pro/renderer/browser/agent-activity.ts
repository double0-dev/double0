// What agents do in browser tabs, per tab:
// the driving strip's last action, the click marker, Take over,
// and a pending "let the agent open github.com?" question. A tiny store the
// tab's BrowserPage reads.

import { useSyncExternalStore } from 'react';

export type AgentRect = { x: number; y: number; width: number; height: number };
export type OriginAnswer = 'deny' | 'once' | 'session';
export type ConfirmKind = 'origin' | 'host-port' | 'host-tab';

export type TabAgentState = {
  /** Who drives: `Claude Code`, or "An agent". */
  agent: string | null;
  /** `clicked “Go”`. */
  action: string | null;
  at: number;
  /** Where the last click / fill landed (page CSS px), for the marker. */
  marker: { rect: AgentRect; at: number } | null;
  taken: boolean;
  confirm: {
    url: string;
    host: string;
    agent: string;
    /** `origin` (default) - leaving localhost; `host-port` / `host-tab` - a remote host's agent. */
    kind?: ConfirmKind;
    /** The host whose agent asks (`build-box`), for the two host kinds. */
    hostLabel?: string;
    answer: (a: OriginAnswer) => void;
  } | null;
};

const EMPTY: TabAgentState = {
  agent: null,
  action: null,
  at: 0,
  marker: null,
  taken: false,
  confirm: null,
};

const states = new Map<string, TabAgentState>();
const listeners = new Set<() => void>();

function set(tabId: string, patch: Partial<TabAgentState>): void {
  states.set(tabId, { ...(states.get(tabId) ?? EMPTY), ...patch });
  for (const l of listeners) l();
}

export function noteAgentActivity(
  tabId: string,
  agent: string,
  action: string,
  rect?: AgentRect,
): void {
  const at = Date.now();
  set(tabId, { agent, action, at, ...(rect ? { marker: { rect, at } } : {}) });
}

/** Take the tab over (the agent's commands on it are refused) or hand it back. */
export function setAgentTakeOver(tabId: string, taken: boolean): void {
  window.api?.browser?.agentTakeOver?.(tabId, taken);
  set(tabId, { taken });
}

/** Ask in tab `tabId`; resolves with the user's answer (or 'deny' if replaced). */
export function askOriginInTab(
  tabId: string,
  q: { url: string; host: string; agent: string; kind?: ConfirmKind; hostLabel?: string },
): Promise<OriginAnswer> {
  states.get(tabId)?.confirm?.answer('deny');
  return new Promise((resolve) => {
    set(tabId, {
      confirm: {
        ...q,
        answer: (a) => {
          set(tabId, { confirm: null });
          resolve(a);
        },
      },
    });
  });
}

export function useTabAgent(tabId: string): TabAgentState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => states.get(tabId) ?? EMPTY,
  );
}

/** Tests only. */
export function resetAgentActivityForTests(): void {
  states.clear();
}
