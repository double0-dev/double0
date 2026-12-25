/**
 * What `d0 tab output` reads:
 * the text a tab opened through `d0 tab new` printed, kept per tab in a ring
 * (256 KiB, escapes stripped), fed from every routed chunk of that terminal
 * (terminal.ts › addTerminalTap). Only those tabs have a ring, and only the
 * session that opened one may read it: no other terminal is readable through
 * `d0`. A tab whose shell is gone keeps its text (what the command printed
 * before it ended is the point) until newer rings push it out. Pure.
 */

/* eslint-disable no-control-regex -- the escapes are what it strips */
/**
 * CSI; the string sequences - OSC, DCS, SOS, PM, APC - up to BEL or ST;
 * a character set's designation (`ESC ( B`); keypad and cursor-save
 * escapes (`ESC =`, `ESC 7`); any other two-byte escape.
 */
const ANSI =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()*+][ -/]*[0-~]|\x1b[=>78]|\x1b[@-Z\\-_]/g;
/**
 * An escape cut off at the end of a chunk: kept for the next one (a string
 * sequence's ST may be split after its ESC).
 */
const OPEN_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*\x1b?|[()*+][ -/]*|)$/;
/** Control characters other than newline and tab. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;
/* eslint-enable no-control-regex */

/**
 * The longest escape kept across chunks: a program that opens a string
 * sequence and never ends it would otherwise grow the carry without bound
 * (157 MB, reproduced). Past it the ESC is dropped and the rest read as text.
 */
export const CARRY_MAX_CHARS = 4096;

type Ring = {
  sessionId: string;
  /** Finished lines and the current one, joined; at most `cap` characters. */
  text: string;
  /** The start of the line being written (a lone `\r` rewinds to it). */
  lineStart: number;
  /** An escape sequence split across chunks. */
  carry: string;
  /** When the tab was opened. */
  at: number;
  /** Its shell ended (or the tab closed). */
  gone: boolean;
  /** Main routed the terminal at least once. */
  seen: boolean;
};

export type TabRings = {
  /** A tab `d0 tab new` opened for `sessionId`: its output is kept from now on. */
  open: (ptyId: string, sessionId: string) => void;
  /** The tab could not be opened after all. */
  drop: (ptyId: string) => void;
  feed: (ptyId: string, data: string) => void;
  /** The terminal ended (an exit, or its tab closed). */
  gone: (ptyId: string) => void;
  /** Whether `ptyId` is a tab `sessionId` opened (its ring is readable by it). */
  owns: (sessionId: string, ptyId: string) => boolean;
  /** The ring ids of `sessionId`, oldest first. */
  ofSession: (sessionId: string) => string[];
  /**
   * The session's tabs still running: not gone, and either routed already or
   * opened within `graceMs` (a tab whose window never spawned it counts until then).
   */
  liveCount: (sessionId: string, routed: (ptyId: string) => boolean) => number;
  /** The last `lines` lines (at most `maxChars`), and whether the shell is gone. */
  read: (
    ptyId: string,
    lines: number,
    maxChars: number,
  ) => { text: string; gone: boolean; truncated: boolean } | null;
};

export function createTabRings(
  opts: {
    capChars?: number;
    /** Rings kept at most in all, and of one session (ended ones only ever go). */
    maxRings?: number;
    perSession?: number;
    graceMs?: number;
    now?: () => number;
  } = {},
): TabRings {
  const cap = opts.capChars ?? 256 * 1024;
  const maxRings = opts.maxRings ?? 64;
  const perSession = opts.perSession ?? 16;
  const grace = opts.graceMs ?? 30_000;
  const now = opts.now ?? Date.now;
  const rings = new Map<string, Ring>();

  /**
   * Ended rings go, oldest first: past `perSession` of a session's, then past
   * `maxRings` in all. A live ring never goes - its tab's output is what
   * `tab output` is for, and the live ones are capped where they are opened
   * (D0_CAPS.liveTabsPerSession).
   */
  const prune = (sessionId: string): void => {
    const ended = (of?: string) =>
      [...rings.entries()]
        .filter(([, r]) => r.gone && (of === undefined || r.sessionId === of))
        .sort(([, a], [, b]) => a.at - b.at);
    const mine = [...rings.values()].filter((r) => r.sessionId === sessionId).length;
    for (const [id] of ended(sessionId).slice(0, Math.max(0, mine - perSession))) rings.delete(id);
    for (const [id] of ended().slice(0, Math.max(0, rings.size - maxRings))) rings.delete(id);
  };

  const append = (r: Ring, raw: string): void => {
    let data = r.carry + raw;
    const open = OPEN_ESCAPE.exec(data);
    r.carry = '';
    if (open && open[0].length > CARRY_MAX_CHARS)
      data = data.slice(0, open.index) + open[0].slice(1);
    else if (open) {
      r.carry = open[0];
      data = data.slice(0, open.index);
    } else if (data.endsWith('\r')) {
      // `\r\n` split across chunks must not read as a redraw of the line.
      r.carry = '\r';
      data = data.slice(0, -1);
    }
    data = data.replace(ANSI, '').replace(/\r\n/g, '\n');
    for (const part of data.split(/(\n|\r)/)) {
      if (part === '\n') {
        r.text += '\n';
        r.lineStart = r.text.length;
      } else if (part === '\r') {
        // A progress line redrawn in place: only its last state is kept.
        r.text = r.text.slice(0, r.lineStart);
      } else if (part) r.text += part.replace(CONTROL, '');
    }
    if (r.text.length > cap) {
      const cut = r.text.length - cap;
      r.text = r.text.slice(cut);
      r.lineStart = Math.max(0, r.lineStart - cut);
    }
  };

  return {
    open(ptyId, sessionId) {
      rings.set(ptyId, {
        sessionId,
        text: '',
        lineStart: 0,
        carry: '',
        at: now(),
        gone: false,
        seen: false,
      });
      prune(sessionId);
    },
    drop(ptyId) {
      rings.delete(ptyId);
    },
    feed(ptyId, data) {
      const r = rings.get(ptyId);
      if (!r || r.gone) return;
      r.seen = true;
      append(r, data);
    },
    gone(ptyId) {
      const r = rings.get(ptyId);
      if (r) r.gone = true;
    },
    owns(sessionId, ptyId) {
      return rings.get(ptyId)?.sessionId === sessionId;
    },
    ofSession(sessionId) {
      return [...rings.entries()]
        .filter(([, r]) => r.sessionId === sessionId)
        .sort(([, a], [, b]) => a.at - b.at)
        .map(([id]) => id);
    },
    liveCount(sessionId, routed) {
      let n = 0;
      const t = now();
      for (const [id, r] of rings) {
        if (r.sessionId !== sessionId || r.gone) continue;
        if (routed(id)) {
          r.seen = true;
          n++;
        } else if (r.seen) {
          // Routed once and no more: its end was missed (a host away).
          r.gone = true;
        } else if (t - r.at < grace) n++;
      }
      return n;
    },
    read(ptyId, lines, maxChars) {
      const r = rings.get(ptyId);
      if (!r) return null;
      const all = r.text.replace(/\n$/, '').split('\n');
      let picked = all.slice(-Math.max(1, lines)).join('\n');
      let truncated = all.length > lines;
      if (picked.length > maxChars) {
        picked = picked.slice(picked.length - maxChars);
        truncated = true;
      }
      return { text: picked, gone: r.gone, truncated };
    },
  };
}
