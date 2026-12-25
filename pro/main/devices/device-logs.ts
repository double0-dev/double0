import type { LogEntry, LogLevel } from './device-backend';

/**
 * One device's log ring, shared by the tab's log panel and `d0 device logs`.
 * Bounded by entries and by
 * bytes; every entry gets a sequence number so a reader can ask "what came
 * since" without timestamps (a device clock may differ from this one).
 */

export const RING_ENTRIES = 5_000;
export const RING_BYTES = 2 * 1024 * 1024;
/** One entry's text is cut past this (a giant JSON dump in one log call). */
export const ENTRY_TEXT_CAP = 16 * 1024;

export type RingEntry = LogEntry & { seq: number };

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3, fault: 4 };

export class LogRing {
  private entries: RingEntry[] = [];
  private bytes = 0;
  private nextSeq = 1;
  private readonly listeners = new Set<(e: RingEntry) => void>();

  constructor(
    private readonly maxEntries = RING_ENTRIES,
    private readonly maxBytes = RING_BYTES,
  ) {}

  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  push(entry: LogEntry): RingEntry {
    const text =
      entry.text.length > ENTRY_TEXT_CAP
        ? `${entry.text.slice(0, ENTRY_TEXT_CAP)}… (${entry.text.length - ENTRY_TEXT_CAP} more characters)`
        : entry.text;
    const e: RingEntry = { ...entry, text, seq: this.nextSeq++ };
    this.entries.push(e);
    this.bytes += e.text.length;
    while (this.entries.length > this.maxEntries || this.bytes > this.maxBytes) {
      const old = this.entries.shift();
      if (!old) break;
      this.bytes -= old.text.length;
    }
    for (const l of this.listeners) l(e);
    return e;
  }

  clear(): void {
    this.entries = [];
    this.bytes = 0;
  }

  subscribe(f: (e: RingEntry) => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /** Entries after `sinceSeq`, at or above `level`, matching `grep`, newest `limit`. */
  read(
    opts: {
      sinceSeq?: number;
      sinceTs?: number;
      level?: LogLevel;
      grep?: RegExp;
      crashesOnly?: boolean;
      limit?: number;
    } = {},
  ): RingEntry[] {
    const min = opts.level ? RANK[opts.level] : 0;
    const out = this.entries.filter(
      (e) =>
        (opts.sinceSeq === undefined || e.seq > opts.sinceSeq) &&
        (opts.sinceTs === undefined || e.ts >= opts.sinceTs) &&
        RANK[e.level] >= min &&
        (!opts.crashesOnly || e.source === 'crash') &&
        (!opts.grep || opts.grep.test(e.text) || (!!e.tag && opts.grep.test(e.tag))),
    );
    if (opts.limit === undefined) return out;
    if (opts.limit <= 0) return [];
    return out.length > opts.limit ? out.slice(-opts.limit) : out;
  }

  /** Errors, faults and crashes after `sinceSeq` - what an agent's action is answered with. */
  errorsSince(sinceSeq: number, limit = 20): RingEntry[] {
    return this.read({ sinceSeq, level: 'error', limit });
  }
}

/** A level name from the user or an agent, or null. */
export function parseLevel(raw: unknown): LogLevel | null {
  if (typeof raw !== 'string') return null;
  const v = raw.toLowerCase();
  if (v === 'warning') return 'warn';
  return Object.hasOwn(RANK, v) ? (v as LogLevel) : null;
}

/** One entry as a line: "16:43:41.281 E tag: text". */
export function formatEntry(e: LogEntry): string {
  const d = new Date(e.ts);
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  const lvl = { debug: 'D', info: 'I', warn: 'W', error: 'E', fault: 'F' }[e.level];
  return `${time} ${lvl}${e.source === 'crash' ? ' CRASH' : ''} ${e.tag ? `${e.tag}: ` : ''}${e.text}`;
}
