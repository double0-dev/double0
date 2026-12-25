import { describe, expect, it, vi } from 'vitest';
import { answerRelayed, badRelayedRequestReply, type RelayDeps } from './agent-relay';
import {
  MAX_BROWSER_TEXT,
  type BrowserReplyArgs,
  type BrowserRequestEvent,
} from '../../daemon/pro-protocol';
import type { AgentResponse, RelayContext } from './agent-server';

/**
 * A `d0 browser` request relayed by a remote host, answered on the laptop.
 * Load-bearing: the host check - a host may only speak
 * for the terminals it runs.
 */

const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const ev = (ptyId: string, cmd = 'snapshot'): BrowserRequestEvent => ({
  type: 'browser-request',
  reqId: 'a1b2c3d4-0000-4000-8000-000000000000',
  ptyId,
  request: { v: 1, cmd, args: [], flags: {} },
});

function deps(over: Partial<RelayDeps> = {}) {
  const replies: BrowserReplyArgs[] = [];
  const handled: Array<{ ptyId: string; relay: RelayContext }> = [];
  const d: RelayDeps = {
    hostId: 'h1',
    hostLabel: 'build-box',
    runsOn: (ptyId) =>
      ptyId === 'conversation:a' ? 'h1' : ptyId === 'conversation:b' ? 'h2' : null,
    handle: vi.fn(async (ptyId: string, _req, relay: RelayContext): Promise<AgentResponse> => {
      handled.push({ ptyId, relay });
      return { code: 0, out: 'ok' };
    }),
    hold: vi.fn(async () => 52144),
    announced: () => false,
    isForward: () => false,
    previewOnHost: () => false,
    putTransfer: vi.fn(async () => 't9'),
    reply: async (args) => {
      replies.push(args);
    },
    ...over,
  };
  return { d, replies, handled };
}

describe('answering a relayed d0 browser request', () => {
  it('passes a newer host’s namespace and rest on, and an older host’s request as the browser’s', async () => {
    const { d } = deps();
    await answerRelayed(
      {
        ...ev('conversation:a', 'add'),
        request: { v: 1, ns: 'commands', cmd: 'add', args: ['Dev'], flags: {}, rest: ['pnpm dev'] },
      },
      d,
    );
    expect(d.handle).toHaveBeenLastCalledWith(
      'conversation:a',
      { ns: 'commands', cmd: 'add', args: ['Dev'], flags: {}, rest: ['pnpm dev'] },
      expect.objectContaining({ hostId: 'h1', hostLabel: 'build-box' }),
    );
    await answerRelayed(ev('conversation:a'), d);
    expect(d.handle).toHaveBeenLastCalledWith(
      'conversation:a',
      { cmd: 'snapshot', args: [], flags: {} },
      expect.anything(),
    );
  });

  it("refuses a pty the relaying host does not run - another host's, or nobody's", async () => {
    for (const ptyId of ['conversation:b', 'conversation:local', `chat:${SID}`]) {
      const { d, replies } = deps();
      await answerRelayed(ev(ptyId), d);
      expect(d.handle).not.toHaveBeenCalled();
      expect(replies).toEqual([
        { reqId: ev(ptyId).reqId, response: { code: 2, err: 'not allowed' } },
      ]);
    }
  });

  it("answers for the host's own pty, its forward held for that agent", async () => {
    const { d, replies, handled } = deps();
    await answerRelayed(ev('conversation:a'), d);
    expect(replies).toEqual([{ reqId: ev('').reqId, response: { code: 0, out: 'ok' } }]);
    expect(handled[0].ptyId).toBe('conversation:a');
    expect(handled[0].relay.hostLabel).toBe('build-box');
    // The permission checks are this host's: its id, its announced ports, its forwards.
    expect(handled[0].relay.hostId).toBe('h1');
    expect(handled[0].relay.announced).toBe(d.announced);
    expect(handled[0].relay.isForward).toBe(d.isForward);
    expect(await handled[0].relay.forward(5173)).toBe(52144);
    expect(d.hold).toHaveBeenCalledWith('conversation:a', 5173);
  });

  it("accepts a chat agent's id only when its session lives on that host", async () => {
    const { d, replies } = deps({ runsOn: async (id) => (id === `chat:${SID}` ? 'h1' : null) });
    await answerRelayed(ev(`chat:${SID}`, 'tabs'), d);
    expect(replies[0].response.code).toBe(0);
  });

  it('sends the screenshot to the host ahead of the reply, or says it could not', async () => {
    const png = Buffer.from([1, 2, 3]);
    const shoot = async (_p: string, _r: unknown, relay: RelayContext): Promise<AgentResponse> => {
      relay.saveShot(SID, 'screenshot-1-1.png', png);
      return { code: 0, out: '1280×800 of localhost:5173/' };
    };
    const ok = deps({ handle: shoot });
    await answerRelayed(ev('conversation:a', 'screenshot'), ok.d);
    expect(ok.d.putTransfer).toHaveBeenCalledWith(png);
    expect(ok.replies[0]).toEqual({
      reqId: ev('').reqId,
      response: { code: 0, out: '1280×800 of localhost:5173/' },
      file: { transferId: 't9', name: 'screenshot-1-1.png', sessionId: SID },
    });
    const failing = deps({
      handle: shoot,
      putTransfer: async () => {
        throw new Error('Host is unreachable');
      },
    });
    await answerRelayed(ev('conversation:a', 'screenshot'), failing.d);
    expect(failing.replies[0]).toEqual({
      reqId: ev('').reqId,
      response: { code: 1, err: 'the screenshot could not be sent to build-box' },
    });
  });

  it('cuts an answer past the frame guard instead of losing it', async () => {
    const { d, replies } = deps({
      handle: async () => ({ code: 0, out: 'x'.repeat(MAX_BROWSER_TEXT + 10) }),
    });
    await answerRelayed(ev('conversation:a'), d);
    expect(replies[0].response.out).toHaveLength(MAX_BROWSER_TEXT);
  });
});

describe('a relayed request that fails its guard', () => {
  it('is answered "bad request" by its id, never left to time out', async () => {
    const { browserRequestEventOf } = await import('../../daemon/pro-protocol');
    const raw = {
      ...ev('conversation:a', 'add'),
      request: { v: 1, ns: 'commands', cmd: 'add', args: [], flags: {}, rest: Array(65).fill('a') },
    };
    expect(browserRequestEventOf(raw)).toBeNull();
    expect(badRelayedRequestReply(raw)).toEqual({
      reqId: raw.reqId,
      response: { code: 1, err: 'bad request (too many arguments?)' },
    });
    expect(badRelayedRequestReply({ type: 'browser-request', reqId: '../x' })).toBeNull();
    expect(badRelayedRequestReply(null)).toBeNull();
  });

  it('agrees with the CLI side on the bounds: what one takes, the other takes', async () => {
    const { parseRequest, MAX_REQUEST_LIST } = await import('./agent-request');
    const { browserRequestOf } = await import('../../daemon/pro-protocol');
    for (const n of [MAX_REQUEST_LIST, MAX_REQUEST_LIST + 1]) {
      const req = {
        v: 1,
        ns: 'commands',
        cmd: 'add',
        args: [],
        flags: {},
        rest: Array(n).fill('a'),
      };
      const local = parseRequest(JSON.stringify({ ...req, token: 't' }));
      expect(local !== null, `local ${n}`).toBe(browserRequestOf(req) !== null);
    }
  });
});
