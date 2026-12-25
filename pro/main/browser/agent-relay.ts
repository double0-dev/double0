import type { AgentRequest } from './agent-request';
import type { AgentResponse, RelayContext } from './agent-server';
import {
  MAX_BROWSER_TEXT,
  type BrowserReplyArgs,
  type BrowserRequestEvent,
} from '../../daemon/pro-protocol';

/**
 * A `d0` request a remote host relayed, answered.
 * The host verified the CLI's token with its OWN key; this side
 * accepts the pty only from the host that runs it - a compromised host can
 * claim no other machine's terminal - then answers as for a
 * local one: its `localhost` opens through a forward held by the agent (a
 * port the session's terminals there did not announce only after the user's
 * yes), a tab whose page is not the host's only after the user's yes, and a
 * screenshot goes back to the host, which saves it and names the path.
 * Pure over its deps; index.ts wires the host manager and the browser.
 */
export type RelayDeps = {
  hostId: string;
  hostLabel: string;
  /** The host that runs `ptyId` now (the router; a chat's row), null when none. */
  runsOn: (ptyId: string) => Promise<string | null> | string | null;
  handle: (ptyId: string, req: AgentRequest, relay: RelayContext) => Promise<AgentResponse>;
  /** Forward a host port for this agent (`agent:<ptyId>` holder); the local port. */
  hold: (ptyId: string, port: number) => Promise<number | null>;
  /** Whether a terminal of the session on this host announces `port` (RelayContext). */
  announced: (sessionId: string, ptyIds: string[], port: number) => boolean;
  /** Whether a local loopback port is one of this host's forwards. */
  isForward: (localPort: number) => boolean;
  /** Whether a `d0-preview:` URL serves this host's files. */
  previewOnHost: (url: string) => boolean;
  /** Send bytes to the host ahead of the reply (`transferPut`); the transfer id. */
  putTransfer: (body: Buffer) => Promise<string>;
  /** `browserReply` to the host. */
  reply: (args: BrowserReplyArgs) => Promise<unknown>;
};

const cut = (text: string | undefined): string | undefined =>
  text === undefined || text.length <= MAX_BROWSER_TEXT ? text : text.slice(0, MAX_BROWSER_TEXT);

export async function answerRelayed(ev: BrowserRequestEvent, deps: RelayDeps): Promise<void> {
  let shot: { sessionId: string; name: string; png: Buffer } | null = null;
  let response: AgentResponse;
  if ((await deps.runsOn(ev.ptyId)) !== deps.hostId) {
    response = { code: 2, err: 'not allowed' };
  } else {
    response = await deps.handle(
      ev.ptyId,
      {
        cmd: ev.request.cmd,
        args: ev.request.args,
        flags: ev.request.flags,
        // A newer host's `d0` namespaces;
        // no `ns` = the browser, as every older host sends it.
        ...(ev.request.ns ? { ns: ev.request.ns } : {}),
        ...(ev.request.rest ? { rest: ev.request.rest } : {}),
      },
      {
        hostId: deps.hostId,
        hostLabel: deps.hostLabel,
        forward: (port) => deps.hold(ev.ptyId, port),
        announced: deps.announced,
        isForward: deps.isForward,
        saveShot: (sessionId, name, png) => {
          shot = { sessionId, name, png };
        },
        previewOnHost: deps.previewOnHost,
      },
    );
  }
  let file: BrowserReplyArgs['file'];
  const taken = shot as { sessionId: string; name: string; png: Buffer } | null;
  if (taken && response.code === 0) {
    try {
      file = {
        transferId: await deps.putTransfer(taken.png),
        name: taken.name,
        sessionId: taken.sessionId,
      };
    } catch {
      response = { code: 1, err: `the screenshot could not be sent to ${deps.hostLabel}` };
    }
  }
  const out = cut(response.out);
  const err = cut(response.err);
  await deps.reply({
    reqId: ev.reqId,
    response: {
      code: response.code,
      ...(out !== undefined ? { out } : {}),
      ...(err !== undefined ? { err } : {}),
    },
    ...(file ? { file } : {}),
  });
}

const REQ_ID = /^[0-9a-f-]{8,64}$/i;

/**
 * The answer to a `browser-request` event that failed its guard
 * (`browserRequestEventOf`) but names a request id: "bad request" now, never
 * silence - the host's CLI otherwise waited out its 50 s deadline for a
 * "timed out" that said nothing. Null when there
 * is no id to answer.
 */
export function badRelayedRequestReply(raw: unknown): BrowserReplyArgs | null {
  const reqId = (raw as { reqId?: unknown } | null)?.reqId;
  if (typeof reqId !== 'string' || !REQ_ID.test(reqId)) return null;
  return { reqId, response: { code: 1, err: 'bad request (too many arguments?)' } };
}
