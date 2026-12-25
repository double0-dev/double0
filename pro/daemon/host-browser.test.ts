import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
  utimesSync,
  existsSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenFor, verifyToken } from '../main/browser/agent-token';
import { createHostBrowser, hostBrowserKey, mayAsk, type HostBrowser } from './host-browser';
import type { BrowserRequestEvent } from './pro-protocol';

/**
 * `d0 browser` on a remote host: the CLI's socket on the
 * host, tokens made and checked with the host's own key, and the relay to the
 * laptops - over a real socket.
 */

const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const scratch: string[] = [];
const browsers: HostBrowser[] = [];
afterEach(() => {
  for (const b of browsers.splice(0)) b.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(
  opts: { held?: string[]; deadlines?: { commandMs?: number; openMs?: number } } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-'));
  scratch.push(dir);
  const root = join(dir, '.double0');
  const held = new Set(opts.held ?? ['conversation:a', `chat:${SID}`]);
  const sent: Array<{ connId: number; ev: BrowserRequestEvent }> = [];
  let recipients: number[] = [1];
  const browser = createHostBrowser({
    root,
    socketPath: join(dir, 'b.sock'),
    holds: (id) => held.has(id),
    hostName: 'build-box',
    binDir: () => '/tmp/double0-1000/double0-bin',
    deadlines: opts.deadlines,
  });
  browsers.push(browser);
  browser.bind({
    recipients: () => recipients,
    send: (connId, ev) => sent.push({ connId, ev }),
  });
  const key = hostBrowserKey(root);
  const ask = async (
    line: object | string,
  ): Promise<{ code: number; out?: string; err?: string }> => {
    await browser.listening;
    return new Promise((resolve, reject) => {
      const sock = connect(join(dir, 'b.sock'));
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('connect', () =>
        sock.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`),
      );
      sock.on('data', (d: string) => (buf += d));
      sock.on('end', () => resolve(JSON.parse(buf)));
      sock.on('error', reject);
    });
  };
  const request = (ptyId: string, cmd = 'snapshot', token = tokenFor(key, ptyId)) => ({
    v: 1,
    token,
    cmd,
    args: [],
    flags: {},
  });
  const waitSent = async (n: number): Promise<void> => {
    for (let i = 0; i < 100 && sent.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  };
  return {
    dir,
    root,
    browser,
    sent,
    key,
    ask,
    request,
    waitSent,
    setRecipients: (ids: number[]) => {
      recipients = ids;
    },
  };
}

describe('the host browser key', () => {
  it('is 32 random bytes, owner-only, kept - and made again when short', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hbk-'));
    scratch.push(dir);
    const key = hostBrowserKey(dir);
    expect(key).toHaveLength(32);
    const file = join(dir, 'daemon', 'browser-agent.key');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(hostBrowserKey(dir).equals(key)).toBe(true);
    writeFileSync(file, Buffer.alloc(8));
    const again = hostBrowserKey(dir);
    expect(again).toHaveLength(32);
    expect(again.equals(key)).toBe(false);
  });
});

describe('mayAsk', () => {
  it('gives the longer deadline to what may ask the user first', () => {
    expect(mayAsk({ cmd: 'open' })).toBe(true);
    expect(mayAsk({ cmd: 'navigate' })).toBe(true);
    expect(mayAsk({ cmd: 'snapshot' })).toBe(false);
    expect(mayAsk({ ns: 'tab', cmd: 'new' })).toBe(true);
    expect(mayAsk({ ns: 'session', cmd: 'new' })).toBe(true);
    expect(mayAsk({ ns: 'session', cmd: 'send' })).toBe(true);
    // A read: each round waits 40 s at most, inside the short deadline.
    expect(mayAsk({ ns: 'session', cmd: 'wait' })).toBe(false);
    // `open` is the browser's verb only.
    expect(mayAsk({ ns: 'commands', cmd: 'open' })).toBe(false);
    expect(mayAsk({ ns: 'commands', cmd: 'run' })).toBe(false);
  });
});

describe('the host browser relay', () => {
  it("gives a terminal a token made with the host's key, the socket and d0 on PATH", async () => {
    const t = setup();
    await t.browser.listening;
    // Owner-only: another user on the host must not ask for this user's tabs.
    expect(statSync(join(t.dir, 'b.sock')).mode & 0o777).toBe(0o600);
    const env = t.browser.terminalEnv('conversation:a');
    expect(env.binDir).toBe('/tmp/double0-1000/double0-bin');
    expect(env.env.DOUBLE0_BROWSER_SOCKET).toBe(join(t.dir, 'b.sock'));
    expect(verifyToken(t.key, env.env.DOUBLE0_BROWSER_TOKEN)).toBe('conversation:a');
  });

  it('relays a d0 namespace and the rest after -- as the CLI sent them', async () => {
    const t = setup();
    const answer = t.ask({
      ...t.request('conversation:a', 'add'),
      ns: 'commands',
      args: ['Dev'],
      rest: ['pnpm dev'],
    });
    await t.waitSent(1);
    expect(t.sent[0].ev.request).toEqual({
      v: 1,
      ns: 'commands',
      cmd: 'add',
      args: ['Dev'],
      flags: {},
      rest: ['pnpm dev'],
    });
    await t.browser.reply(
      1,
      { reqId: t.sent[0].ev.reqId, response: { code: 0, out: 'saved' } },
      () => null,
    );
    expect(await answer).toEqual({ code: 0, out: 'saved' });
  });

  it('relays a verified request to the laptops and answers with the reply', async () => {
    const t = setup();
    const answer = t.ask(t.request('conversation:a'));
    await t.waitSent(1);
    expect(t.sent).toHaveLength(1);
    const { ev } = t.sent[0];
    expect(ev).toMatchObject({
      type: 'browser-request',
      ptyId: 'conversation:a',
      request: { v: 1, cmd: 'snapshot', args: [], flags: {} },
    });
    // The token itself never leaves the host.
    expect(JSON.stringify(ev)).not.toContain(tokenFor(t.key, 'conversation:a'));
    expect(
      await t.browser.reply(
        1,
        { reqId: ev.reqId, response: { code: 0, out: '[e1] button "Pay"' } },
        () => null,
      ),
    ).toEqual({ ok: true });
    expect(await answer).toEqual({ code: 0, out: '[e1] button "Pay"' });
    // A late or second reply is told it was answered.
    expect(
      await t.browser.reply(1, { reqId: ev.reqId, response: { code: 0 } }, () => null),
    ).toEqual({
      ok: false,
      error: 'answered',
    });
    expect(
      await t.browser.reply(
        1,
        { reqId: 'a1b2c3d4-0000-4000-8000-000000000001', response: { code: 0 } },
        () => null,
      ),
    ).toEqual({ ok: false, error: 'unknown' });
  });

  it('refuses a forged token and one made for another pty it does not hold', async () => {
    const t = setup();
    const forged = await t.ask(t.request('conversation:a', 'snapshot', 'conversation:a.0000'));
    expect(forged).toEqual({ code: 2, err: 'not allowed' });
    // Another daemon's key (the laptop's, say) proves nothing here.
    const other = await t.ask(
      t.request('conversation:a', 'snapshot', tokenFor(Buffer.alloc(32, 7), 'conversation:a')),
    );
    expect(other.code).toBe(2);
    // A genuine token for a terminal this daemon does not hold.
    const gone = await t.ask(t.request('conversation:gone'));
    expect(gone.code).toBe(3);
    expect(await t.ask('not json')).toMatchObject({ code: 1, err: 'bad request' });
    expect(t.sent).toEqual([]);
  });

  it('with no laptop attached says double0 is not connected to this machine (exit 3)', async () => {
    const t = setup();
    t.setRecipients([]);
    expect(await t.ask(t.request('conversation:a'))).toEqual({
      code: 3,
      err: 'double0 is not connected to build-box',
    });
  });

  it('two laptops: "not shown here" from one, the answer from the other wins', async () => {
    const t = setup();
    t.setRecipients([1, 2]);
    const answer = t.ask(t.request(`chat:${SID}`, 'tabs'));
    await t.waitSent(2);
    expect(t.sent.map((s) => s.connId)).toEqual([1, 2]);
    const reqId = t.sent[0].ev.reqId;
    await t.browser.reply(1, { reqId, response: { code: 3, err: 'not shown' } }, () => null);
    expect(t.browser.pending()).toBe(1);
    await t.browser.reply(2, { reqId, response: { code: 0, out: 'tab 1' } }, () => null);
    expect(await answer).toEqual({ code: 0, out: 'tab 1' });
  });

  it('every laptop saying "not shown here", or leaving, is a 3', async () => {
    const t = setup();
    t.setRecipients([1, 2]);
    const answer = t.ask(t.request('conversation:a'));
    await t.waitSent(2);
    const reqId = t.sent[0].ev.reqId;
    await t.browser.reply(1, { reqId, response: { code: 3 } }, () => null);
    t.browser.connectionGone(2);
    expect(await answer).toEqual({ code: 3, err: 'double0 is not connected to build-box' });
    // A connection that was never asked cannot answer.
    const second = t.ask(t.request('conversation:a'));
    await t.waitSent(4);
    expect(
      await t.browser.reply(9, { reqId: t.sent[2].ev.reqId, response: { code: 0 } }, () => null),
    ).toEqual({ ok: false, error: 'unknown' });
    t.browser.connectionGone(1);
    t.browser.connectionGone(2);
    expect((await second).code).toBe(3);
  });

  it('answers a timeout past the deadline - longer for open, which may ask the user', async () => {
    // Deadlines far apart: 30 ms against 120 ms split at 110 ms failed on a
    // 90 ms stall of the loaded release Mac (121 ms, v0.7.3's check).
    const t = setup({ deadlines: { commandMs: 30, openMs: 1000 } });
    const started = Date.now();
    expect(await t.ask(t.request('conversation:a', 'click'))).toEqual({
      code: 1,
      err: 'timed out',
    });
    expect(Date.now() - started).toBeLessThan(900);
    const openStarted = Date.now();
    expect(await t.ask(t.request('conversation:a', 'open'))).toEqual({ code: 1, err: 'timed out' });
    expect(Date.now() - openStarted).toBeGreaterThanOrEqual(990);
  });

  it('saves a screenshot owner-only under browser-runs and puts its host path first', async () => {
    const t = setup();
    const answer = t.ask(t.request('conversation:a', 'screenshot'));
    await t.waitSent(1);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const taken: string[] = [];
    const res = await t.browser.reply(
      1,
      {
        reqId: t.sent[0].ev.reqId,
        response: { code: 0, out: '1280×800 of localhost:5173/' },
        file: { transferId: 't7', name: 'screenshot-1-1.png', sessionId: SID },
      },
      (id) => (taken.push(id), png),
    );
    const path = join(t.root, 'browser-runs', SID, 'screenshot-1-1.png');
    expect(res).toEqual({ ok: true, path });
    expect(taken).toEqual(['t7']);
    expect(await answer).toEqual({ code: 0, out: `${path}\n1280×800 of localhost:5173/` });
    expect(readFileSync(path).equals(png)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(t.root, 'browser-runs', SID)).mode & 0o777).toBe(0o700);
  });

  it('sweeps screenshot folders older than a day at start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hbs-'));
    scratch.push(dir);
    const root = join(dir, '.double0');
    const old = join(root, 'browser-runs', 'old');
    const fresh = join(root, 'browser-runs', 'fresh');
    mkdirSync(old, { recursive: true });
    mkdirSync(fresh, { recursive: true });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(old, twoDaysAgo, twoDaysAgo);
    const b = createHostBrowser({
      root,
      socketPath: join(dir, 'b.sock'),
      holds: () => true,
      hostName: 'build-box',
      binDir: () => null,
    });
    browsers.push(b);
    await b.listening;
    for (let i = 0; i < 50 && existsSync(old); i++) await new Promise((r) => setTimeout(r, 5));
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });
});
