import { shell } from 'electron';
import type { SignInAction } from '../../../src/main/remote-terminals';
import { parseSignIn, signInFlow } from '../../../src/main/remote-terminals';
import type { SignInAgentId } from '../../../src/main/agent-table';
import {
  hasTerminal,
  setSignInAgent,
  signInAgentOf,
  terminalDrivenBy,
  terminalHostOf,
  typeIntoTerminal,
} from '../../../src/main/terminal';
import { currentServerForwarder } from '../browser/servers';

/**
 * "Open sign-in page" in a host agent sign-in:
 * the page the asking window's sign-in terminal printed, vetted against the
 * agent's own origins (agent-sign-in.ts) - anything on the host can print a
 * URL there. A login whose browser comes back to `localhost:<port>` gets that
 * port forwarded first, on the same port here, held until the terminal goes.
 */
export async function openSignInPage(
  wcId: number,
  ptyId: string,
  url: string,
): Promise<{ ok: true; forwarded: number | null } | { error: string; code: string }> {
  const signIn = parseSignIn(ptyId);
  if (!signIn || !terminalDrivenBy(ptyId, wcId)) {
    return { error: 'no such sign-in', code: 'ENOENT' };
  }
  const hostId = terminalHostOf(ptyId);
  if (hostId !== signIn.hostId) return { error: 'not a host terminal', code: 'EINVAL' };
  const agent = signInAgentOf(ptyId);
  const vetted = agent ? (signInFlow()?.vetUrl(agent, url) ?? null) : null;
  if (!vetted) return { error: 'not a sign-in page of this CLI', code: 'EINVAL' };
  let forwarded: number | null = null;
  if (vetted.callbackPort !== null) {
    const forwarder = currentServerForwarder();
    if (!forwarder?.holdFixed) return { error: 'forwarding is off', code: 'EHOSTDOWN' };
    forwarded = await forwarder.holdFixed(ptyId, hostId, vetted.callbackPort);
    if (forwarded === null || !hasTerminal(ptyId)) {
      if (forwarded !== null) forwarder.release(ptyId);
      return {
        error: `Port ${vetted.callbackPort} is in use on this computer - close what uses it (another sign-in?) and try again.`,
        code: 'EADDRINUSE',
      };
    }
  }
  await shell.openExternal(vetted.url);
  return { ok: true, forwarded };
}

/**
 * A button of the host agent dialog: type `agent`'s install or
 * login into the window's host agent terminal. The line is the table's
 * (agent-sign-in.ts) - the renderer names an agent and an action, never a
 * command. A login makes that agent's pages the ones the terminal may open.
 */
export function runSignInAction(
  wcId: number,
  ptyId: string,
  agent: SignInAgentId,
  action: SignInAction,
): { ok: true } | { error: string; code: string } {
  const signIn = parseSignIn(ptyId);
  if (!signIn || !terminalDrivenBy(ptyId, wcId)) {
    return { error: 'no such sign-in', code: 'ENOENT' };
  }
  if (terminalHostOf(ptyId) !== signIn.hostId) {
    return { error: 'not a host terminal', code: 'EINVAL' };
  }
  const line = signInFlow()?.agentCommand(agent, action) ?? null;
  if (!line) return { error: 'unknown agent', code: 'EINVAL' };
  if (action === 'login') setSignInAgent(ptyId, agent);
  typeIntoTerminal(ptyId, `${line}\r`);
  return { ok: true };
}
