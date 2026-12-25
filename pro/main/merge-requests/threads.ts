/**
 * A request's conversation - the pure
 * half: review threads (on lines of the diff) and general comments read into
 * one shape from each provider, and the checks on what the renderer sends.
 *
 * GitHub: GraphQL `reviewThreads` (REST has no resolved state) plus the
 * request's own comments. GitLab: REST `discussions`, system notes dropped.
 */

export type ThreadComment = {
  id: string;
  author: string;
  body: string;
  /** ISO timestamp. */
  createdAt: string;
};

export type RequestThread = {
  id: string;
  /** `review`: on lines of the diff (resolvable, repliable); `general`: on the request itself. */
  kind: 'review' | 'general';
  path: string | null;
  line: number | null;
  /** The first line of a multi-line thread. */
  startLine: number | null;
  resolved: boolean;
  /** The lines it was left on changed since. */
  outdated: boolean;
  /** The diff lines it was left on (GitHub gives them; GitLab's are cut from the diff). */
  hunk: string | null;
  /** GitLab: which side of the diff `line` counts on (a removed line is the old side). */
  side?: 'new' | 'old';
  comments: ThreadComment[];
};

export const BODY_MAX = 64 * 1024;
/** Lines of a quoted hunk kept - the end, where the comment sits. */
export const HUNK_LINES = 12;

/** The GraphQL query: threads and general comments, first pages (a request with more is rare). */
export const GITHUB_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line startLine originalLine
          comments(first: 50) { nodes { id body createdAt diffHunk author { login } } }
        }
      }
      comments(first: 100) { nodes { id body createdAt author { login } } }
    }
  }
}`;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nodes = (v: unknown): Record<string, unknown>[] =>
  Array.isArray((v as { nodes?: unknown } | null)?.nodes)
    ? ((v as { nodes: unknown[] }).nodes.filter((n) => n && typeof n === 'object') as Record<
        string,
        unknown
      >[])
    : [];

/**
 * The end of a hunk, where the comment sits. A cut hunk gets a header that
 * names where its kept lines start, so line numbers read off it stay right.
 */
export function tailHunk(hunk: string): string | null {
  const lines = hunk.replace(/\r\n?/g, '\n').trimEnd().split('\n');
  if (!lines.length || !lines[0]) return null;
  if (lines.length <= HUNK_LINES + 1) return lines.join('\n');
  const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(lines[0]);
  const body = lines.slice(1);
  const cut = body.length - HUNK_LINES;
  const kept = body.slice(cut);
  if (!h) return [lines[0], ...kept].join('\n');
  let oldNo = Number(h[1]);
  let newNo = Number(h[2]);
  for (const l of body.slice(0, cut)) {
    if (l[0] !== '+') oldNo++;
    if (l[0] !== '-') newNo++;
  }
  const oldCount = kept.filter((l) => l[0] !== '+').length;
  const newCount = kept.filter((l) => l[0] !== '-').length;
  return [`@@ -${oldNo},${oldCount} +${newNo},${newCount} @@${h[3]}`, ...kept].join('\n');
}

function githubComment(n: Record<string, unknown>): ThreadComment {
  return {
    id: str(n.id),
    author: str((n.author as Record<string, unknown> | null)?.login) || 'ghost',
    body: str(n.body),
    createdAt: str(n.createdAt),
  };
}

export function mapGithubThreads(data: unknown): RequestThread[] {
  const pr = (data as { repository?: { pullRequest?: Record<string, unknown> } } | null)?.repository
    ?.pullRequest;
  if (!pr) return [];
  const review = nodes(pr.reviewThreads).map((t): RequestThread => {
    const comments = nodes(t.comments);
    return {
      id: str(t.id),
      kind: 'review',
      path: str(t.path) || null,
      line: num(t.line) ?? num(t.originalLine),
      startLine: num(t.startLine),
      resolved: t.isResolved === true,
      outdated: t.isOutdated === true,
      hunk: comments[0] ? tailHunk(str(comments[0].diffHunk)) : null,
      comments: comments.map(githubComment),
    };
  });
  const general = nodes(pr.comments).map((c): RequestThread => ({
    id: str(c.id),
    kind: 'general',
    path: null,
    line: null,
    startLine: null,
    resolved: false,
    outdated: false,
    hunk: null,
    comments: [githubComment(c)],
  }));
  return [...review, ...general].filter((t) => t.id && t.comments.length);
}

/** GitLab `GET /projects/:id/merge_requests/:iid/discussions`. */
export function mapGitlabThreads(discussions: unknown): RequestThread[] {
  if (!Array.isArray(discussions)) return [];
  const out: RequestThread[] = [];
  for (const d of discussions as Record<string, unknown>[]) {
    const notes = (Array.isArray(d?.notes) ? d.notes : []).filter(
      (n: Record<string, unknown>) => n && n.system !== true,
    ) as Record<string, unknown>[];
    if (!notes.length || !str(d.id)) continue;
    const first = notes[0];
    const pos = (first.position ?? null) as Record<string, unknown> | null;
    const resolvable = notes.some((n) => n.resolvable === true);
    out.push({
      id: str(d.id),
      kind: pos ? 'review' : resolvable && d.individual_note !== true ? 'review' : 'general',
      path: pos ? str(pos.new_path) || str(pos.old_path) || null : null,
      line: pos ? (num(pos.new_line) ?? num(pos.old_line)) : null,
      side: pos && num(pos.new_line) == null && num(pos.old_line) != null ? 'old' : 'new',
      startLine: null,
      resolved: resolvable && notes.every((n) => n.resolvable !== true || n.resolved === true),
      outdated: false,
      hunk: null,
      comments: notes.map((n) => ({
        id: String(n.id ?? ''),
        author:
          str((n.author as Record<string, unknown> | null)?.username) ||
          str((n.author as Record<string, unknown> | null)?.name) ||
          'ghost',
        body: str(n.body),
        createdAt: str(n.created_at),
      })),
    });
  }
  return out;
}

/** A thread id the provider issued: a GitHub node id, a GitLab discussion sha. */
export function isThreadId(provider: 'github' | 'gitlab', id: unknown): id is string {
  if (typeof id !== 'string') return false;
  return provider === 'github' ? /^[A-Za-z0-9_=-]{1,128}$/.test(id) : /^[0-9a-f]{40}$/.test(id);
}

/** A comment's text: something to say, within the cap. */
export function isBody(body: unknown): body is string {
  return typeof body === 'string' && body.trim().length > 0 && body.length <= BODY_MAX;
}

/**
 * The hunk lines a GitLab thread sits on, cut from the file's diff (GitLab
 * sends the place, not the code): the hunk holding `line` on the new side
 * (`old` = the old side, a comment on a removed line), up to that line, its
 * header kept - the same shape GitHub's `diffHunk` has.
 */
export function cutHunk(diff: string, line: number, side: 'new' | 'old' = 'new'): string | null {
  const lines = diff.replace(/\r\n?/g, '\n').split('\n');
  let header: string | null = null;
  let kept: string[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const l of lines) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      header = l;
      kept = [];
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      continue;
    }
    if (!header) continue;
    kept.push(l);
    const kind = l[0];
    const here = side === 'new' ? kind !== '-' && newNo === line : kind !== '+' && oldNo === line;
    if (here) return tailHunk([header, ...kept].join('\n'));
    if (kind !== '+') oldNo++;
    if (kind !== '-') newNo++;
  }
  return null;
}
