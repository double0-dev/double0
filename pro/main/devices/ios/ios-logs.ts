import type { LogEntry, LogLevel } from '../device-backend';

/**
 * The iOS simulator's logs, pure:
 * one line of `simctl spawn <udid> log stream --style ndjson`, and a
 * crash report (`.ips`: a one-line JSON header, then the report as JSON).
 */

const LEVELS: Record<string, LogLevel> = {
  Debug: 'debug',
  Info: 'info',
  Default: 'info',
  Error: 'error',
  Fault: 'fault',
};

/** One ndjson line of the unified log, or null (the "Filtering…" banner, a non-log event). */
export function parseLogStreamLine(line: string): LogEntry | null {
  const t = line.trim();
  if (!t.startsWith('{')) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (o.eventType !== 'logEvent' || typeof o.eventMessage !== 'string') return null;
  const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp.replace(' ', 'T')) : NaN;
  const subsystem = typeof o.subsystem === 'string' && o.subsystem ? o.subsystem : '';
  const category = typeof o.category === 'string' && o.category ? o.category : '';
  const level = LEVELS[String(o.messageType)] ?? 'info';
  return {
    ts: Number.isFinite(ts) ? ts : Date.now(),
    // Apple's own frameworks log errors inside every app's process (a launch
    // printed a dozen IOHID / game controller plugin "errors", 2026-12-01):
    // read as the app's, they buried its real ones under every `d0 device`
    // answer. They stay in the log, as info; a crash comes from its report.
    level:
      subsystem.startsWith('com.apple.') && (level === 'error' || level === 'fault')
        ? 'info'
        : level,
    source: 'system',
    tag: subsystem ? (category ? `${subsystem}:${category}` : subsystem) : undefined,
    text: o.eventMessage,
  };
}

export type CrashReport = {
  bundleId: string | null;
  app: string | null;
  ts: number;
  /** "EXC_BAD_ACCESS (SIGSEGV)", "EXC_CRASH (SIGABRT)". */
  exception: string;
  /** The reason Swift / an assertion gave, when the report carries one. */
  reason?: string;
  /** The crashed thread's frames, newest first: "App: ViewModel.load() (Model.swift:42)". */
  frames: string[];
};

/** Parse an `.ips` crash report, or null when it is not one. */
export function parseIps(text: string): CrashReport | null {
  const nl = text.indexOf('\n');
  if (nl < 0) return null;
  let head: Record<string, unknown>;
  let body: Record<string, unknown>;
  try {
    head = JSON.parse(text.slice(0, nl)) as Record<string, unknown>;
    body = JSON.parse(text.slice(nl + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const exc = (body.exception ?? {}) as Record<string, unknown>;
  const exception =
    [exc.type, exc.signal ? `(${String(exc.signal)})` : '']
      .filter((x) => typeof x === 'string' && x)
      .join(' ') || 'crash';
  const images = Array.isArray(body.usedImages)
    ? (body.usedImages as Record<string, unknown>[])
    : [];
  const threads = Array.isArray(body.threads) ? (body.threads as Record<string, unknown>[]) : [];
  const crashed =
    threads.find((t) => t.triggered === true) ??
    (typeof body.faultingThread === 'number' ? threads[body.faultingThread] : undefined);
  const frames: string[] = [];
  for (const f of (Array.isArray(crashed?.frames) ? crashed.frames : []) as Record<
    string,
    unknown
  >[]) {
    const image =
      typeof f.imageIndex === 'number' ? (images[f.imageIndex]?.name as string | undefined) : '';
    const symbol = typeof f.symbol === 'string' ? f.symbol : '???';
    const where =
      typeof f.sourceFile === 'string'
        ? ` (${f.sourceFile}${typeof f.sourceLine === 'number' ? `:${f.sourceLine}` : ''})`
        : '';
    frames.push(`${image ? `${image}: ` : ''}${symbol}${where}`);
    if (frames.length >= 40) break;
  }
  const asi = body.asi as Record<string, unknown> | undefined;
  const reasons = asi
    ? Object.values(asi)
        .flat()
        .filter((x) => typeof x === 'string')
    : [];
  const tsRaw = typeof head.timestamp === 'string' ? head.timestamp : '';
  const ts = Date.parse(tsRaw.replace(' ', 'T').replace(/ ([+-]\d{4})$/, '$1'));
  return {
    bundleId: typeof head.bundleID === 'string' ? head.bundleID : null,
    app: typeof head.app_name === 'string' ? head.app_name : null,
    ts: Number.isFinite(ts) ? ts : Date.now(),
    exception,
    reason: (reasons[0] as string | undefined) ?? undefined,
    frames,
  };
}

/** A crash report as one log entry. */
export function crashEntry(report: CrashReport): LogEntry {
  const lines = [
    `${report.app ?? 'The app'} crashed: ${report.exception}`,
    ...(report.reason ? [report.reason] : []),
    ...report.frames.map((f) => `  ${f}`),
  ];
  return {
    ts: report.ts,
    level: 'fault',
    source: 'crash',
    tag: report.bundleId ?? undefined,
    text: lines.join('\n'),
  };
}
