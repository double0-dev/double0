import { afterEach, describe, expect, it } from 'vitest';
import {
  capOfOp,
  isExtensionEvent,
  isHostOpEvent,
  parseClientFrame,
  registerProtocolExtension,
  REMOTE_CAPS,
  resetProtocolExtensionForTest,
  runsBesideChain,
} from '../../src/main/daemon/protocol';
import { fitChatEvent, PRO_PROTOCOL, PRO_REMOTE_CAPS } from './pro-protocol';
import { usageAskArgs, usageEventOf, usageListOf } from './usage-protocol';

/**
 * Pro's part of the daemon's wire: the ops core's protocol test
 * covered while they were core's, unchanged, plus their registration.
 */
afterEach(() => resetProtocolExtensionForTest());

describe("Pro's grammar, registered", () => {
  it('runs the chat and CLI chat ops beside the chain and routes their events', () => {
    // Unknown to a daemon until registered: it would drop the frame unanswered.
    expect(parseClientFrame({ t: 'call', req: 1, op: 'chatOpen', args: {} })).toBeNull();
    registerProtocolExtension(PRO_PROTOCOL);
    for (const op of ['chatOpen', 'cliPrompt', 'chatStopAll']) {
      expect(parseClientFrame({ t: 'call', req: 1, op, args: {} })).toMatchObject({ op });
      expect(runsBesideChain(op)).toBe(true);
    }
    expect(parseClientFrame({ t: 'cast', op: 'chatStopAll', args: {} })).toMatchObject({
      op: 'chatStopAll',
    });
    for (const type of ['chat-chunks', 'chat-status', 'chat-reset']) {
      expect(isExtensionEvent({ type })).toBe(true);
    }
    // A terminal op stays on the chain.
    expect(runsBesideChain('spawn')).toBe(false);
  });
});

describe('fitChatEvent', () => {
  const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
  const text = (n: number) =>
    ({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'x'.repeat(n), timestamp: 1 }) as never;

  it('passes small events and statuses through untouched', () => {
    const ev = { type: 'chat-chunks' as const, sessionId: SID, chunks: [text(10)] };
    expect(fitChatEvent(ev, 1000)).toEqual([ev]);
    const status = { type: 'chat-status' as const, sessionId: SID, status: 'idle' as const };
    expect(fitChatEvent(status, 10)).toEqual([status]);
  });

  it('splits a batch past the cap into frames that fit, in order', () => {
    const chunks = [text(400), text(400), text(400)];
    const out = fitChatEvent({ type: 'chat-chunks', sessionId: SID, chunks }, 1000);
    expect(out.length).toBeGreaterThan(1);
    expect(out.flatMap((e) => (e.type === 'chat-chunks' ? e.chunks : []))).toEqual(chunks);
    for (const e of out) expect(Buffer.byteLength(JSON.stringify(e))).toBeLessThanOrEqual(1000);
  });

  it("keeps a terminal chat's offsets on every piece of a split batch", () => {
    // A view applies those chunks by position: a piece that kept the batch's
    // first offset would be read as chunks it already has (and dropped).
    const chunks = [text(400), text(400), text(400)];
    const out = fitChatEvent(
      { type: 'chat-chunks', sessionId: SID, chunks, at: { epoch: 'e1', from: 7 } },
      1000,
    );
    let from = 7;
    for (const e of out) {
      if (e.type !== 'chat-chunks') throw new Error('not chunks');
      expect(e.at).toEqual({ epoch: 'e1', from });
      from += e.chunks.length;
    }
    expect(from).toBe(10);
  });

  it('replaces a single chunk too big to send with a notice - never an oversized frame', () => {
    const out = fitChatEvent({ type: 'chat-chunks', sessionId: SID, chunks: [text(5000)] }, 1000);
    expect(out).toHaveLength(1);
    expect((out[0] as { chunks: Array<{ name?: string }> }).chunks[0].name).toBe('double0.notice');
  });
});

describe('the ops for chats and d0 browser on a host', () => {
  const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';

  it('gates the new ops by `chats` / `browser`, beside the chain, the request a host-op event', () => {
    registerProtocolExtension(PRO_PROTOCOL);
    expect(capOfOp('chatReadLog')).toBe('chats');
    expect(capOfOp('chatInstall')).toBe('chats');
    expect(capOfOp('browserReply')).toBe('browser');
    for (const op of ['chatReadLog', 'chatInstall', 'browserReply'] as const) {
      expect(parseClientFrame({ t: 'call', req: 1, op, args: {} })).toMatchObject({ op });
      expect(runsBesideChain(op)).toBe(true);
      expect([...REMOTE_CAPS, ...PRO_REMOTE_CAPS] as readonly string[]).toContain(capOfOp(op));
    }
    expect(isHostOpEvent({ type: 'browser-request' })).toBe(true);
    // The existing chat ops stay ungated: the laptop's own daemon announces no
    // remote caps and must keep answering them.
    expect(capOfOp('chatOpen')).toBeUndefined();
  });

  it('carries a d0 namespace and the rest of a relayed request, bounded', async () => {
    const { browserRequestOf, browserRequestEventOf } = await import('./pro-protocol');
    const base = { v: 1, cmd: 'add', args: ['Dev'], flags: {} };
    expect(browserRequestOf({ ...base, ns: 'commands', rest: ['pnpm dev'] })).toEqual({
      ...base,
      ns: 'commands',
      rest: ['pnpm dev'],
    });
    // No `ns` (an older host) and an explicit browser read the same.
    expect(browserRequestOf(base)).not.toHaveProperty('ns');
    expect(browserRequestOf({ ...base, ns: 'browser' })).not.toHaveProperty('ns');
    for (const bad of [
      { ...base, ns: 'Commands' },
      { ...base, ns: 7 },
      { ...base, ns: 'x'.repeat(40) },
      { ...base, rest: 'pnpm dev' },
      { ...base, rest: [1] },
      { ...base, rest: Array.from({ length: 65 }, () => 'a') },
      { ...base, rest: ['x'.repeat(256 * 1024 + 1)] },
    ])
      expect(browserRequestOf(bad), JSON.stringify(bad).slice(0, 60)).toBeNull();
    expect(
      browserRequestEventOf({
        type: 'browser-request',
        reqId: 'a1b2c3d4-0000-4000-8000-000000000000',
        ptyId: 'conversation:a',
        request: { ...base, ns: 'commands', rest: ['make'] },
      })?.request,
    ).toMatchObject({ ns: 'commands', rest: ['make'] });
  });

  it('announces the d0 cap: the host relays every namespace', () => {
    expect(PRO_REMOTE_CAPS as readonly string[]).toContain('d0');
  });

  it("takes a host launch's `envFrom` and refuses anything else there", async () => {
    const { chatOpenArgs } = await import('./pro-protocol');
    const launch = { command: 'agent --acp', cwd: '/home/emmaw/acme', env: {} };
    expect(chatOpenArgs({ sessionId: SID, launch: { ...launch, envFrom: 'host' } })).toEqual({
      sessionId: SID,
      launch: { ...launch, envFrom: 'host' },
    });
    expect(chatOpenArgs({ sessionId: SID, launch })?.launch).not.toHaveProperty('envFrom');
    expect(chatOpenArgs({ sessionId: SID, launch: { ...launch, envFrom: 'main' } })).toBeNull();
  });

  it('checks chatReadLog: a session id, a whole offset, a clamped page', async () => {
    const { chatReadLogArgs, CHAT_LOG_PAGE_DEFAULT, CHAT_LOG_PAGE_MAX, CHAT_LOG_PAGE_MIN } =
      await import('./pro-protocol');
    expect(chatReadLogArgs({ sessionId: SID, offset: 0 })).toEqual({
      sessionId: SID,
      offset: 0,
      maxBytes: CHAT_LOG_PAGE_DEFAULT,
    });
    expect(chatReadLogArgs({ sessionId: SID, offset: 5, maxBytes: 1 })?.maxBytes).toBe(
      CHAT_LOG_PAGE_MIN,
    );
    expect(chatReadLogArgs({ sessionId: SID, offset: 5, maxBytes: 1e9 })?.maxBytes).toBe(
      CHAT_LOG_PAGE_MAX,
    );
    for (const bad of [
      { sessionId: '../x', offset: 0 },
      { sessionId: SID, offset: -1 },
      { sessionId: SID, offset: 1.5 },
      { sessionId: SID, offset: '0' },
      { sessionId: SID, offset: 0, maxBytes: 'big' },
      null,
    ]) {
      expect(chatReadLogArgs(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('checks chatInstall: registry grammar, a relative command inside the folder', async () => {
    const { chatInstallArgs } = await import('./pro-protocol');
    const good = {
      agentId: 'kimi',
      version: '1.2.0',
      transferId: 't1',
      archive: 'tar',
      sha256: 'a'.repeat(64),
      cmd: './bin/kimi',
      args: ['acp'],
      env: { KIMI_MODE: 'acp' },
    };
    expect(chatInstallArgs(good)).toEqual(good);
    expect(chatInstallArgs({ ...good, env: undefined })).toEqual({ ...good, env: {} });
    for (const bad of [
      { ...good, agentId: '../x' },
      { ...good, agentId: '-x' },
      { ...good, version: '../1' },
      { ...good, transferId: '-t' },
      { ...good, archive: 'rar' },
      { ...good, sha256: 'xyz' },
      { ...good, cmd: '/usr/bin/kimi' },
      { ...good, cmd: '../../.bashrc' },
      { ...good, cmd: 'bin/../../x' },
      { ...good, args: [1] },
      { ...good, env: { 'BAD NAME': 'x' } },
      { ...good, env: { API_KEY: 'x' } },
    ]) {
      expect(chatInstallArgs(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('checks a browser request event and a reply: bounded texts, a plain file name', async () => {
    const { browserRequestEventOf, browserReplyArgs, MAX_BROWSER_TEXT } =
      await import('./pro-protocol');
    const req = { v: 1, cmd: 'snapshot', args: [], flags: { root: 'e3', new: true } };
    const ev = {
      type: 'browser-request',
      reqId: 'a1b2c3d4-0000-4000-8000-000000000000',
      ptyId: 't1',
      request: req,
    };
    expect(browserRequestEventOf(ev)).toEqual(ev);
    for (const bad of [
      { ...ev, reqId: '-x' },
      { ...ev, ptyId: '' },
      { ...ev, request: { ...req, v: 2 } },
      { ...ev, request: { ...req, args: [5] } },
      { ...ev, request: { ...req, flags: { x: 5 } } },
      { ...ev, type: 'other' },
    ]) {
      expect(browserRequestEventOf(bad), JSON.stringify(bad)).toBeNull();
    }
    const reply = {
      reqId: ev.reqId,
      response: { code: 0, out: 'ok' },
      file: { transferId: 't9', name: 'screenshot-1-1.png', sessionId: SID },
    };
    expect(browserReplyArgs(reply)).toEqual(reply);
    for (const bad of [
      { ...reply, response: { code: 4 } },
      { ...reply, response: { code: 0, out: 'x'.repeat(MAX_BROWSER_TEXT + 1) } },
      { ...reply, file: { ...reply.file, name: '../../.ssh/authorized_keys' } },
      { ...reply, file: { ...reply.file, name: '.bashrc' } },
      { ...reply, file: { ...reply.file, sessionId: '../x' } },
      { ...reply, reqId: 'x' },
    ]) {
      expect(browserReplyArgs(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("the plan usage ops (the core's until 2026-11-08)", () => {
  it('runs them beside the chain under the usage cap, their events with the host ops', () => {
    // Unknown until registered: the core's grammar has no usage op any more.
    expect(capOfOp('usageList')).toBeUndefined();
    expect(isHostOpEvent({ type: 'usage' })).toBe(false);
    registerProtocolExtension(PRO_PROTOCOL);
    for (const op of ['usageList', 'usageAsk']) {
      expect(parseClientFrame({ t: 'call', req: 1, op, args: {} })).toMatchObject({ op });
      expect(runsBesideChain(op)).toBe(true);
      expect(capOfOp(op)).toBe('usage');
    }
    // A remote daemon of this build announces it; the core's caps no longer list it.
    expect(PRO_REMOTE_CAPS as readonly string[]).toContain('usage');
    expect(REMOTE_CAPS as readonly string[]).not.toContain('usage');
    for (const type of ['usage', 'usage-gone']) expect(isHostOpEvent({ type })).toBe(true);
  });

  it('checks usageAsk: one of two CLIs, an absolute host folder', () => {
    expect(
      usageAskArgs({ provider: 'codex', dir: '/home/emmaw/.codex', explicitDir: false }),
    ).toEqual({ provider: 'codex', dir: '/home/emmaw/.codex', explicitDir: false, force: false });
    for (const bad of [
      { provider: 'gemini', dir: '/home/emmaw/.x', explicitDir: false },
      { provider: 'claude', dir: '~/.claude', explicitDir: false },
      { provider: 'claude', dir: '-rf', explicitDir: false },
      { provider: 'claude', dir: '/home/emmaw/.claude\0x', explicitDir: false },
      { provider: 'claude', dir: '/home/emmaw/.claude', explicitDir: 'yes' },
      { provider: 'claude', dir: '/home/emmaw/.claude', explicitDir: true, force: 1 },
      null,
    ]) {
      expect(usageAskArgs(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('checks a host usage event before main files it under an account', () => {
    const capture = { provider: 'claude', dirEnv: '', cwd: '/w', status: { a: 1 }, pid: null };
    expect(usageEventOf({ type: 'usage', ptyId: 't', capture, mtimeMs: 5 })).toEqual({
      type: 'usage',
      ptyId: 't',
      capture,
      mtimeMs: 5,
    });
    expect(usageEventOf({ type: 'usage-gone', ptyId: 't' })).toEqual({
      type: 'usage-gone',
      ptyId: 't',
    });
    for (const bad of [
      { type: 'usage', ptyId: '', capture, mtimeMs: 5 },
      { type: 'usage', ptyId: 'x'.repeat(201), capture, mtimeMs: 5 },
      { type: 'usage', ptyId: 't', capture: { ...capture, provider: 'gemini' }, mtimeMs: 5 },
      { type: 'usage', ptyId: 't', capture: { ...capture, pid: -1 }, mtimeMs: 5 },
      { type: 'usage', ptyId: 't', capture, mtimeMs: 'now' },
      { type: 'other', ptyId: 't' },
    ]) {
      expect(usageEventOf(bad), JSON.stringify(bad)).toBeNull();
    }
    // A list keeps its good entries and drops the rest.
    expect(
      usageListOf({
        captures: [
          { ptyId: 'a', capture, mtimeMs: 1 },
          { ptyId: 'b', capture: null },
        ],
      }),
    ).toEqual({ captures: [{ ptyId: 'a', capture, mtimeMs: 1 }] });
    expect(usageListOf(null)).toEqual({ captures: [] });
  });
});
