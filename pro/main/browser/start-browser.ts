import type { BrowserContext } from '../../../src/main/extension';
import { browserRequestEventOf } from '../../daemon/pro-protocol';
import { previewHostOf } from '../../../src/main/browser/webview-host';
import { setTerminalAgentTools, terminalOwner } from '../../../src/main/terminal';
import { registerServers, sessionAnnouncesPort } from './servers';
import { AGENT_INSTRUCTIONS, D0_AGENT_ALLOW } from '../d0/d0-cli';
import { d0InstructionsPath, d0Secret, d0TerminalEnv, startD0 } from '../d0/d0-main';
import { startAgentBrowser } from './agent-main';
import { answerRelayed, badRelayedRequestReply } from './agent-relay';
import { registerBrowserIpc } from './browser';

/**
 * Browser tabs and `d0 browser` in main
 * - `MainExtension.browser`.
 * Moved here from `main/index.ts` as it was: the tab IPC, the agent
 * socket that answers `d0 browser`, every terminal's `d0` (setTerminalAgentTools),
 * and the requests a host relays. The webview guards, the `d0-preview`
 * protocol and `browser:previewUrl` stay core (webview-host.ts).
 */
export function startBrowser(ctx: BrowserContext): { dispose(): void } {
  const { hosts, runtimeSessions: chats } = ctx;
  const ipc = ctx.ipcFor('browser');
  // Browser tabs: DevTools, device emulation, screenshots, the element picker.
  const disposeTabIpc = registerBrowserIpc(ipc);
  // The dev servers each terminal announces (the chips, the new-tab page).
  const disposeServers = registerServers(ipc);
  // Every terminal of this machine gets `d0`: its launcher, token and the
  // instructions its agent's settings name.
  setTerminalAgentTools({
    instructionsPath: d0InstructionsPath,
    terminalEnv: d0TerminalEnv,
    instructions: AGENT_INSTRUCTIONS,
    allow: D0_AGENT_ALLOW,
  });
  const ownerOf = (id: string) =>
    id.startsWith('chat:') ? ctx.sessionWindows(id.slice('chat:'.length)) : terminalOwner(id);
  // Agents drive the session's browser tab with `d0 browser …` (phase 3).
  const secret = d0Secret();
  const agentBrowser = secret ? startAgentBrowser({ secret, ownerOf }) : null;
  // `d0` itself: the socket every
  // terminal's token speaks to, its namespaces - the browser's above - and
  // the user's activity list, Undo and Keep.
  const d0 = startD0({
    ipc: ctx.ipcFor('agentTools'),
    ownerOf,
    sessionWindows: ctx.sessionWindows,
    browser: agentBrowser,
    hostOnline: (hostId) => hosts.status(hostId)?.state === 'connected',
  });
  // `d0 browser` from a host's terminal or chat agent:
  // the host verified the token with its own key; this side accepts the pty
  // only from the host that runs it, then answers as for a local one - its
  // `localhost` through a forward, its screenshot sent back to the host.
  const answerHostBrowser = async (hostId: string, raw: unknown): Promise<void> => {
    const ev = browserRequestEventOf(raw);
    const label = hosts.label(hostId) ?? hostId;
    if (!ev) {
      const bad = badRelayedRequestReply(raw);
      if (bad)
        await hosts
          .call(hostId, 'browserReply', bad)
          .catch((err: unknown) => console.warn(`[browser-agent] reply to ${label} failed:`, err));
      return;
    }
    await answerRelayed(ev, {
      hostId,
      hostLabel: label,
      runsOn: (ptyId) =>
        ptyId.startsWith('chat:')
          ? chats.sessionHost(ptyId.slice('chat:'.length))
          : hosts.hostOfTerminal(ptyId),
      handle: (ptyId, req, relay) => d0.handleRelayed(ptyId, req, relay),
      hold: (ptyId, port) => hosts.forwards.hold(`agent:${ptyId}`, hostId, port),
      // Announced ports open freely, others ask; a tab whose page is not one
      // of this host's forwards asks.
      announced: (sessionId, ptyIds, port) => sessionAnnouncesPort(hostId, sessionId, ptyIds, port),
      isForward: (localPort) =>
        hosts.forwards.list().some((f) => f.hostId === hostId && f.localPort === localPort),
      previewOnHost: (url) => previewHostOf(url) === hostId,
      putTransfer: (body) => hosts.putTransfer(hostId, body),
      reply: (args) => hosts.call(hostId, 'browserReply', args),
    }).catch((err: unknown) => console.warn(`[browser-agent] reply to ${label} failed:`, err));
  };
  const offHostBrowser = hosts.onOpEvent((hostId, ev) => {
    // Routed with the host ops' events (PRO_PROTOCOL.hostOpEvents).
    if ((ev as { type: string }).type === 'browser-request') void answerHostBrowser(hostId, ev);
  });
  return {
    dispose: () => {
      offHostBrowser();
      d0.dispose();
      agentBrowser?.dispose();
      setTerminalAgentTools(null);
      disposeTabIpc();
      disposeServers();
    },
  };
}
