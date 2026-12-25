import type { DeviceLogEntryWire } from '../../preload/devices';

/**
 * The log panel's list, pure:
 * filtered by level and text, crashes pinned on top, capped to what a list
 * can show.
 */

export type LogFilter = { level: 'all' | 'warn' | 'error'; query: string };

const RANK = { debug: 0, info: 1, warn: 2, error: 3, fault: 4 } as const;
/** Rows a panel keeps; older ones drop off the top. */
export const PANEL_CAP = 3_000;

export function filterEntries(
  entries: readonly DeviceLogEntryWire[],
  filter: LogFilter,
): { crashes: DeviceLogEntryWire[]; rows: DeviceLogEntryWire[] } {
  const min = filter.level === 'all' ? 0 : RANK[filter.level];
  const q = filter.query.trim().toLowerCase();
  const match = (e: DeviceLogEntryWire): boolean =>
    RANK[e.level] >= min &&
    (!q || e.text.toLowerCase().includes(q) || (e.tag?.toLowerCase().includes(q) ?? false));
  const rows = entries.filter((e) => e.source !== 'crash' && match(e));
  return {
    crashes: entries.filter((e) => e.source === 'crash' && match(e)),
    rows: rows.length > PANEL_CAP ? rows.slice(-PANEL_CAP) : rows,
  };
}

/** Append a batch, keeping the newest `cap` (dedup by seq: a reload re-reads the ring). */
export function appendEntries(
  current: readonly DeviceLogEntryWire[],
  batch: readonly DeviceLogEntryWire[],
  cap = PANEL_CAP * 2,
): DeviceLogEntryWire[] {
  const last = current.length ? current[current.length - 1].seq : 0;
  const fresh = batch.filter((e) => e.seq > last);
  if (!fresh.length) return current as DeviceLogEntryWire[];
  const next = [...current, ...fresh];
  return next.length > cap ? next.slice(-cap) : next;
}

/** "16:43:41.281". */
export function timeOf(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
