/**
 * The `d0 browser` backend: a
 * local socket in main, one JSON request per connection, answered for the
 * session of the terminal whose token came with it. The renderer that shows
 * that terminal knows the session's browser tabs (`ask`); the tab's guest is
 * driven here (agent-driver.ts).
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { join, posix } from 'node:path';
import type { WebContents } from 'electron';
import { agentMayOpen, agentUrl, loopbackTarget } from './agent-policy';
import { verifyToken } from './agent-token';
import {
  AgentError,
  GuestDriver,
  settled,
  SHOT_DEFAULT_SCALE,
  SHOT_HEIGHT,
  SHOT_MAX_PIXELS,
  SHOT_WIDTH,
  shotOffscreen,
  shotOptions,
  type NetEntry,
} from './agent-driver';
import { redactSecrets, stripUrl } from './element';
import type { OffscreenShot, OffscreenShotRequest } from './offscreen-shot';
import { MAX_REQUEST, parseRequest, type AgentRequest } from './agent-request';

type Request = AgentRequest;

/** A browser tab of the session, as the renderer reports it. */
export type AgentTab = {
  tabId: string;
  guestId: number | null;
  url: string;
  title: string;
  /** The tab its pane shows. */
  shown: boolean;
};

/** The window's answer to `tabs`: the session, its tabs, its project's switches. */
export type AgentListing = {
  sessionId: string | null;
  tabs: AgentTab[];
  policy?: { agents: boolean; eval: boolean };
  /** The terminals of the session's tabs (a relayed open's announced ports). */
  ptyIds?: string[];
};

/** Requests main sends the window that shows the terminal. */
export type AgentAsk = 'tabs' | 'open' | 'show' | 'focus' | 'confirm' | 'close' | 'device';

/** What the driving strip shows: `clicked “Go”`, and where (page CSS px). */
export type AgentActivity = {
  ptyId: string;
  tabId: string;
  action: string;
  rect?: { x: number; y: number; width: number; height: number };
};

/**
 * What a confirm asks: `origin` - an agent leaving localhost; for a
 * relayed request, `host-port` - a host port no terminal of the session there
 * announced, `host-tab` - a tab whose page is not that host's.
 */
export type ConfirmKind = 'origin' | 'host-port' | 'host-tab';

/** The user's answer to "Let the agent open github.com?". */
export type OriginAnswer = 'deny' | 'once' | 'session';

export type AgentConsoleLine = { seq: number; level: string; message: string; source: string };

export type AgentResponse = { code: 0 | 1 | 2 | 3; out?: string; err?: string };

export type AgentDeps = {
  secret: Buffer;
  /**
   * The window that shows terminal `ptyId`, or null - or, for a chat agent
   * (`chat:<session>`), the windows that may show its session, asked in turn.
   */
  ownerOf: (ptyId: string) => WebContents | WebContents[] | null;
  /** Ask that window's renderer (tabs of the pty's session / open a tab). */
  ask: <T>(win: WebContents, op: AgentAsk, payload: Record<string, unknown>) => Promise<T>;
  /** Tell the window what the agent just did in a tab (the driving strip). */
  notify: (win: WebContents, activity: AgentActivity) => void;
  /** Guest `guestId` if it is a webview attached to `win`. */
  guestOf: (win: WebContents, guestId: number) => WebContents | null;
  /** The console lines a guest printed (oldest first). */
  consoleOf: (guestId: number) => AgentConsoleLine[];
  /** How far device emulation scales the guest (screenshots map through it). */
  zoomOf: (guestId: number) => number;
  /**
   * Render a page off screen at a size of its own (offscreen-shot.ts) - the
   * shots a pane-sized capture cannot be. Absent = such shots are refused.
   */
  offscreenShot?: (req: OffscreenShotRequest) => Promise<OffscreenShot>;
  /** Where screenshots go: `<dir>/<session>/`. */
  runsDir: string;
};

/** A command's deadline. */
export const COMMAND_TIMEOUT_MS = 45_000;
/** How long the user has to answer "open github.com?" (agent-main.ts asks). */
export const CONFIRM_TIMEOUT_MS = 120_000;
/**
 * A command that asks that question gets this long from its start (and at
 * least the whole answer time from the ask): the 45 s deadline fired before
 * the 120 s confirm, so a slow "allow" was reported as a timeout.
 * Under a host's 130 s `open` deadline.
 */
export const CONFIRM_COMMAND_TIMEOUT_MS = 128_000;

/**
 * A request a remote host relayed: the pty is the
 * host's, so its `localhost` is the host's and its screenshots go there.
 */
export type RelayContext = {
  /** The host that relayed it (what the user's yes is remembered against). */
  hostId: string;
  /** The host's name - the strip and the errors say it. */
  hostLabel: string;
  /**
   * Forward a loopback port of the host here; the local port, or null.
   * Called only once the port may open: announced, or the user said yes.
   */
  forward: (port: number) => Promise<number | null>;
  /**
   * Whether a terminal of session `sessionId` on this host announces host
   * port `port` (its server detector's URLs): one of `ptyIds` (the asking
   * terminal and the session's tabs) or the session's own shells.
   */
  announced: (sessionId: string, ptyIds: string[], port: number) => boolean;
  /** Whether this machine's loopback port `localPort` is one of this host's forwards. */
  isForward: (localPort: number) => boolean;
  /** A screenshot's bytes: the relay sends them to the host, which saves them and names the path. */
  saveShot: (sessionId: string, name: string, png: Buffer) => void;
  /** Whether a `d0-preview:` URL serves that host's files (never this machine's). */
  previewOnHost?: (url: string) => boolean;
};

/** The socket path for an install: short enough for the 104-byte limit. */
export function agentSocketPath(input: {
  userData: string;
  platform: NodeJS.Platform;
  secret: Buffer;
  shortTmpDir: string;
}): { path: string; dir: string | null } {
  const key = createHash('sha256')
    .update(input.userData)
    .update(input.secret)
    .digest('hex')
    .slice(0, 12);
  if (input.platform === 'win32') return { path: `\\\\.\\pipe\\double0-browser-${key}`, dir: null };
  // Past the pipe every platform is POSIX, whatever the host's `path` is.
  const inData = posix.join(input.userData, 'browser.sock');
  if (Buffer.byteLength(inData) <= 100) return { path: inData, dir: null };
  const dir = posix.join(input.shortTmpDir, `double0-browser-${key}`);
  return { path: posix.join(dir, 'browser.sock'), dir };
}

const fail = (err: string, code: 1 | 2 | 3 = 1): AgentResponse => ({ code, err });
const ok = (out: string): AgentResponse => ({ code: 0, out });

type SessionState = {
  lastTab: string | null;
  /** Last network entry each tab's `network --since-last` printed. */
  netSeen: Map<number, number>;
  consoleSeen: Map<number, number>;
  shots: number;
  /** Hosts the user allowed for the rest of the session. */
  allowedHosts: Set<string>;
  /**
   * Relayed requests: `host\0port`
   * the user let open, `host\0origin` tab pages a host's agent may use, and
   * `host\0tab\0origin` one tab it may use after an "Allow once" open.
   */
  allowedHostPorts: Set<string>;
  allowedTabPages: Set<string>;
};

export class AgentBrowserServer {
  private server: Server | null = null;
  private readonly drivers = new Map<number, GuestDriver>();
  private readonly sessions = new Map<string, SessionState>();
  /** Tabs the user took over: agent commands on them are refused. */
  private readonly taken = new Set<string>();

  constructor(private readonly deps: AgentDeps) {}

  listen(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((sock) => this.accept(sock));
      server.once('error', reject);
      server.listen(path, () => {
        this.server = server;
        resolve();
      });
    });
  }

  /** Take over (or hand back) a tab from the driving strip. */
  setTaken(tabId: string, taken: boolean): void {
    if (taken) this.taken.add(tabId);
    else this.taken.delete(tabId);
  }

  close(): void {
    this.server?.close();
    this.server = null;
  }

  private accept(sock: Socket): void {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (d: string) => {
      buf += d;
      if (buf.length > MAX_REQUEST) {
        sock.end(JSON.stringify(fail('request too large')));
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      sock.pause();
      void this.handleLine(buf.slice(0, nl)).then((res) => sock.end(JSON.stringify(res)));
    });
  }

  /** One request line → its answer (exported for tests through `handle`). */
  async handleLine(line: string): Promise<AgentResponse> {
    const req = parseRequest(line);
    if (!req) return fail('bad request');
    const ptyId = verifyToken(this.deps.secret, req.token);
    if (!ptyId) return fail("this terminal is not one of double0's (bad token)", 2);
    return this.handleVerified(ptyId, req);
  }

  /**
   * A request whose terminal is known - this socket checked its token, or a
   * remote host checked it with its own key and relayed it (`relay`;
   * index.ts checks the host routes that pty first).
   */
  async handleVerified(ptyId: string, req: Request, relay?: RelayContext): Promise<AgentResponse> {
    const owner = this.deps.ownerOf(ptyId);
    const wins = (Array.isArray(owner) ? owner : owner ? [owner] : []).filter(
      (w) => !w.isDestroyed(),
    );
    if (wins.length === 0) return fail('this terminal is not shown in a double0 window', 3);
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    let timedOut: (res: AgentResponse) => void = () => {};
    const arm = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => timedOut(fail('timed out')), Math.max(0, ms));
    };
    const timeout = new Promise<AgentResponse>((resolve) => {
      timedOut = resolve;
      arm(COMMAND_TIMEOUT_MS);
    });
    // Asking the user: the command waits as long as the question may.
    const confirming = (): void =>
      arm(
        Math.max(started + CONFIRM_COMMAND_TIMEOUT_MS, Date.now() + CONFIRM_TIMEOUT_MS + 1000) -
          Date.now(),
      );
    try {
      return await Promise.race([this.run(req, ptyId, wins, confirming, relay), timeout]);
    } catch (err) {
      if (err instanceof AgentError) return fail(err.message);
      return fail(`failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private state(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s)
      this.sessions.set(
        sessionId,
        (s = {
          lastTab: null,
          netSeen: new Map(),
          consoleSeen: new Map(),
          shots: 0,
          allowedHosts: new Set(),
          allowedHostPorts: new Set(),
          allowedTabPages: new Set(),
        }),
      );
    return s;
  }

  private driver(guest: WebContents): GuestDriver {
    let d = this.drivers.get(guest.id);
    if (!d) {
      d = new GuestDriver(guest);
      this.drivers.set(guest.id, d);
      guest.once('destroyed', () => this.drivers.delete(guest.id));
    }
    return d;
  }

  private async run(
    req: Request,
    ptyId: string,
    wins: WebContents[],
    confirming: () => void = () => {},
    relay?: RelayContext,
  ): Promise<AgentResponse> {
    let win = wins[0];
    let listed: AgentListing | null = null;
    for (const w of wins) {
      listed = await this.deps.ask<AgentListing | null>(w, 'tabs', { ptyId });
      win = w;
      if (listed?.sessionId) break;
    }
    if (!listed?.sessionId)
      return fail(
        ptyId.startsWith('chat:')
          ? "this chat's session is not open in a double0 window"
          : 'this terminal belongs to no session with browser tabs',
      );
    const { sessionId, tabs } = listed;
    // The asking terminal and the session's tabs (a relayed open's announced ports).
    const sessionPtys = [...new Set([ptyId, ...(listed.ptyIds ?? [])])];
    // Settings › Browser: this project's agents may not drive its tabs.
    if (listed.policy?.agents === false)
      return fail(
        "agents may not use the browser in this session's project (double0 Settings › Browser)",
        2,
      );
    const st = this.state(sessionId);

    const pick = (): AgentTab | AgentResponse => {
      const want = typeof req.flags.tab === 'string' ? req.flags.tab : null;
      const live = tabs.filter((t) => t.guestId !== null);
      const tab = want
        ? tabs.find((t) => t.tabId === want || t.tabId.startsWith(want))
        : (live.find((t) => t.tabId === st.lastTab) ??
          live.find((t) => t.shown && t.url) ??
          live[0]);
      if (!tab)
        return fail(
          want
            ? `no tab ${want} - see \`d0 browser tabs\``
            : 'no browser tab yet - `d0 browser open <url>`',
        );
      if (tab.guestId === null)
        return fail(`tab ${short(tab.tabId)} is not loaded - show it in double0 first`);
      return tab;
    };
    const guestFor = (tab: AgentTab): WebContents | AgentResponse => {
      const g = tab.guestId === null ? null : this.deps.guestOf(win, tab.guestId);
      if (!g) return fail(`tab ${short(tab.tabId)} has no page right now`);
      st.lastTab = tab.tabId;
      return g;
    };
    /** Ask the user in tab `tabId` (the command waits as long as the question may). */
    const confirm = (
      tabId: string,
      q: { url: string; host: string; kind?: ConfirmKind; hostLabel?: string },
    ): Promise<OriginAnswer | null> => {
      confirming();
      return this.deps.ask<OriginAnswer | null>(win, 'confirm', { ptyId, tabId, ...q });
    };

    /**
     * May a host's agent read or drive this tab
     * ? Its own pages - a forward of that host, its `d0-preview:`
     * files, a blank tab - yes. Any other page (a site the user opened, this
     * machine's own dev server, another host's forward) asks once per origin
     * per session: anything running as the user on the host can send these.
     */
    const mayUseTab = async (
      r: RelayContext,
      tab: AgentTab,
      guest: WebContents,
    ): Promise<AgentResponse | null> => {
      const page = guest.getURL() || tab.url;
      if (hostOwnsPage(r, page)) return null;
      const origin = pageOrigin(page);
      const key = `${r.hostId}\0${origin}`;
      if (
        st.allowedTabPages.has(key) ||
        st.allowedTabPages.has(`${r.hostId}\0${tab.tabId}\0${origin}`)
      )
        return null;
      const host = pageHost(page);
      const answer = await confirm(tab.tabId, {
        url: stripUrl(page) || page,
        host,
        kind: 'host-tab',
        hostLabel: r.hostLabel,
      });
      if (answer === 'session') st.allowedTabPages.add(key);
      if (answer === 'session' || answer === 'once') return null;
      return fail(`the user did not let ${r.hostLabel} use the tab on ${host}`, 2);
    };

    /** A relayed `localhost:<port>` opens without asking: announced, or allowed before. */
    const portFree = (r: RelayContext, port: number): boolean =>
      st.allowedHostPorts.has(`${r.hostId}\0${port}`) || r.announced(sessionId, sessionPtys, port);

    /**
     * May a host's agent open host port `port` here? One a terminal of the
     * session on that host announced: yes. Any other asks in tab `tabId`,
     * once per (host, port) for the session - nothing is bound before the
     * answer, nothing on a "no".
     */
    const mayForward = async (
      r: RelayContext,
      port: number,
      url: string,
      tabId: string,
    ): Promise<AgentResponse | null> => {
      if (portFree(r, port)) return null;
      const answer = await confirm(tabId, {
        url,
        host: `localhost:${port}`,
        kind: 'host-port',
        hostLabel: r.hostLabel,
      });
      if (answer === 'session') st.allowedHostPorts.add(`${r.hostId}\0${port}`);
      if (answer === 'session' || answer === 'once') return null;
      return fail(`the user did not let you open ${r.hostLabel}:${port}`, 2);
    };

    const target = async (): Promise<{ tab: AgentTab; guest: WebContents } | AgentResponse> => {
      const tab = pick();
      if ('code' in tab) return tab;
      if (this.taken.has(tab.tabId))
        return fail('the user took over this tab - ask them to hand it back, or use another', 2);
      const guest = guestFor(tab);
      if ('code' in guest) return guest;
      // The page the agent acts on is on screen: a hidden one takes no
      // input, and the user sees what the agent does.
      if (!tab.shown) {
        await this.deps.ask(win, 'show', { ptyId, tabId: tab.tabId });
        await new Promise((r) => setTimeout(r, 250));
      }
      // A host's agent drives only that host's pages without asking.
      const refused = relay ? await mayUseTab(relay, tab, guest) : null;
      if (refused) return refused;
      // Attached from the first command on: `network` then has what followed.
      await this.driver(guest)
        .ready()
        .catch(() => {});
      return { tab, guest };
    };

    const did = (tabId: string, action: string, rect?: AgentActivity['rect']): void =>
      this.deps.notify(win, { ptyId, tabId, action, ...(rect ? { rect } : {}) });

    /** Keep a screenshot where the agent runs; this machine's path, or null on a host. */
    const save = async (png: Buffer): Promise<string | null> => {
      const name = `screenshot-${Date.now()}-${++st.shots}.png`;
      if (relay) {
        // Saved where the agent runs: the host writes
        // it and puts its own path first in the answer.
        relay.saveShot(sessionId, name, png);
        return null;
      }
      const dir = join(this.deps.runsDir, sessionId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, name);
      await writeFile(file, png, { mode: 0o600 });
      return file;
    };

    /**
     * A trusted click or key press needs the page to hold the keyboard. The
     * window remembers where the user had it, and `giveBack` - called by the
     * driver right after the input events, not once the page settled - puts
     * it back: the user typing in the terminal while an agent tests a UI
     * lost keystrokes into the page for seconds per click. Once only; a
     * command that fails first gives it back on the way out.
     *
     * `pageTab`: a key press - nothing moves the keyboard into the page for
     * it (a click's mouse press does), so the window focuses that tab's
     * `<webview>` element as it saves. Focus moves INSIDE the window only:
     * nothing here may activate the app or make the window key (never
     * `guest.focus()`, `win.focus()`, `show()`) - the user may be working in
     * another app or another window of this one.
     */
    const lendKeyboard = async <T>(
      act: (giveBack: () => Promise<void>) => Promise<T>,
      pageTab?: string,
    ): Promise<T> => {
      await this.deps.ask(win, 'focus', {
        ptyId,
        mode: 'save',
        ...(pageTab ? { tabId: pageTab } : {}),
      });
      let given: Promise<void> | null = null;
      const giveBack = (): Promise<void> =>
        (given ??= this.deps.ask(win, 'focus', { ptyId, mode: 'restore' }).then(() => {}));
      try {
        return await act(giveBack);
      } finally {
        await giveBack();
      }
    };

    /**
     * May the agent go to `url`? Local pages: yes. Other http(s) origins ask
     * the user in tab `tabId`; every tab
     * shares their logged-in profile.
     */
    /**
     * The user let a host's agent open `url`: it may use the page it opened
     * there (in that tab after "Allow once", any tab of that origin after
     * "for this session") - asking again on its next command would be noise.
     */
    const allowPage = (url: string, tabId: string, answer: 'once' | 'session'): void => {
      if (!relay) return;
      const origin = pageOrigin(url);
      st.allowedTabPages.add(
        answer === 'session'
          ? `${relay.hostId}\0${origin}`
          : `${relay.hostId}\0${tabId}\0${origin}`,
      );
    };

    const mayGo = async (url: string, tabId: string): Promise<AgentResponse | null> => {
      if (agentMayOpen(url)) return null;
      let host: string;
      try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
        host = u.host;
      } catch {
        return fail(`${url} is not a web page an agent may open`, 2);
      }
      if (st.allowedHosts.has(host)) {
        // The page it opens, in that tab only: the site was allowed, not
        // every tab of the user's on it.
        allowPage(url, tabId, 'once');
        return null;
      }
      const answer = await confirm(tabId, { url, host });
      if (answer === 'session') st.allowedHosts.add(host);
      if (answer === 'session' || answer === 'once') {
        allowPage(url, tabId, answer);
        return null;
      }
      return fail(`the user did not let you open ${host}`, 2);
    };

    switch (req.cmd) {
      case 'tabs': {
        if (tabs.length === 0) return ok('no browser tabs - `d0 browser open <url>`');
        return ok(
          tabs
            .map(
              (t) =>
                `${short(t.tabId)}${t.tabId === st.lastTab ? ' *' : ''}  ${redactSecrets(t.title || '(untitled)')}  ${stripUrl(t.url) || t.url || '(new tab)'}${t.shown ? '' : '  (hidden)'}`,
            )
            .join('\n'),
        );
      }
      case 'open':
      case 'navigate': {
        const raw = req.args[0];
        if (!raw) return fail(`usage: d0 browser ${req.cmd} <url>`);
        const asked = agentUrl(raw);
        let url = asked;
        if (!/^(https?|d0-preview):|^about:blank$/i.test(url))
          return fail(`${url} is not a web page an agent may open`, 2);
        // A host agent's `localhost` is the HOST's: its
        // port opens here through the forward - free when a terminal of the
        // session there announced it, else only once the user says yes
        // (revised 2026-11-01). Nothing is bound before that.
        let shown: string | null = null;
        let hostPort: { port: number; protocol: string; rest: string } | null = null;
        if (relay) {
          const loop = loopbackTarget(url);
          if (loop) {
            hostPort = loop;
            shown = `${relay.hostLabel}:${loop.port}${loop.rest === '/' ? '' : loop.rest}`;
          } else if (/^d0-preview:/i.test(url) && !relay.previewOnHost?.(url)) {
            return fail(`${asked} is a file on another machine`, 2);
          }
        }
        /** Ask if it must, then bind the forward and point `url` at it. */
        const forwardHere = async (tabId: string): Promise<AgentResponse | null> => {
          if (!relay || !hostPort) return null;
          const refused = await mayForward(relay, hostPort.port, asked, tabId);
          if (refused) return refused;
          const local = await relay.forward(hostPort.port);
          if (local === null) return fail(`could not forward ${relay.hostLabel}:${hostPort.port}`);
          url = `${hostPort.protocol}//127.0.0.1:${local}${hostPort.rest}`;
          return null;
        };
        if (req.cmd === 'navigate') {
          const t = await target();
          if ('code' in t) return t;
          const unforwarded = await forwardHere(t.tab.tabId);
          if (unforwarded) return unforwarded;
          const refused = await mayGo(url, t.tab.tabId);
          if (refused) return refused;
          await t.guest.loadURL(url).catch(() => {});
          await settled(t.guest);
          did(t.tab.tabId, `opened ${shown ?? hostPath(t.guest.getURL())}`);
          return ok(`on ${shown ? asked : t.guest.getURL()} - ${t.guest.getTitle()}`);
        }
        // A host port that must be asked about: a blank tab first, the
        // question asked in it, as for another site.
        const askPort = !!relay && !!hostPort && !portFree(relay, hostPort.port);
        if (!askPort) {
          const unforwarded = await forwardHere('');
          if (unforwarded) return unforwarded;
        }
        const local = !askPort && agentMayOpen(url);
        // Not local: a blank tab first, the question asked in it.
        const opened = await this.deps.ask<{ tabId: string; guestId: number } | { error: string }>(
          win,
          'open',
          { ptyId, url: local ? url : 'about:blank', newTab: req.flags.new === true || !local },
        );
        if (!opened || 'error' in opened) return fail(opened?.error ?? 'the tab did not open');
        const guest = this.deps.guestOf(win, opened.guestId);
        if (!guest) return fail('the tab opened but its page did not attach');
        if (!local) {
          const refused = askPort
            ? await forwardHere(opened.tabId)
            : await mayGo(url, opened.tabId);
          if (refused) {
            await this.deps.ask(win, 'close', { ptyId, tabId: opened.tabId });
            return refused;
          }
          await guest.loadURL(url).catch(() => {});
        }
        st.lastTab = opened.tabId;
        await settled(guest);
        did(opened.tabId, `opened ${shown ?? hostPath(guest.getURL())}`);
        return ok(
          `opened ${shown ? asked : url} in tab ${short(opened.tabId)}${shown ? ` (forwarded to the user's computer)` : ''} - ${guest.getTitle()}`,
        );
      }
      case 'reload': {
        const t = await target();
        if ('code' in t) return t;
        t.guest.reload();
        await new Promise((r) => setTimeout(r, 100));
        await settled(t.guest);
        did(t.tab.tabId, 'reloaded the page');
        return ok(`reloaded ${t.guest.getURL()}`);
      }
      case 'snapshot': {
        const t = await target();
        if ('code' in t) return t;
        await settled(t.guest);
        const root = typeof req.flags.root === 'string' ? req.flags.root : undefined;
        const out = await this.driver(t.guest).snapshot(root);
        did(t.tab.tabId, 'read the page');
        return ok(out);
      }
      case 'click': {
        const ref = req.args[0];
        if (!ref) return fail('usage: d0 browser click <ref>');
        const t = await target();
        if ('code' in t) return t;
        return lendKeyboard(async (giveBack) => {
          const d = this.driver(t.guest);
          const rect = await d.box(ref);
          did(t.tab.tabId, `clicked ${d.label(ref)}`, rect);
          return ok(await d.click(ref, giveBack));
        });
      }
      case 'fill': {
        const [ref, ...rest] = req.args;
        if (!ref || rest.length === 0)
          return fail("usage: d0 browser fill <ref> <text>  ('' clears)");
        const t = await target();
        if ('code' in t) return t;
        const d = this.driver(t.guest);
        const out = await d.fill(ref, rest.join(' '));
        did(t.tab.tabId, `typed in ${d.label(ref)}`, await d.box(ref).catch(() => undefined));
        return ok(out);
      }
      case 'screenshot': {
        const t = await target();
        if ('code' in t) return t;
        await settled(t.guest);
        const ref = req.args[0];
        const shot = shotOptions(req.flags);
        if (typeof shot === 'string') return fail(shot);
        if (ref && shotOffscreen(shot))
          return fail('an element screenshot takes no --full, --width, --height or --scale');
        if (shotOffscreen(shot)) {
          if (!this.deps.offscreenShot) return fail('this build takes pane-sized screenshots only');
          const guest = t.guest;
          const url = guest.getURL();
          // Unset sizes are the tab's own (the emulated device's while one is on).
          const view = await this.driver(guest)
            .viewport()
            .catch(() => ({ width: 0, height: 0 }));
          const clamp = (n: number, r: { min: number; max: number }, fallback: number): number =>
            n > 0 ? Math.min(r.max, Math.max(r.min, n)) : fallback;
          const scale = shot.scale ?? SHOT_DEFAULT_SCALE;
          const taken = await this.deps.offscreenShot({
            url,
            width: shot.width ?? clamp(view.width, SHOT_WIDTH, 1280),
            height: shot.height ?? clamp(view.height, SHOT_HEIGHT, 800),
            scale,
            full: shot.full,
          });
          const file = await save(taken.png);
          did(t.tab.tabId, 'took a screenshot');
          return ok(
            `${file ? `${file}\n` : ''}${taken.width}×${taken.height} at ${scale}x of ${stripUrl(url) || url}${shot.full ? ' (whole page)' : ''}` +
              "\nrendered off screen from the tab's address: a fresh load, without what was typed or opened in the tab" +
              (taken.cut
                ? `\nthe page is taller than ${SHOT_MAX_PIXELS} px: cut at the bottom`
                : ''),
          );
        }
        let rect: Electron.Rectangle | undefined;
        if (ref) {
          const b = await this.driver(t.guest).box(ref);
          const z = this.deps.zoomOf(t.guest.id);
          const pad = 8;
          rect = {
            x: Math.max(0, Math.floor((b.x - pad) * z)),
            y: Math.max(0, Math.floor((b.y - pad) * z)),
            width: Math.max(1, Math.ceil((b.width + pad * 2) * z)),
            height: Math.max(1, Math.ceil((b.height + pad * 2) * z)),
          };
        }
        const image = await t.guest.capturePage(rect);
        if (image.isEmpty()) return fail('the tab showed nothing to capture - is it on screen?');
        const file = await save(image.toPNG());
        const { width, height } = image.getSize();
        did(t.tab.tabId, 'took a screenshot');
        return ok(
          `${file ? `${file}\n` : ''}${width}×${height} of ${stripUrl(t.guest.getURL()) || t.guest.getURL()}${ref ? ` (${ref})` : ''}`,
        );
      }
      case 'console': {
        const t = await target();
        if ('code' in t) return t;
        const all = this.deps.consoleOf(t.guest.id);
        const since = req.flags['since-last'] === true ? (st.consoleSeen.get(t.guest.id) ?? 0) : 0;
        let lines = all.filter((l) => l.seq > since);
        if (req.flags.errors === true) lines = lines.filter((l) => l.level === 'error');
        if (all.length) st.consoleSeen.set(t.guest.id, all[all.length - 1].seq);
        did(t.tab.tabId, 'read the console');
        if (lines.length === 0)
          return ok(req.flags.errors === true ? 'no errors' : 'no console output');
        return ok(
          lines
            .slice(-50)
            .map(
              (l) =>
                `${l.level.padEnd(7)} ${redactSecrets(l.message).slice(0, 400)}${l.source ? `  (${l.source})` : ''}`,
            )
            .join('\n'),
        );
      }
      case 'network': {
        const t = await target();
        if ('code' in t) return t;
        const d = this.driver(t.guest);
        // Recording starts with the agent's first command on the tab.
        await d.ready();
        const since = req.flags['since-last'] === true ? (st.netSeen.get(t.guest.id) ?? 0) : 0;
        const failedOnly = req.flags.failed === true;
        const all = req.flags.all === true;
        const bad = (e: NetEntry): boolean => !!e.failed || (e.status ?? 0) >= 400;
        let lines = d.network.filter((e) => e.seq > since);
        if (failedOnly) lines = lines.filter(bad);
        else if (!all)
          lines = lines.filter(
            (e) =>
              bad(e) || ['document', 'xhr', 'fetch', 'eventsource', 'websocket'].includes(e.type),
          );
        if (d.network.length) st.netSeen.set(t.guest.id, d.network[d.network.length - 1].seq);
        did(t.tab.tabId, 'read the network');
        if (lines.length === 0)
          return ok(
            d.network.length === 0
              ? 'no requests recorded yet - recording started with your first command on this tab; `d0 browser reload` to see a page load'
              : failedOnly
                ? 'no failed requests'
                : 'no new requests',
          );
        const origin = originOf(t.guest.getURL());
        return ok(
          lines
            .slice(-80)
            .map((e) => {
              const where = redactSecrets(
                origin && e.url.startsWith(origin) ? e.url.slice(origin.length) || '/' : e.url,
              );
              const head = `${e.method.padEnd(6)} ${e.failed ? 'ERR' : String(e.status ?? '...')} ${where}${e.ms !== undefined ? `  ${e.ms}ms` : ''}  ${e.type}`;
              const tail = e.failed
                ? `\n       ${e.failed}`
                : e.body
                  ? `\n       ${redactSecrets(e.body).replace(/\s+/g, ' ').slice(0, 300)}`
                  : '';
              return head + tail;
            })
            .join('\n'),
        );
      }
      case 'wait': {
        const t = await target();
        if ('code' in t) return t;
        const str = (k: string): string | undefined =>
          typeof req.flags[k] === 'string' ? (req.flags[k] as string) : undefined;
        const secs = Math.min(40, Math.max(1, Number(str('timeout') ?? 10) || 10));
        return ok(
          await this.driver(t.guest).wait({
            url: str('url'),
            text: str('text'),
            gone: str('gone'),
            timeoutMs: secs * 1000,
          }),
        );
      }
      case 'press': {
        const key = req.args[0];
        if (!key)
          return fail('usage: d0 browser press <key>  (Enter, Escape, ArrowDown, Control+a …)');
        const t = await target();
        if ('code' in t) return t;
        return lendKeyboard(async (giveBack) => {
          const out = await this.driver(t.guest).press(key, giveBack);
          did(t.tab.tabId, `pressed ${key}`);
          return ok(out);
        }, t.tab.tabId);
      }
      case 'select': {
        const [ref, ...rest] = req.args;
        if (!ref || rest.length === 0)
          return fail('usage: d0 browser select <ref> <option value or text>');
        const t = await target();
        if ('code' in t) return t;
        const d = this.driver(t.guest);
        const out = await d.select(ref, rest.join(' '));
        did(t.tab.tabId, `chose in ${d.label(ref)}`, await d.box(ref).catch(() => undefined));
        return ok(out);
      }
      case 'check':
      case 'uncheck': {
        const ref = req.args[0];
        if (!ref) return fail(`usage: d0 browser ${req.cmd} <ref>`);
        const t = await target();
        if ('code' in t) return t;
        const d = this.driver(t.guest);
        return lendKeyboard(async (giveBack) => {
          const out = await d.check(ref, req.cmd === 'check', giveBack);
          did(t.tab.tabId, `${req.cmd}ed ${d.label(ref)}`, await d.box(ref).catch(() => undefined));
          return ok(out);
        });
      }
      case 'scroll': {
        const t = await target();
        if ('code' in t) return t;
        const what = req.args[0] ?? (req.flags.up === true ? 'up' : 'down');
        const out = await this.driver(t.guest).scroll(what);
        did(t.tab.tabId, `scrolled ${what === 'up' || what === 'down' ? what : 'to an element'}`);
        return ok(out);
      }
      case 'device': {
        const name = req.args.join(' ');
        if (!name)
          return fail(
            'usage: d0 browser device <name | off>  (iPhone 15, Pixel 8, iPad, Laptop …)',
          );
        const t = await target();
        if ('code' in t) return t;
        const r = await this.deps.ask<{ label: string } | { error: string } | null>(win, 'device', {
          ptyId,
          tabId: t.tab.tabId,
          name,
        });
        if (!r || 'error' in r) return fail(r?.error ?? 'the window did not answer');
        await new Promise((res) => setTimeout(res, 400));
        did(
          t.tab.tabId,
          r.label === 'Responsive' ? 'turned the device off' : `switched to ${r.label}`,
        );
        return ok(
          r.label === 'Responsive' ? 'device off - the page fills the pane' : `device ${r.label}`,
        );
      }
      case 'eval': {
        const code = req.args.join(' ');
        if (!code) return fail('usage: d0 browser eval <javascript>');
        if (!listed.policy?.eval)
          return fail(
            "eval is off for this session's project - the user can allow it in double0 Settings › Browser",
            2,
          );
        const t = await target();
        if ('code' in t) return t;
        const out = await this.driver(t.guest).evalInPage(code);
        did(t.tab.tabId, 'ran JavaScript in the page');
        return ok(out);
      }
      default:
        return fail(`unknown command ${req.cmd} - see \`d0 browser --help\``);
    }
  }
}

/** `localhost:5173/checkout` - a URL as the strip shows it. */
function hostPath(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'd0-preview:'
      ? decodeURIComponent(u.pathname.slice(1))
      : `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url;
  }
}

/**
 * Whether a page is the relaying host's own:
 * a blank tab, one of that host's forwards here, or a
 * `d0-preview:` of that host's files.
 */
function hostOwnsPage(r: RelayContext, url: string): boolean {
  if (!url || url === 'about:blank') return true;
  if (/^d0-preview:/i.test(url)) return r.previewOnHost?.(url) ?? false;
  const loop = loopbackTarget(url);
  return loop !== null && r.isForward(loop.port);
}

/** What a tab permission is kept against: the page's origin (a preview's token). */
function pageOrigin(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:'
      ? u.origin
      : `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
}

/** `github.com`, `localhost:5173` - a page as the confirm names it. */
function pageHost(url: string): string {
  try {
    const u = new URL(url);
    return u.host || u.protocol.replace(/:$/, '');
  } catch {
    return url;
  }
}

function originOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
}

function short(tabId: string): string {
  return tabId.slice(0, 8);
}
