import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * A small append-only log for the updater - the one artifact that explains a
 * field report like "it never told me about the update" or "download failed":
 * every check (trigger, outcome), every state transition, download progress at
 * 10 % steps, checksum mismatches, and electron-updater's own internal lines
 * (feed URL resolution, yml parsing, and the signature verification that
 * would run if `downloadUpdate()` were ever used), which are otherwise
 * swallowed. Lives at
 * `<logs>/updater.log` (macOS: ~/Library/Logs/double0/updater.log); rotates
 * once to `updater.log.1` past `maxBytes`. Pure node so it is unit-tested
 * without Electron; writes are synchronous and rare, and any I/O failure is
 * swallowed - logging must never break the updater.
 */

export type UpdaterLog = {
  info: (event: string, data?: Record<string, unknown>) => void;
  error: (event: string, err: unknown, data?: Record<string, unknown>) => void;
  /** Adapter for `autoUpdater.logger` (electron-updater's Logger interface). */
  electronUpdaterLogger: {
    info: (message?: unknown) => void;
    warn: (message?: unknown) => void;
    error: (message?: unknown) => void;
    debug: (message: string) => void;
  };
  readonly path: string;
};

const DEFAULT_MAX_BYTES = 512 * 1024;

/** Serialize an error for the log without dumping the whole object graph. */
export function describeErrorForLog(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const out: Record<string, unknown> = { name: err.name, message: err.message };
    const code = (err as NodeJS.ErrnoException).code;
    if (code) out.code = code;
    if (err.stack) out.stack = err.stack.split('\n').slice(0, 6).join(' | ');
    return out;
  }
  return { value: String(err) };
}

/** One log line: ISO time, level, event, compact JSON of the data (if any). */
export function formatLogLine(
  level: 'info' | 'warn' | 'error' | 'debug',
  event: string,
  data: Record<string, unknown> | undefined,
  now: Date = new Date(),
): string {
  let payload = '';
  if (data && Object.keys(data).length > 0) {
    try {
      payload = ` ${JSON.stringify(data)}`;
    } catch {
      payload = ' {"unserializable":true}';
    }
  }
  return `${now.toISOString()} ${level.padEnd(5)} ${event}${payload}\n`;
}

export function createUpdaterLog(
  path: string,
  opts: { maxBytes?: number; now?: () => Date } = {},
): UpdaterLog {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const now = opts.now ?? (() => new Date());
  let dirReady = false;

  const write = (line: string): void => {
    try {
      if (!dirReady) {
        mkdirSync(dirname(path), { recursive: true });
        dirReady = true;
      }
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        size = 0;
      }
      if (size + line.length > maxBytes) {
        try {
          renameSync(path, `${path}.1`);
        } catch {
          // Can't rotate - keep appending; better a long log than none.
        }
      }
      appendFileSync(path, line);
    } catch {
      // Logging is best-effort.
    }
  };

  const info = (event: string, data?: Record<string, unknown>): void =>
    write(formatLogLine('info', event, data, now()));
  const error = (event: string, err: unknown, data?: Record<string, unknown>): void =>
    write(formatLogLine('error', event, { ...data, err: describeErrorForLog(err) }, now()));

  // electron-updater hands over preformatted strings (sometimes objects);
  // keep them verbatim under one event so they are easy to grep.
  const asText = (m: unknown): string =>
    typeof m === 'string' ? m : m instanceof Error ? m.message : JSON.stringify(m);
  const electronUpdaterLogger: UpdaterLog['electronUpdaterLogger'] = {
    info: (m) => write(formatLogLine('info', 'electron-updater', { message: asText(m) }, now())),
    warn: (m) => write(formatLogLine('warn', 'electron-updater', { message: asText(m) }, now())),
    error: (m) => write(formatLogLine('error', 'electron-updater', { message: asText(m) }, now())),
    debug: (m) => write(formatLogLine('debug', 'electron-updater', { message: m }, now())),
  };

  return { info, error, electronUpdaterLogger, path };
}
