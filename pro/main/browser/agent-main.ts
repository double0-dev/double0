/**
 * Electron side of `d0 browser`:
 * the request channel to the renderer that knows a session's tabs, and the
 * driving strip's Take over. The socket, the install secret and the `d0`
 * files every terminal gets are the dispatcher's (pro/main/d0/d0-main.ts), which hands
 * this namespace its requests.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { app, ipcMain, type IpcMainEvent, type WebContents } from 'electron';
import {
  AgentBrowserServer,
  CONFIRM_TIMEOUT_MS,
  type AgentAsk,
  type AgentResponse,
  type RelayContext,
} from './agent-server';
import type { AgentRequest } from './agent-request';
import { isTrustedSender } from '../../../src/main/ipc-util';
import { guestConsole, guestOfHost, guestZoom } from './browser';
import { takeOffscreenShot } from './offscreen-shot';

const ASK_TIMEOUT_MS = 15_000;

/** The running `d0 browser` namespace: its disposer, and its door for verified requests. */
export type AgentBrowser = {
  dispose: () => void;
  /**
   * A request whose terminal is known: the dispatcher's socket checked its
   * token, or a remote host verified and relayed it (`relay` -
   * the caller has checked that host routes the pty).
   */
  handle: (ptyId: string, req: AgentRequest, relay?: RelayContext) => Promise<AgentResponse>;
};

/** Start the browser namespace over the install secret; returns its disposer and door. */
export function startAgentBrowser(deps: {
  /** The install secret (d0-main.ts); `AgentBrowserServer` checks tokens with it in tests. */
  secret: Buffer;
  ownerOf: (ptyId: string) => WebContents | WebContents[] | null;
}): AgentBrowser {
  const pending = new Map<
    string,
    { win: number; resolve: (v: unknown) => void; timer: NodeJS.Timeout }
  >();
  const onReply = (event: IpcMainEvent, payload: { reqId?: unknown; result?: unknown }): void => {
    const p = typeof payload?.reqId === 'string' ? pending.get(payload.reqId) : undefined;
    // Only the window asked may answer.
    if (!p || p.win !== event.sender.id) return;
    pending.delete(payload.reqId as string);
    clearTimeout(p.timer);
    p.resolve(payload.result ?? null);
  };

  ipcMain.on('browser:agentReply', onReply);
  // Take over / hand back, from the tab's driving strip.
  const onTakeOver = (event: IpcMainEvent, p: { tabId?: unknown; taken?: unknown }): void => {
    if (!isTrustedSender(event) || typeof p?.tabId !== 'string') return;
    server.setTaken(p.tabId, p.taken === true);
  };

  ipcMain.on('browser:agentTakeOver', onTakeOver);

  const server = new AgentBrowserServer({
    secret: deps.secret,
    ownerOf: deps.ownerOf,
    ask: <T>(win: WebContents, op: AgentAsk, payload: Record<string, unknown>) =>
      new Promise<T>((resolve) => {
        const reqId = randomUUID();
        const timer = setTimeout(
          () => {
            pending.delete(reqId);
            resolve((op === 'open' ? { error: 'the window did not answer' } : null) as T);
          },
          // The user has two minutes to answer "open github.com?"; no answer is no.
          op === 'confirm' ? CONFIRM_TIMEOUT_MS : ASK_TIMEOUT_MS,
        );
        pending.set(reqId, { win: win.id, resolve: resolve as (v: unknown) => void, timer });
        win.send('browser:agentRequest', { reqId, op, ...payload });
      }),
    notify: (win, activity) => {
      if (!win.isDestroyed()) win.send('browser:agentActivity', activity);
    },
    guestOf: guestOfHost,
    consoleOf: guestConsole,
    zoomOf: guestZoom,
    offscreenShot: (req) => takeOffscreenShot(req),
    runsDir: join(app.getPath('userData'), 'browser-runs'),
  });
  return {
    dispose: () => {
      ipcMain.removeListener('browser:agentReply', onReply);
      ipcMain.removeListener('browser:agentTakeOver', onTakeOver);
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
    handle: (ptyId, req, relay) => server.handleVerified(ptyId, req, relay),
  };
}
