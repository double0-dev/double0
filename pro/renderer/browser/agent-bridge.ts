// `d0 browser` from a terminal:
// main asks the window showing the terminal for its session's browser tabs,
// or to open one beside it. Each mounted session's browser layer registers
// what it knows here; the window answers for the session that owns the pty.

import { askOriginInTab, noteAgentActivity } from './agent-activity';
import { CONVERSATION_TAB_ID } from '@renderer/lib/workspace/layout';
import { DEVICE_PRESETS } from './devices';
import { browserTab } from './tabs';
import type { BrowserPolicy } from './project-browser';

export type AgentTab = {
  tabId: string;
  guestId: number | null;
  url: string;
  title: string;
  shown: boolean;
};

export type SessionBrowsers = {
  sessionId: string;
  ownsPty: (ptyId: string) => boolean;
  tabs: () => AgentTab[];
  open: (
    ptyId: string,
    url: string,
    newTab: boolean,
  ) => Promise<{ tabId: string; guestId: number } | { error: string }>;
  /** The project's Settings › Browser switches. */
  /** Read once the project's settings are loaded (project-browser.ts). */
  policy: () => BrowserPolicy | Promise<BrowserPolicy>;
  /** Bring a tab to the front of its pane (a hidden page takes no input). */
  show: (tabId: string) => void;
  /** Close a tab the agent opened and the user refused. */
  close: (tabId: string) => void;
  /** Emulate a device in a tab (`iPhone 15`, `off`). */
  device: (tabId: string, name: string) => { label: string } | { error: string };
  /** Who runs in that terminal: its tab's name (`Claude Code`), or "An agent". */
  agentName: (ptyId: string) => string;
  /** The terminals of the session's tabs (main checks which announced a host port). */
  ptyIds?: () => string[];
};

/**
 * Who runs in terminal `ptyId`: the title of its tab (or of the session's
 * conversation tab for its eager and dock shells) - `Claude Code`, `Codex` -
 * or "An agent" when the title is just a shell's.
 */
export function agentNameFor(
  tabs: Record<string, { title: string; ptyId?: string }>,
  ptyId: string,
): string {
  const own = Object.values(tabs).find((t) => t.ptyId === ptyId);
  const title = (own ?? (sessionOfPty(ptyId) ? tabs[CONVERSATION_TAB_ID] : undefined))?.title ?? '';
  return !title || /^(terminal|shell|zsh|bash|fish|sh|pwsh|powershell|cmd)( \d+)?$/i.test(title)
    ? 'An agent'
    : title;
}

/** A device preset by id or name (`iphone-15`, `iPhone 15`); null for off. */
export function devicePresetFor(name: string): { id: string | null; label: string } | null {
  const n = name.trim().toLowerCase();
  if (['off', 'none', 'responsive', 'fill'].includes(n)) return { id: null, label: 'Responsive' };
  const p = DEVICE_PRESETS.find(
    (d) =>
      d.id === n ||
      d.label.toLowerCase() === n ||
      d.label.toLowerCase().replace(/\s+/g, '') === n.replace(/\s+/g, ''),
  );
  return p ? { id: p.id, label: p.label } : null;
}

const sessions = new Set<SessionBrowsers>();
let unsubscribe: (() => void) | null = null;
let savedFocus: HTMLElement | null = null;
/** The late hand-back checks of the last restore - cancelled by the next borrow. */
let giveTimers: ReturnType<typeof setTimeout>[] = [];

/** The pty ids a session owns besides its layout's tabs (eager and dock shells). */
export function sessionOfPty(ptyId: string): string | null {
  const m = /^(?:conversation|setup|chat):(.+)$/.exec(ptyId) ?? /^commands:([^:]+):/.exec(ptyId);
  return m ? m[1] : null;
}

function install(): void {
  if (unsubscribe) return;
  const api = window.api?.browser;
  if (!api?.onAgentRequest) return;
  const offActivity = api.onAgentActivity?.((a) => {
    const s = [...sessions].find((x) => x.ownsPty(a.ptyId));
    if (s) noteAgentActivity(a.tabId, s.agentName(a.ptyId), a.action, a.rect);
  });
  const offRequests = api.onAgentRequest((req) => {
    // An agent's click or key press focuses the page like a user's would:
    // main asks for the keyboard back right after the input events (the page
    // keeps acting focused - focus emulation), and the window puts it back
    // where the user had it (the terminal).
    if (req.op === 'focus') {
      if (req.mode === 'save') {
        // A check left over from the previous command would take the
        // keyboard from this one's key press: its keys would go to the
        // terminal.
        giveTimers.forEach(clearTimeout);
        giveTimers = [];
        // A page already holding focus (an earlier command's) keeps the
        // element remembered from before it.
        const el = document.activeElement;
        if (el instanceof HTMLElement && el.tagName !== 'WEBVIEW') savedFocus = el;
        // A key press: nothing else moves the keyboard into the page. The
        // element's focus stays inside this window - main's own
        // `webContents.focus()` of the guest brought the whole window (and
        // the app) in front of what the user was working in.
        if (req.tabId) browserTab(req.tabId)?.focusPage();
      } else {
        // The page takes focus a moment after the input that caused it:
        // look again shortly after.
        const give = (): void => {
          if (savedFocus?.isConnected && document.activeElement?.tagName === 'WEBVIEW')
            savedFocus.focus({ preventScroll: true });
        };
        give();
        giveTimers = [setTimeout(give, 150), setTimeout(give, 500)];
      }
      api.agentReply(req.reqId, true);
      return;
    }
    const s = [...sessions].find((x) => x.ownsPty(req.ptyId));
    if (req.op === 'tabs') {
      if (!s) {
        api.agentReply(req.reqId, null);
        return;
      }
      // A settings read that fails allows nothing: fail closed.
      void Promise.resolve(s.policy())
        .catch((): BrowserPolicy => ({ agents: false, eval: false }))
        .then((policy) =>
          api.agentReply(req.reqId, {
            sessionId: s.sessionId,
            tabs: s.tabs(),
            policy,
            ptyIds: s.ptyIds?.() ?? [],
          }),
        );
      return;
    }
    if (!s) {
      api.agentReply(req.reqId, { error: "this terminal's session is not open in this window" });
      return;
    }
    if (req.op === 'show' || req.op === 'close') {
      if (req.tabId) (req.op === 'show' ? s.show : s.close)(req.tabId);
      api.agentReply(req.reqId, true);
      return;
    }
    if (req.op === 'device') {
      api.agentReply(
        req.reqId,
        req.tabId ? s.device(req.tabId, req.name ?? '') : { error: 'no tab' },
      );
      return;
    }
    if (req.op === 'confirm') {
      if (!req.tabId) {
        api.agentReply(req.reqId, 'deny');
        return;
      }
      void askOriginInTab(req.tabId, {
        url: req.url ?? '',
        host: req.host ?? '',
        agent: s.agentName(req.ptyId),
        ...(req.kind ? { kind: req.kind } : {}),
        ...(req.hostLabel ? { hostLabel: req.hostLabel } : {}),
      }).then((a) => api.agentReply(req.reqId, a));
      return;
    }
    void s
      .open(req.ptyId, req.url ?? '', req.newTab === true)
      .catch((err: unknown) => ({ error: String(err) }))
      .then((r) => api.agentReply(req.reqId, r));
  });
  unsubscribe = () => {
    offActivity?.();
    offRequests();
  };
}

export function registerSessionBrowsers(s: SessionBrowsers): () => void {
  sessions.add(s);
  install();
  return () => {
    sessions.delete(s);
  };
}
