/**
 * Dev-server URL detection over a terminal's raw output.
 *
 *
 * Dev servers announce themselves with a line like `➜  Local:
 * http://localhost:5173/` or `ready - started server on 0.0.0.0:3000, url:
 * http://localhost:3000`. This module watches every chunk a pty prints and
 * reports the first loopback URL per origin, once, so the renderer can offer
 * an "Open preview" chip on that terminal.
 *
 * Chunks are raw: SGR colour codes sit inside the URL (`http://localhost:\x1b[1m5173\x1b[22m/`)
 * and a chunk can end mid-URL, so each pty keeps a short ANSI-stripped tail
 * that the next chunk is appended to. The zsh integration's `done` mark
 * (OSC 6791) means the program in the foreground ended - its servers are gone.
 *
 * Pure (no Electron), owned by `terminal.ts`.
 */

/** How much stripped output each pty keeps between chunks. */
const TAIL_CHARS = 512;

// CSI (colours, cursor moves), OSC (titles, our marks, hyperlinks) and the
// lone two-byte escapes. OSC ends at BEL or ST.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

// eslint-disable-next-line no-control-regex
const DONE_MARK = /\x1b\]6791;done[;\x07]/;

/**
 * A loopback http(s) URL. The host alternatives are the ones dev servers
 * print; `[::1]` and `*.localhost` included. The path stops at whitespace or
 * a quote / bracket a log line might wrap it in.
 */
const URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost)(?::\d{1,5})?(?:\/[^\s"'<>()[\]{}`]*)?/gi;

export type ServerEvent =
  | { type: 'found'; url: string }
  /** Every server the pty announced is gone (its program ended). */
  | { type: 'cleared' };

/**
 * Normalise a matched URL for display and opening: `0.0.0.0` and `[::]` mean
 * "every interface" and are not browsable on every OS, so they become
 * `localhost`; trailing punctuation a sentence put there is dropped; a bare
 * origin keeps no trailing slash.
 */
export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.replace(/[.,;:!?]+$/, '');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost';
  const port = url.port ? Number(url.port) : null;
  if (port !== null && (port < 1 || port > 65535)) return null;
  const path = url.pathname === '/' ? '' : url.pathname;
  return `${url.protocol}//${url.host}${path}${url.search}`;
}

/** The origin a server is deduplicated by (`http://localhost:5173`). */
export function serverOrigin(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
}

type PtyState = {
  tail: string;
  origins: Set<string>;
  urls: string[];
  /** An escape sequence cut off at the end of the last chunk, raw. */
  escape: string;
};

// An escape sequence still open at the end of a chunk (its end comes next).
// eslint-disable-next-line no-control-regex
const OPEN_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|)$/;

export class ServerDetector {
  private readonly ptys = new Map<string, PtyState>();

  /** Feed one raw output chunk; returns what changed (usually nothing). */
  feed(id: string, chunk: string): ServerEvent[] {
    const events: ServerEvent[] = [];
    let state = this.ptys.get(id);
    if (!state) {
      state = { tail: '', origins: new Set(), urls: [], escape: '' };
      this.ptys.set(id, state);
    }
    // The done mark can sit anywhere in the chunk; output after it belongs to
    // the next program, so split there.
    // A sequence the previous chunk ended inside belongs to this one.
    let rest = state.escape + chunk;
    state.escape = '';
    for (;;) {
      const done = DONE_MARK.exec(rest);
      this.scan(state, done ? rest.slice(0, done.index) : rest, events);
      if (!done) break;
      rest = rest.slice(done.index + done[0].length);
      if (state.urls.length > 0) events.push({ type: 'cleared' });
      state.tail = '';
      state.origins.clear();
      state.urls = [];
    }
    return events;
  }

  /** Whether any output of this pty went through `feed` yet. */
  seen(id: string): boolean {
    return this.ptys.has(id);
  }

  /** The URLs a pty has announced and not lost since, oldest first. */
  urls(id: string): string[] {
    return [...(this.ptys.get(id)?.urls ?? [])];
  }

  forget(id: string): void {
    this.ptys.delete(id);
  }

  private scan(s: PtyState, raw: string, events: ServerEvent[]): void {
    // Hold back an escape the chunk ends inside, or its parameters would be
    // read as text (`http://localhost:\x1b[1` + `m5173`) (review, 2026-10-06).
    const open = OPEN_ESCAPE.exec(raw);
    const part = open ? raw.slice(0, open.index) : raw;
    if (open) s.escape = open[0];
    if (part.length === 0) return;
    const text = s.tail + part.replace(ANSI, '');
    for (const m of text.matchAll(URL_RE)) {
      // A URL at the very end may still be growing (`http://localhost:51`,
      // then `73/` next chunk): only take matches a delimiter closes.
      // `http://localhost:` at the end is a port still to come, too.
      const end = (m.index ?? 0) + m[0].length;
      if (end >= text.length || /^:\d*$/.test(text.slice(end))) continue;
      const url = normalizeServerUrl(m[0]);
      if (!url) continue;
      const origin = serverOrigin(url);
      // Already reported - also what stops the kept tail from re-matching.
      if (s.origins.has(origin)) continue;
      s.origins.add(origin);
      s.urls.push(url);
      events.push({ type: 'found', url });
    }
    s.tail = text.slice(-TAIL_CHARS);
  }
}
