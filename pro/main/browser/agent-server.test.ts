import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { AgentBrowserServer, agentSocketPath, type AgentDeps, type AgentTab } from './agent-server';
import { tokenFor } from './agent-token';

const secret = Buffer.alloc(32, 3);
const win = { id: 1, isDestroyed: () => false } as unknown as WebContents;

function guest(id: number, url: string): WebContents {
  return {
    id,
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => url,
    reload: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    getTitle: () => 'Checkout',
    loadURL: vi.fn(async () => {}),
    on: vi.fn(),
    once: vi.fn(),
    debugger: {
      isAttached: () => true,
      attach: vi.fn(),
      on: vi.fn(),
      sendCommand: vi.fn(async () => ({})),
    },
  } as unknown as WebContents;
}

let runs: string;
let tabs: AgentTab[];
let policy: { agents: boolean; eval: boolean };
let deps: AgentDeps;
let server: AgentBrowserServer;
const g7 = guest(7, 'http://localhost:5173/checkout');

beforeEach(() => {
  runs = mkdtempSync(join(tmpdir(), 'd0-runs-'));
  policy = { agents: true, eval: false };
  tabs = [
    {
      tabId: 'aaaaaaaa-1',
      guestId: 7,
      url: 'http://localhost:5173/checkout',
      title: 'Checkout',
      shown: true,
    },
    {
      tabId: 'bbbbbbbb-2',
      guestId: null,
      url: 'http://localhost:6006',
      title: 'Storybook',
      shown: false,
    },
  ];
  deps = {
    secret,
    ownerOf: (pty) => (pty === 'pty-1' ? win : null),
    ask: vi.fn(async (_w, op) =>
      op === 'tabs' ? { sessionId: 's1', tabs, policy } : { tabId: 'cccccccc-3', guestId: 7 },
    ) as AgentDeps['ask'],
    notify: vi.fn(),
    guestOf: (_w, id) => (id === 7 ? g7 : null),
    consoleOf: () => [
      { seq: 1, level: 'info', message: 'ready', source: '' },
      {
        seq: 2,
        level: 'error',
        message: 'TypeError: total is undefined token=abc123',
        source: 'http://localhost:5173/cart.ts:88',
      },
    ],
    zoomOf: () => 1,
    runsDir: runs,
  };
  server = new AgentBrowserServer(deps);
});
afterEach(() => rmSync(runs, { recursive: true, force: true }));

const send = (cmd: string, args: string[] = [], flags = {}, token = tokenFor(secret, 'pty-1')) =>
  server.handleLine(JSON.stringify({ v: 1, token, cmd, args, flags }));

describe('AgentBrowserServer', () => {
  it("renders a large whole-page shot off screen, at the tab's address", async () => {
    const png = Buffer.alloc(24);
    png.write('IHDR', 12, 'latin1');
    const g = guest(7, 'http://localhost:5173/checkout');
    const capturePage = vi.fn();
    (g as unknown as { capturePage: unknown }).capturePage = capturePage;
    (g.debugger.sendCommand as ReturnType<typeof vi.fn>).mockImplementation(
      async (method: string) =>
        method === 'Page.getLayoutMetrics'
          ? { cssLayoutViewport: { clientWidth: 577, clientHeight: 517 } }
          : {},
    );
    const offscreenShot = vi.fn(async () => ({ png, width: 2880, height: 9000, cut: false }));
    server = new AgentBrowserServer({ ...deps, guestOf: () => g, offscreenShot });
    const res = await send('screenshot', [], { full: true, width: '1440' });
    expect(res.code).toBe(0);
    expect(res.out).toMatch(
      /\.png\n2880×9000 at 2x of http:\/\/localhost:5173\/checkout \(whole page\)\nrendered off screen/,
    );
    // The asked width, the pane's height, sharp by default; the pane is not captured.
    expect(offscreenShot).toHaveBeenCalledWith({
      url: 'http://localhost:5173/checkout',
      width: 1440,
      height: 517,
      scale: 2,
      full: true,
    });
    expect(capturePage).not.toHaveBeenCalled();
  });

  it("keeps a plain screenshot the pane's, never rendered again", async () => {
    const g = guest(7, 'http://localhost:5173/checkout');
    (g as unknown as { capturePage: unknown }).capturePage = async () => ({
      toPNG: () => Buffer.alloc(4),
      getSize: () => ({ width: 1154, height: 1034 }),
      isEmpty: () => false,
    });
    const offscreenShot = vi.fn();
    server = new AgentBrowserServer({ ...deps, guestOf: () => g, offscreenShot });
    expect((await send('screenshot')).out).toMatch(/1154×1034 of/);
    expect(offscreenShot).not.toHaveBeenCalled();
  });

  it('refuses screenshot sizes it cannot take', async () => {
    expect(await send('screenshot', [], { width: '9' })).toMatchObject({
      code: 1,
      err: expect.stringMatching(/--width/),
    });
    expect(await send('screenshot', ['e1'], { full: true })).toMatchObject({
      code: 1,
      err: expect.stringMatching(/element screenshot takes no --full/),
    });
  });

  it('refuses a forged token, and a terminal no window shows', async () => {
    expect(await send('tabs', [], {}, 'pty-1.0000')).toMatchObject({ code: 2 });
    expect(await send('tabs', [], {}, tokenFor(secret, 'pty-9'))).toMatchObject({ code: 3 });
    expect(await server.handleLine('not json')).toMatchObject({ code: 1, err: 'bad request' });
  });

  it('lists the session tabs', async () => {
    const r = await send('tabs');
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      'aaaaaaaa  Checkout  http://localhost:5173/checkout\nbbbbbbbb  Storybook  http://localhost:6006/  (hidden)',
    );
  });

  it('opens a local page beside the terminal and says so in the tab', async () => {
    const r = await send('open', ['localhost:5173/x']);
    expect(r).toMatchObject({ code: 0 });
    expect(deps.ask).toHaveBeenLastCalledWith(win, 'open', {
      ptyId: 'pty-1',
      url: 'http://localhost:5173/x',
      newTab: false,
    });
    expect(r.out).toContain('in tab cccccccc');
  });

  it('navigates the last used tab, and names a tab that is not loaded', async () => {
    expect(await send('navigate', [':5173/cart'])).toMatchObject({ code: 0 });
    expect(g7.loadURL).toHaveBeenCalledWith('http://localhost:5173/cart');
    expect(await send('snapshot', [], { tab: 'bbbb' })).toMatchObject({
      code: 1,
      err: expect.stringContaining('not loaded'),
    });
  });

  it('prints console lines redacted, errors only, and only new ones', async () => {
    const all = await send('console');
    expect(all.out).toContain('ready');
    expect(all.out).not.toContain('abc123');
    const errors = await send('console', [], { errors: true });
    expect(errors.out?.split('\n')).toHaveLength(1);
    expect(await send('console', [], { 'since-last': true })).toMatchObject({
      out: 'no console output',
    });
  });

  it('asks before another site, and remembers a yes for the session', async () => {
    (g7.loadURL as ReturnType<typeof vi.fn>).mockClear();
    const ask = deps.ask as ReturnType<typeof vi.fn>;
    let answer: string | null = 'deny';
    ask.mockImplementation(async (_w: unknown, op: string) => {
      if (op === 'tabs') return { sessionId: 's1', tabs };
      if (op === 'confirm') return answer;
      return true;
    });
    expect(await send('navigate', ['https://github.com/acme'])).toMatchObject({
      code: 2,
      err: 'the user did not let you open github.com',
    });
    expect(g7.loadURL).not.toHaveBeenCalled();
    answer = 'session';
    expect(await send('navigate', ['https://github.com/acme'])).toMatchObject({ code: 0 });
    answer = 'deny';
    // Asked once: the host stays allowed in this session.
    expect(await send('navigate', ['https://github.com/acme/pulls'])).toMatchObject({ code: 0 });
    expect(ask.mock.calls.filter((c) => c[1] === 'confirm')).toHaveLength(2);
    expect(await send('navigate', ['file:///etc/passwd'])).toMatchObject({ code: 2 });
  });

  it('closes the blank tab when a new one is refused', async () => {
    const ask = deps.ask as ReturnType<typeof vi.fn>;
    ask.mockImplementation(async (_w: unknown, op: string) => {
      if (op === 'tabs') return { sessionId: 's1', tabs };
      if (op === 'open') return { tabId: 'cccccccc-3', guestId: 7 };
      if (op === 'confirm') return null;
      return true;
    });
    expect(await send('open', ['https://github.com'])).toMatchObject({ code: 2 });
    expect(ask).toHaveBeenCalledWith(win, 'open', {
      ptyId: 'pty-1',
      url: 'about:blank',
      newTab: true,
    });
    expect(ask).toHaveBeenCalledWith(win, 'close', { ptyId: 'pty-1', tabId: 'cccccccc-3' });
  });

  it('refuses a tab the user took over, and tells the window what it does', async () => {
    server.setTaken('aaaaaaaa-1', true);
    expect(await send('reload')).toMatchObject({
      code: 2,
      err: expect.stringContaining('took over'),
    });
    server.setTaken('aaaaaaaa-1', false);
    expect(await send('navigate', ['localhost:5173/a'])).toMatchObject({ code: 0 });
    expect(deps.notify).toHaveBeenLastCalledWith(win, {
      ptyId: 'pty-1',
      tabId: 'aaaaaaaa-1',
      action: 'opened localhost:5173/checkout',
    });
  });

  it('switches the device through the window, and explains missing arguments', async () => {
    const ask = deps.ask as ReturnType<typeof vi.fn>;
    ask.mockImplementation(async (_w: unknown, op: string, p: { name?: string }) => {
      if (op === 'tabs') return { sessionId: 's1', tabs };
      if (op === 'device')
        return p.name === 'toaster' ? { error: 'no device "toaster"' } : { label: 'iPhone 15' };
      return true;
    });
    expect(await send('device', ['iPhone', '15'])).toMatchObject({
      code: 0,
      out: 'device iPhone 15',
    });
    expect(ask).toHaveBeenCalledWith(win, 'device', {
      ptyId: 'pty-1',
      tabId: 'aaaaaaaa-1',
      name: 'iPhone 15',
    });
    expect(await send('device', ['toaster'])).toMatchObject({
      code: 1,
      err: 'no device "toaster"',
    });
    for (const cmd of ['press', 'select', 'check', 'device'])
      expect(await send(cmd)).toMatchObject({ code: 1, err: expect.stringContaining('usage') });
  });

  it("follows the project's Settings › Browser switches", async () => {
    expect(await send('eval', ['1+1'])).toMatchObject({
      code: 2,
      err: expect.stringContaining('eval is off'),
    });
    policy = { agents: false, eval: false };
    expect(await send('tabs')).toMatchObject({
      code: 2,
      err: expect.stringContaining('may not use the browser'),
    });
  });

  // The user types in the terminal while the agent works: the page borrows
  // the keyboard for a key press's events only, and gets it back exactly
  // once - also when the command fails before any input was sent.
  it('lends the page the keyboard for the input events only, and always takes it back', async () => {
    const log: string[] = [];
    const g = guest(7, 'http://localhost:5173/checkout');
    (g as unknown as { focus: () => void }).focus = () => log.push('guest.focus');
    g.debugger.sendCommand = vi.fn(async (method: string, params?: { type?: string }) => {
      if (method.startsWith('Input.')) log.push(`${method} ${params?.type}`);
      return {};
    }) as never;
    const ask = vi.fn(
      async (_w: WebContents, op: string, args?: { mode?: string; tabId?: string }) => {
        if (op === 'focus') log.push(`focus ${args?.mode}${args?.tabId ? ` ${args.tabId}` : ''}`);
        return op === 'tabs' ? { sessionId: 's1', tabs, policy } : true;
      },
    );
    server = new AgentBrowserServer({
      ...deps,
      ask: ask as AgentDeps['ask'],
      guestOf: (_w, id) => (id === 7 ? g : null),
    });
    expect(await send('press', ['Enter'])).toMatchObject({ code: 0 });
    // A key press names its tab: the WINDOW focuses that tab's <webview>
    // element as it saves. Main never focuses the guest itself - for a
    // webview that only activates the app and makes its window key, over
    // whatever app or window the user works in.
    expect(log).toEqual([
      'focus save aaaaaaaa-1',
      'Input.dispatchKeyEvent keyDown',
      'Input.dispatchKeyEvent keyUp',
      'focus restore',
    ]);
    log.length = 0;
    // A ref from before a navigation: no click, the keyboard still comes back.
    expect((await send('check', ['e9'])).code).not.toBe(0);
    expect(log).toEqual(['focus save', 'focus restore']);
  });

  // "When d0 is driving the browser it constantly takes my focus": the user
  // works in another app, or another window of this one. Whatever a command
  // does, main raises nothing - no focus() of the guest or the window's
  // webContents (both make the window key and activate the app), no show().
  it('never raises the window or activates the app, whatever the command', async () => {
    const raised: string[] = [];
    const spyOn = (wc: WebContents, name: string): WebContents => {
      for (const m of ['focus', 'show', 'moveTop', 'restore'])
        (wc as unknown as Record<string, () => void>)[m] = () => raised.push(`${name}.${m}`);
      return wc;
    };
    const w = spyOn({ id: 1, isDestroyed: () => false } as unknown as WebContents, 'window');
    const g = spyOn(guest(7, 'http://localhost:5173/checkout'), 'guest');
    (g as unknown as { capturePage: unknown }).capturePage = async () => ({
      toPNG: () => Buffer.alloc(4),
      getSize: () => ({ width: 1, height: 1 }),
      isEmpty: () => false,
    });
    server = new AgentBrowserServer({
      ...deps,
      ownerOf: (pty) => (pty === 'pty-1' ? w : null),
      ask: vi.fn(async (_w, op) =>
        op === 'tabs'
          ? { sessionId: 's1', tabs, policy: { agents: true, eval: true } }
          : { tabId: 'aaaaaaaa-1', guestId: 7 },
      ) as AgentDeps['ask'],
      guestOf: (_w, id) => (id === 7 ? g : null),
    });
    const ran: string[] = [];
    for (const [cmd, args] of [
      ['tabs', []],
      ['open', ['http://localhost:5173/cart']],
      ['navigate', ['http://localhost:5173/cart']],
      ['reload', []],
      ['snapshot', []],
      ['click', ['e1']],
      ['fill', ['e1', 'hello']],
      ['press', ['Enter']],
      ['select', ['e1', 'x']],
      ['check', ['e1']],
      ['scroll', ['down']],
      ['screenshot', []],
      ['console', []],
      ['network', []],
      ['wait', []],
      ['device', ['off']],
      ['eval', ['1+1']],
    ] as Array<[string, string[]]>) {
      await send(cmd, args, cmd === 'wait' ? { timeout: '1' } : {});
      ran.push(cmd);
    }
    expect(ran).toHaveLength(17);
    // The key press did reach the debugger (the test is not vacuous).
    expect(g.debugger.sendCommand).toHaveBeenCalledWith(
      'Input.dispatchKeyEvent',
      expect.objectContaining({ type: 'keyUp' }),
    );
    expect(raised).toEqual([]);
  });

  it('answers an unknown command with the help pointer', async () => {
    expect(await send('dance')).toMatchObject({ code: 1, err: expect.stringContaining('--help') });
  });
});

describe('a chat agent', () => {
  it('is answered by the first window that shows its session', async () => {
    const other = { id: 2, isDestroyed: () => false } as unknown as WebContents;
    const asked: number[] = [];
    const s = new AgentBrowserServer({
      ...deps,
      ownerOf: (id) => (id === 'chat:s1' ? [other, win] : null),
      ask: (async (w: WebContents, op: string) => {
        if (op !== 'tabs') return true;
        asked.push(w.id);
        return w === win ? { sessionId: 's1', tabs } : null;
      }) as AgentDeps['ask'],
    });
    const r = await s.handleLine(
      JSON.stringify({
        v: 1,
        token: tokenFor(secret, 'chat:s1'),
        cmd: 'tabs',
        args: [],
        flags: {},
      }),
    );
    expect(r.code).toBe(0);
    expect(asked).toEqual([2, 1]);
  });
});

describe('agentSocketPath', () => {
  it('stays under the socket path limit', () => {
    const short = agentSocketPath({
      userData: '/u/d',
      platform: 'darwin',
      secret,
      shortTmpDir: '/tmp',
    });
    expect(short).toEqual({ path: '/u/d/browser.sock', dir: null });
    const long = agentSocketPath({
      userData: '/x'.repeat(60),
      platform: 'linux',
      secret,
      shortTmpDir: '/tmp',
    });
    expect(long.path).toMatch(/^\/tmp\/double0-browser-[0-9a-f]{12}\/browser\.sock$/);
    expect(
      agentSocketPath({ userData: 'C:\\u', platform: 'win32', secret, shortTmpDir: '' }).path,
    ).toMatch(/^\\\\\.\\pipe\\double0-browser-/);
  });
});

describe('the confirm deadline', () => {
  afterEach(() => vi.useRealTimers());

  it('lets the user answer "open github.com?" after the 45 s command deadline', async () => {
    vi.useFakeTimers();
    const ask = deps.ask as ReturnType<typeof vi.fn>;
    ask.mockImplementation(async (_w: unknown, op: string) => {
      if (op === 'tabs') return { sessionId: 's1', tabs, policy };
      if (op === 'open') return { tabId: 'cccccccc-3', guestId: 7 };
      // The user answers after 100 s - inside the 120 s the question allows.
      if (op === 'confirm') return new Promise((r) => setTimeout(() => r('once'), 100_000));
      return true;
    });
    const done = send('open', ['https://github.com/acme/production-pipeline']);
    await vi.advanceTimersByTimeAsync(101_000);
    await vi.advanceTimersByTimeAsync(1_000);
    // It used to come back "timed out" at 45 s while the question was still up.
    expect(await done).toMatchObject({ code: 0 });
    expect(g7.loadURL).toHaveBeenCalledWith('https://github.com/acme/production-pipeline');
  });

  it('still times a command out at 45 s when nobody is asked anything', async () => {
    vi.useFakeTimers();
    const ask = deps.ask as ReturnType<typeof vi.fn>;
    ask.mockImplementation(async (_w: unknown, op: string) =>
      op === 'tabs' ? new Promise(() => {}) : true,
    );
    const done = send('tabs');
    await vi.advanceTimersByTimeAsync(45_001);
    expect(await done).toEqual({ code: 1, err: 'timed out' });
  });
});

describe('a request relayed by a remote host', () => {
  const relay = (over: Partial<import('./agent-server').RelayContext> = {}) => {
    const shots: Array<{ sessionId: string; name: string; png: Buffer }> = [];
    const forward = vi.fn(async (port: number) => (port === 5173 ? 52144 : null));
    return {
      shots,
      forward,
      ctx: {
        hostId: 'h1',
        hostLabel: 'build-box',
        forward,
        saveShot: (sessionId: string, name: string, png: Buffer) =>
          shots.push({ sessionId, name, png }),
        previewOnHost: (url: string) => url.includes('hosttoken'),
        // The session's terminals on build-box announced these.
        announced: (_sid: string, _ids: string[], port: number) => port === 5173 || port === 3000,
        // g7's page (localhost:5173 here) is build-box's forward.
        isForward: (localPort: number) => localPort === 5173 || localPort === 52144,
        ...over,
      },
    };
  };
  const req = (cmd: string, args: string[] = []) => ({ cmd, args, flags: {} });

  it("opens the host's localhost through the forward, and names the host's port in the strip", async () => {
    const r = relay();
    const res = await server.handleVerified(
      'pty-1',
      req('open', ['localhost:5173/checkout?x=1']),
      r.ctx,
    );
    expect(r.forward).toHaveBeenCalledWith(5173);
    // Announced by a terminal of the session there: no question asked.
    expect((deps.ask as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).not.toContain(
      'confirm',
    );
    // The tab loads the forwarded port on this machine - never this machine's 5173.
    expect(deps.ask).toHaveBeenLastCalledWith(win, 'open', {
      ptyId: 'pty-1',
      url: 'http://127.0.0.1:52144/checkout?x=1',
      newTab: false,
    });
    expect(res.code).toBe(0);
    expect(res.out).toContain('opened http://localhost:5173/checkout?x=1 in tab cccccccc');
    expect(deps.notify).toHaveBeenLastCalledWith(win, {
      ptyId: 'pty-1',
      tabId: 'cccccccc-3',
      action: 'opened build-box:5173/checkout?x=1',
    });
  });

  it('says so when the port cannot be forwarded', async () => {
    const r = relay();
    expect(await server.handleVerified('pty-1', req('open', ['localhost:3000']), r.ctx)).toEqual({
      code: 1,
      err: 'could not forward build-box:3000',
    });
  });

  it("never opens a preview of another machine's files", async () => {
    const r = relay();
    expect(
      await server.handleVerified(
        'pty-1',
        req('open', ['d0-preview://laptoptoken/index.html']),
        r.ctx,
      ),
    ).toMatchObject({ code: 2 });
  });

  it('hands the screenshot to the relay - nothing is written on this machine', async () => {
    const r = relay();
    const png = Buffer.from([1, 2, 3]);
    (g7 as unknown as { capturePage: unknown }).capturePage = vi.fn(async () => ({
      isEmpty: () => false,
      toPNG: () => png,
      getSize: () => ({ width: 1280, height: 800 }),
    }));
    const res = await server.handleVerified('pty-1', req('screenshot'), r.ctx);
    expect(res.code).toBe(0);
    // The host puts its own path first; this side names no laptop path.
    expect(res.out).toBe('1280×800 of http://localhost:5173/checkout');
    expect(r.shots).toEqual([
      { sessionId: 's1', name: expect.stringMatching(/^screenshot-\d+-1\.png$/), png },
    ]);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(runs)).toEqual([]);
  });
});

describe("relayed requests ask before what is not the host's", () => {
  type Ctx = import('./agent-server').RelayContext;
  const askMock = () => deps.ask as ReturnType<typeof vi.fn>;
  const confirms = () => askMock().mock.calls.filter((c) => c[1] === 'confirm');
  const relayCtx = (over: Partial<Ctx> = {}): Ctx & { forward: ReturnType<typeof vi.fn> } =>
    ({
      hostId: 'h1',
      hostLabel: 'build-box',
      forward: vi.fn(async (port: number) => 50000 + port),
      saveShot: vi.fn(),
      previewOnHost: (url: string) => url.includes('hosttoken'),
      announced: vi.fn((_sid: string, _ids: string[], port: number) => port === 5173),
      isForward: (localPort: number) => localPort === 5173,
      ...(over as object),
    }) as Ctx & { forward: ReturnType<typeof vi.fn> };
  const req = (cmd: string, args: string[] = [], flags: Record<string, string | boolean> = {}) => ({
    cmd,
    args,
    flags,
  });
  /** The window answers a confirm with `answer` (or a promise of it). */
  const answering = (answer: () => Promise<string | null> | string | null) =>
    askMock().mockImplementation(async (_w: unknown, op: string) =>
      op === 'tabs'
        ? { sessionId: 's1', tabs, policy, ptyIds: ['pty-1', 'commands:s1:dev'] }
        : op === 'confirm'
          ? answer()
          : { tabId: 'cccccccc-3', guestId: 7 },
    );

  it("checks the session's terminals - the tabs' too - for the announced port", async () => {
    answering(() => 'deny');
    const ctx = relayCtx();
    await server.handleVerified('pty-1', req('open', ['localhost:5173']), ctx);
    expect(ctx.announced).toHaveBeenCalledWith('s1', ['pty-1', 'commands:s1:dev'], 5173);
    expect(confirms()).toHaveLength(0);
  });

  it('asks for a port no terminal announced, binds nothing before the answer and nothing on "no"', async () => {
    let answer: (a: string) => void = () => {};
    answering(() => new Promise((r) => (answer = r)));
    const ctx = relayCtx();
    const done = server.handleVerified('pty-1', req('open', ['localhost:4444/admin']), ctx);
    await vi.waitFor(() => expect(confirms()).toHaveLength(1));
    // The question is in a blank tab, worded for the host - and nothing listens yet.
    expect(askMock()).toHaveBeenCalledWith(win, 'open', {
      ptyId: 'pty-1',
      url: 'about:blank',
      newTab: true,
    });
    expect(confirms()[0][2]).toEqual({
      ptyId: 'pty-1',
      tabId: 'cccccccc-3',
      url: 'http://localhost:4444/admin',
      host: 'localhost:4444',
      kind: 'host-port',
      hostLabel: 'build-box',
    });
    expect(ctx.forward).not.toHaveBeenCalled();
    answer('deny');
    expect(await done).toEqual({
      code: 2,
      err: 'the user did not let you open build-box:4444',
    });
    expect(ctx.forward).not.toHaveBeenCalled();
    expect(askMock()).toHaveBeenCalledWith(win, 'close', { ptyId: 'pty-1', tabId: 'cccccccc-3' });
  });

  it('remembers a yes for that host and port only, for the session', async () => {
    (g7.loadURL as ReturnType<typeof vi.fn>).mockClear();
    answering(() => 'session');
    const ctx = relayCtx();
    const first = await server.handleVerified('pty-1', req('open', ['localhost:4444']), ctx);
    expect(first.code).toBe(0);
    expect(ctx.forward).toHaveBeenCalledWith(4444);
    expect(g7.loadURL).toHaveBeenLastCalledWith('http://127.0.0.1:54444/');
    expect(confirms()).toHaveLength(1);
    // The same port again: no question.
    await server.handleVerified('pty-1', req('open', ['localhost:4444']), ctx);
    expect(confirms()).toHaveLength(1);
    // Another port, or the same port on another host: asked again.
    await server.handleVerified('pty-1', req('open', ['localhost:4445']), ctx);
    expect(confirms()).toHaveLength(2);
    await server.handleVerified(
      'pty-1',
      req('open', ['localhost:4444']),
      relayCtx({ hostId: 'h2', hostLabel: 'gpu-box' }),
    );
    expect(confirms()).toHaveLength(3);
  });

  it('"Allow once" opens the port but asks again next time', async () => {
    answering(() => 'once');
    const ctx = relayCtx();
    await server.handleVerified('pty-1', req('navigate', ['localhost:4444']), ctx);
    await server.handleVerified('pty-1', req('navigate', ['localhost:4444']), ctx);
    expect(ctx.forward).toHaveBeenCalledTimes(2);
    expect(confirms().filter((c) => c[2].kind === 'host-port')).toHaveLength(2);
  });

  describe('on a tab whose page is not the host', () => {
    const g8 = guest(8, 'https://mail.example.com/inbox');
    beforeEach(() => {
      tabs = [
        {
          tabId: 'dddddddd-4',
          guestId: 8,
          url: 'https://mail.example.com/inbox',
          title: 'Inbox',
          shown: true,
        },
      ];
      deps.guestOf = (_w, id) => (id === 8 ? g8 : id === 7 ? g7 : null);
      policy = { agents: true, eval: true };
      (g8.debugger.sendCommand as ReturnType<typeof vi.fn>).mockClear();
    });

    it('asks before a snapshot or eval and refuses on "no"', async () => {
      answering(() => 'deny');
      for (const cmd of [req('snapshot'), req('eval', ['document.cookie'])]) {
        expect(await server.handleVerified('pty-1', cmd, relayCtx())).toEqual({
          code: 2,
          err: 'the user did not let build-box use the tab on mail.example.com',
        });
      }
      expect(confirms()).toHaveLength(2);
      expect(confirms()[0][2]).toMatchObject({
        tabId: 'dddddddd-4',
        host: 'mail.example.com',
        kind: 'host-tab',
        hostLabel: 'build-box',
      });
      // Refused before the page was touched.
      expect(g8.debugger.sendCommand).not.toHaveBeenCalled();
      expect(deps.notify).not.toHaveBeenCalled();
    });

    it("asks on this machine's own localhost and another host's forward too", async () => {
      answering(() => 'deny');
      tabs[0].guestId = 7; // g7: localhost:5173
      const res = await server.handleVerified(
        'pty-1',
        req('console'),
        relayCtx({ hostId: 'h2', isForward: () => false }),
      );
      expect(res.code).toBe(2);
      expect(confirms()).toHaveLength(1);
    });

    it('remembers "for this session" per host and origin', async () => {
      answering(() => 'session');
      expect((await server.handleVerified('pty-1', req('console'), relayCtx())).code).toBe(0);
      expect((await server.handleVerified('pty-1', req('console'), relayCtx())).code).toBe(0);
      expect(confirms()).toHaveLength(1);
      await server.handleVerified('pty-1', req('console'), relayCtx({ hostId: 'h2' }));
      expect(confirms()).toHaveLength(2);
    });

    it("never asks on the host's own forward, its preview or a blank tab", async () => {
      answering(() => 'deny');
      for (const [id, url] of [
        [7, ''],
        [9, 'about:blank'],
        [10, 'd0-preview://hosttoken/index.html'],
      ] as const) {
        const g = id === 7 ? g7 : guest(id, url);
        deps.guestOf = (_w, gid) => (gid === id ? g : null);
        tabs[0].guestId = id;
        expect((await server.handleVerified('pty-1', req('console'), relayCtx())).code).toBe(0);
      }
      expect(confirms()).toHaveLength(0);
    });

    it('a local agent drives it as before - no question', async () => {
      answering(() => 'deny');
      expect((await send('console')).code).toBe(0);
      expect(confirms()).toHaveLength(0);
    });
  });
});
