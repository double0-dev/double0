/**
 * The end of a failed CI job's log, for "Fix with agent".
 * The pure half reads a raw log into
 * what an agent can use: terminal escapes, GitHub's per-line timestamps and
 * GitLab's section markers gone, token-shaped text masked - a CI masks only
 * the secrets it knows about - and the window around the last error kept.
 * The fetch half keeps only the log's tail in memory and follows GitHub's
 * redirect to its log store without the token.
 */

/** Bytes of a log kept while reading (the end matters). */
export const READ_TAIL_BYTES = 2 * 1024 * 1024;
/** Characters an agent gets. */
export const LOG_MAX = 12 * 1024;
const BEFORE_ERROR = 80;
const AFTER_ERROR = 40;
const TAIL_LINES = 120;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]/g;
const GITHUB_STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
const GITLAB_SECTION = /section_(?:start|end):\d+:[\w.-]+(?:\[[^\]]*\])?/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/** One readable line per log line: a `\r`-rewritten progress line keeps its last state. */
export function cleanLog(raw: string): string[] {
  const lines = raw
    .replace(ANSI, '')
    .replace(GITLAB_SECTION, '')
    .split('\n')
    .map((line) => {
      const last =
        line
          .split('\r')
          .filter((part) => part.trim())
          .at(-1) ?? '';
      return last.replace(GITHUB_STAMP, '').replace(CONTROL, '').trimEnd();
    })
    .filter((line, i, all) => line || (i > 0 && all[i - 1]));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines;
}

const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key]'],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b/g, '[token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[token]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[token]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[token]'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[token]'],
  [/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '$1 [token]'],
  [
    /((?:password|passwd|secret|api[_-]?key|access[_-]?key|token)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    '$1[masked]',
  ],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1[masked]@'],
];

/** Token-shaped text replaced - a log may print what the CI did not know to mask. */
export function maskSecrets(text: string): string {
  return SECRETS.reduce((out, [re, to]) => out.replace(re, to), text);
}

const ERROR_LINE =
  /(?:^|\W)(?:error|failed|failure|fatal|exception|traceback|panic|assertion|✗|✖|×)(?:\W|$)|exit code [1-9]|exited with code [1-9]/i;

/**
 * The lines an agent gets: around the LAST error-looking line (the cause is
 * usually just above it), else the end of the log - masked, capped.
 */
export function logForAgent(raw: string): { log: string; truncated: boolean } {
  const lines = cleanLog(raw);
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (ERROR_LINE.test(lines[i])) {
      last = i;
      break;
    }
  }
  const from =
    last >= 0 ? Math.max(0, last - BEFORE_ERROR) : Math.max(0, lines.length - TAIL_LINES);
  const to = last >= 0 ? Math.min(lines.length, last + AFTER_ERROR + 1) : lines.length;
  let log = maskSecrets(lines.slice(from, to).join('\n'));
  let truncated = from > 0 || to < lines.length;
  if (log.length > LOG_MAX) {
    log = log.slice(log.length - LOG_MAX);
    log = log.slice(log.indexOf('\n') + 1);
    truncated = true;
  }
  return { log, truncated };
}

/** A job id this provider issues: GitHub's number, GitLab's `Ci::Build` GID (or its number). */
export function jobNumber(provider: 'github' | 'gitlab', id: unknown): string | null {
  if (typeof id !== 'string') return null;
  if (/^\d{1,20}$/.test(id)) return id;
  if (provider === 'gitlab') {
    const m = /^gid:\/\/gitlab\/Ci::Build\/(\d{1,20})$/.exec(id);
    return m ? m[1] : null;
  }
  return null;
}

/** Read a body keeping only its last `max` bytes. */
export async function readTail(res: Response, max = READ_TAIL_BYTES): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    while (size - (chunks[0]?.byteLength ?? 0) >= max && chunks.length > 1) {
      size -= chunks.shift()!.byteLength;
    }
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all.subarray(Math.max(0, size - max)));
}

type Fetched = { log: string; truncated: boolean } | { error: string; status?: number };

/**
 * The job's log through the connected account. GitHub answers with a
 * redirect to a short-lived link on its log store: followed once, https only,
 * WITHOUT the token - the token is for the API host alone.
 */
export async function fetchJobLog(opts: {
  provider: 'github' | 'gitlab';
  token: string;
  /** GitHub's API base / GitLab's web base. */
  base: string;
  projectRef: string;
  job: string;
  fetchImpl?: typeof fetch;
}): Promise<Fetched> {
  const f = opts.fetchImpl ?? fetch;
  const headers = { Authorization: `Bearer ${opts.token}`, 'User-Agent': 'double0-desktop' };
  const signal = AbortSignal.timeout(30_000);
  try {
    let res: Response;
    if (opts.provider === 'github') {
      const [owner, repo] = opts.projectRef.split('/').map(encodeURIComponent);
      res = await f(`${opts.base}/repos/${owner}/${repo}/actions/jobs/${opts.job}/logs`, {
        headers: { ...headers, Accept: 'application/vnd.github+json' },
        redirect: 'manual',
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const to = res.headers.get('location');
        if (!to || !/^https:\/\//i.test(to))
          return { error: 'GitHub sent the log somewhere unexpected.' };
        res = await f(to, {
          headers: { 'User-Agent': 'double0-desktop' },
          redirect: 'error',
          signal,
        });
      }
    } else {
      res = await f(
        `${opts.base}/api/v4/projects/${encodeURIComponent(opts.projectRef)}/jobs/${opts.job}/trace`,
        { headers, signal },
      );
    }
    if (res.status === 404 || res.status === 410) {
      return {
        error: 'The log is not available any more (expired or deleted).',
        status: res.status,
      };
    }
    if (!res.ok)
      return { error: `The provider refused the log (HTTP ${res.status}).`, status: res.status };
    return logForAgent(await readTail(res));
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { error: 'The provider did not send the log in time.' };
    }
    return { error: err instanceof Error ? err.message : 'Could not read the log.' };
  }
}
