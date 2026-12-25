/**
 * Pure parsing/shaping for Jira Cloud REST v3 responses - no IO, no Electron.
 * The seam that keeps main/jira.ts testable (same split as git.ts/git-parse.ts).
 *
 * Search responses arrive with `fields` keyed by Jira's internal ids; story
 * points and sprint are `customfield_*` whose ids vary per site, so the parsers
 * take the field ids as options and tolerate their absence.
 */

export type JiraStatusCategory = 'new' | 'indeterminate' | 'done';

export type JiraUser = {
  accountId: string;
  displayName: string;
};

export type JiraTicket = {
  key: string;
  summary: string;
  /** The actual status NAME ("In Review"), not the category. */
  status: string;
  /** Numeric status id - what board-column configs map against. */
  statusId: string | null;
  statusCategory: JiraStatusCategory;
  issueType: string;
  priority: string | null;
  assignee: JiraUser | null;
  reporter: JiraUser | null;
  storyPoints: number | null;
  sprint: string | null;
  components: string[];
  updated: string | null;
};

/** One styled slice of inline text: `code` renders as an inline chip, links
 * click out. Marks Jira combines (bold code) combine here too. */
export type JiraInlineRun = {
  text: string;
  code?: boolean;
  strong?: boolean;
  em?: boolean;
  href?: string;
};

/** A structural slice of an ADF document - enough to render descriptions the
 * way Jira does: headings, paragraphs, lists (incl. checklists), code, quotes,
 * and a visible placeholder for embedded media. Panels/expands/tables flatten
 * into these so no section silently disappears. */
export type JiraTextBlock =
  | { type: 'paragraph'; runs: JiraInlineRun[] }
  | { type: 'heading'; level: number; runs: JiraInlineRun[] }
  | { type: 'list'; ordered: boolean; items: JiraInlineRun[][] }
  | { type: 'code'; text: string }
  | { type: 'quote'; runs: JiraInlineRun[] }
  | { type: 'media'; label: string };

/** A comment keeps the same block shape as the description so links, code
 * chips and lists in it render (and click out) the way Jira shows them. */
export type JiraComment = {
  author: string;
  created: string | null;
  body: JiraTextBlock[];
};

export type JiraIssueDetail = JiraTicket & {
  descriptionBlocks: JiraTextBlock[];
  comments: JiraComment[];
  commentCount: number;
};

export type JiraTransition = {
  id: string;
  name: string;
  toStatus: string;
  /** Target status id - how a transition is matched to a board column. */
  toStatusId: string | null;
  toCategory: JiraStatusCategory;
  /** Jira reports a screen (required fields) - the move can't finish from a menu. */
  hasScreen: boolean;
};

export type JiraProject = {
  key: string;
  name: string;
};

/** Default Jira Cloud custom field ids; overridable per call for odd sites. */
export const DEFAULT_STORY_POINTS_FIELD = 'customfield_10016';
export const DEFAULT_SPRINT_FIELD = 'customfield_10020';

export type ParseFieldOptions = {
  storyPointsField?: string;
  sprintField?: string;
};

/** The `fields` list to request from /search/jql for board cards. */
export function searchFields(opts: ParseFieldOptions = {}): string[] {
  return [
    'summary',
    'status',
    'issuetype',
    'priority',
    'assignee',
    'reporter',
    'components',
    'updated',
    opts.storyPointsField ?? DEFAULT_STORY_POINTS_FIELD,
    opts.sprintField ?? DEFAULT_SPRINT_FIELD,
  ];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v != null && !Array.isArray(v);

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function parseUser(v: unknown): JiraUser | null {
  if (!isRecord(v)) return null;
  const accountId = str(v.accountId);
  const displayName = str(v.displayName);
  if (!accountId || !displayName) return null;
  return { accountId, displayName };
}

function parseCategory(status: unknown): JiraStatusCategory {
  if (isRecord(status) && isRecord(status.statusCategory)) {
    const key = status.statusCategory.key;
    if (key === 'new' || key === 'indeterminate' || key === 'done') return key;
  }
  return 'new';
}

/**
 * The sprint custom field is an array of sprint objects; the ticket's current
 * sprint is the last non-closed one, falling back to the last entry.
 */
function parseSprint(v: unknown): string | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const sprints = v.filter(isRecord);
  const open = sprints.filter((s) => s.state !== 'closed');
  const pick = open[open.length - 1] ?? sprints[sprints.length - 1];
  return pick ? str(pick.name) : null;
}

function parseTicket(issue: unknown, opts: ParseFieldOptions): JiraTicket | null {
  if (!isRecord(issue)) return null;
  const key = str(issue.key);
  if (!key) return null;
  const fields = isRecord(issue.fields) ? issue.fields : {};
  const status = fields.status;
  const points = fields[opts.storyPointsField ?? DEFAULT_STORY_POINTS_FIELD];
  return {
    key,
    summary: str(fields.summary) ?? '',
    status: (isRecord(status) ? str(status.name) : null) ?? 'Unknown',
    statusId: isRecord(status) ? str(status.id) : null,
    statusCategory: parseCategory(status),
    issueType: (isRecord(fields.issuetype) ? str(fields.issuetype.name) : null) ?? 'Task',
    priority: isRecord(fields.priority) ? str(fields.priority.name) : null,
    assignee: parseUser(fields.assignee),
    reporter: parseUser(fields.reporter),
    storyPoints: typeof points === 'number' && Number.isFinite(points) ? points : null,
    sprint: parseSprint(fields[opts.sprintField ?? DEFAULT_SPRINT_FIELD]),
    components: Array.isArray(fields.components)
      ? fields.components.filter(isRecord).flatMap((c) => str(c.name) ?? [])
      : [],
    updated: str(fields.updated),
  };
}

export type JiraSearchResult = {
  tickets: JiraTicket[];
  /** Total matches for the query - can exceed tickets.length (paged). */
  total: number;
};

export function parseSearch(json: unknown, opts: ParseFieldOptions = {}): JiraSearchResult {
  if (!isRecord(json)) return { tickets: [], total: 0 };
  const issues = Array.isArray(json.issues) ? json.issues : [];
  const tickets = issues.flatMap((i) => parseTicket(i, opts) ?? []);
  // The enhanced-search endpoint omits `total` unless asked; fall back to count.
  const total = typeof json.total === 'number' ? json.total : tickets.length;
  return { tickets, total };
}

/** Inline nodes → styled runs. Marks live on ADF text nodes directly. */
const inlineRuns = (node: unknown): JiraInlineRun[] => {
  if (!isRecord(node)) return [];
  if (node.type === 'text') {
    const text = str(node.text);
    if (!text) return [];
    const run: JiraInlineRun = { text };
    if (Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (!isRecord(mark)) continue;
        if (mark.type === 'code') run.code = true;
        else if (mark.type === 'strong') run.strong = true;
        else if (mark.type === 'em') run.em = true;
        else if (mark.type === 'link' && isRecord(mark.attrs)) {
          const href = str(mark.attrs.href);
          if (href) run.href = href;
        }
      }
    }
    return [run];
  }
  if (node.type === 'hardBreak') return [{ text: '\n' }];
  if (node.type === 'mention' && isRecord(node.attrs)) {
    const text = str(node.attrs.text);
    return text ? [{ text }] : [];
  }
  if (node.type === 'inlineCard' && isRecord(node.attrs)) {
    const url = str(node.attrs.url);
    return url ? [{ text: url, href: url }] : [];
  }
  if (Array.isArray(node.content)) return node.content.flatMap(inlineRuns);
  return [];
};

const runsText = (runs: JiraInlineRun[]): string => runs.map((r) => r.text).join('');

const hasText = (runs: JiraInlineRun[]): boolean => runsText(runs).trim().length > 0;

/** Join run groups with a separator run, skipping empty groups. */
const joinRuns = (groups: JiraInlineRun[][], separator: string): JiraInlineRun[] =>
  groups.filter(hasText).flatMap((group, i) => (i === 0 ? group : [{ text: separator }, ...group]));

/**
 * ADF → structural blocks, so descriptions render the way Jira shows them -
 * headings stay headings, lists stay lists, inline code/bold/links survive as
 * runs - instead of one flat blob. Containers Jira wraps sections in (panels,
 * expands, tables, task lists) flatten into these blocks so nothing silently
 * disappears, and embedded media becomes a visible placeholder. A plain
 * string (API v2 / Server) becomes one paragraph per blank-line chunk.
 */
export function adfToBlocks(v: unknown): JiraTextBlock[] {
  if (typeof v === 'string') {
    return v
      .split(/\n{2,}/)
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.length > 0)
      .map((chunk) => ({ type: 'paragraph', runs: [{ text: chunk }] }));
  }
  if (!isRecord(v)) return [];
  const blocks: JiraTextBlock[] = [];
  const listItems = (node: unknown): JiraInlineRun[][] => {
    if (!isRecord(node) || !Array.isArray(node.content)) return [];
    return node.content.flatMap((item) => {
      if (!isRecord(item) || !Array.isArray(item.content)) return [];
      const own: JiraInlineRun[][] = [];
      const nested: JiraInlineRun[][] = [];
      for (const child of item.content) {
        if (!isRecord(child)) continue;
        if (
          child.type === 'bulletList' ||
          child.type === 'orderedList' ||
          child.type === 'taskList'
        ) {
          nested.push(...listItems(child));
        } else {
          const runs = inlineRuns(child);
          if (hasText(runs)) own.push(runs);
        }
      }
      // A Jira checklist item carries its tick in `state`.
      const mark = item.type === 'taskItem' ? (item.attrs as { state?: string } | undefined) : null;
      const prefix: JiraInlineRun[] = mark ? [{ text: mark.state === 'DONE' ? '☑ ' : '☐ ' }] : [];
      const flat = joinRuns(own, ' ');
      return flat.length > 0 ? [[...prefix, ...flat], ...nested] : nested;
    });
  };
  const walk = (node: unknown): void => {
    if (!isRecord(node)) return;
    const type = node.type;
    if (type === 'paragraph') {
      const runs = inlineRuns(node);
      if (hasText(runs)) blocks.push({ type: 'paragraph', runs });
      return;
    }
    if (type === 'heading') {
      const runs = inlineRuns(node);
      const level =
        isRecord(node.attrs) && typeof node.attrs.level === 'number' ? node.attrs.level : 3;
      if (hasText(runs)) blocks.push({ type: 'heading', level, runs });
      return;
    }
    if (type === 'bulletList' || type === 'orderedList' || type === 'taskList') {
      const items = listItems(node);
      if (items.length > 0) blocks.push({ type: 'list', ordered: type === 'orderedList', items });
      return;
    }
    if (type === 'codeBlock') {
      const text = runsText(inlineRuns(node));
      if (text.trim().length > 0) blocks.push({ type: 'code', text });
      return;
    }
    if (type === 'blockquote') {
      const runs = Array.isArray(node.content) ? joinRuns(node.content.map(inlineRuns), '\n') : [];
      if (hasText(runs)) blocks.push({ type: 'quote', runs });
      return;
    }
    if (type === 'table') {
      // Cells flatten row-wise - legible, if not a grid; the full table opens
      // in Jira.
      const rows: JiraInlineRun[][] = [];
      if (Array.isArray(node.content)) {
        for (const tr of node.content) {
          if (!isRecord(tr) || !Array.isArray(tr.content)) continue;
          const cells = tr.content.map(inlineRuns);
          const row = joinRuns(cells, ' · ');
          if (row.length > 0) rows.push(row);
        }
      }
      if (rows.length > 0) blocks.push({ type: 'list', ordered: false, items: rows });
      return;
    }
    if (type === 'mediaSingle' || type === 'mediaGroup') {
      const count = Array.isArray(node.content) ? node.content.length : 1;
      blocks.push({
        type: 'media',
        label: count > 1 ? `${String(count)} attachments` : 'Attachment',
      });
      return;
    }
    if (type === 'rule') return;
    if (type === 'expand' || type === 'nestedExpand') {
      const title = isRecord(node.attrs) ? str(node.attrs.title) : null;
      if (title) blocks.push({ type: 'heading', level: 4, runs: [{ text: title }] });
      if (Array.isArray(node.content)) node.content.forEach(walk);
      return;
    }
    // panel / layout / anything unknown: recurse so inner sections surface.
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  if (Array.isArray(v.content)) v.content.forEach(walk);
  return blocks;
}

export function parseIssueDetail(
  json: unknown,
  opts: ParseFieldOptions = {},
): JiraIssueDetail | null {
  const ticket = parseTicket(json, opts);
  if (!ticket || !isRecord(json)) return null;
  const fields = isRecord(json.fields) ? json.fields : {};
  const commentField = isRecord(fields.comment) ? fields.comment : {};
  const rawComments = Array.isArray(commentField.comments) ? commentField.comments : [];
  const comments = rawComments.flatMap((c): JiraComment | never[] => {
    if (!isRecord(c)) return [];
    return {
      author: (isRecord(c.author) ? str(c.author.displayName) : null) ?? 'Unknown',
      created: str(c.created),
      body: adfToBlocks(c.body),
    };
  });
  const total = typeof commentField.total === 'number' ? commentField.total : comments.length;
  return {
    ...ticket,
    descriptionBlocks: adfToBlocks(fields.description),
    comments,
    commentCount: total,
  };
}

export function parseTransitions(json: unknown): JiraTransition[] {
  if (!isRecord(json) || !Array.isArray(json.transitions)) return [];
  return json.transitions.flatMap((t): JiraTransition | never[] => {
    if (!isRecord(t)) return [];
    const id = str(t.id);
    const name = str(t.name);
    if (!id || !name) return [];
    const to = t.to;
    // `fields` shows up with expand=transitions.fields; any required one means
    // the transition needs a screen even when `hasScreen` is absent.
    const requiredField =
      isRecord(t.fields) && Object.values(t.fields).some((f) => isRecord(f) && f.required === true);
    return {
      id,
      name,
      toStatus: (isRecord(to) ? str(to.name) : null) ?? name,
      toStatusId: isRecord(to) ? str(to.id) : null,
      toCategory: parseCategory(to),
      hasScreen: t.hasScreen === true || requiredField,
    };
  });
}

export function parseMyself(json: unknown): JiraUser | null {
  return parseUser(json);
}

/** A Jira software board column: its display name and the statuses it holds
 * (board config maps columns to statuses; moving a card to a column IS
 * transitioning to one of its statuses). `statusIds` always comes from the
 * board config; `statuses` carries names/categories when the /status lookup
 * resolved them (JQL generation prefers names, falls back to ids). */
export type JiraBoardColumn = {
  name: string;
  statusIds: string[];
  statuses: { id: string; name: string; category: JiraStatusCategory }[];
};

/** GET /rest/api/3/status → id-keyed status names + categories. */
export function parseStatusNames(
  json: unknown,
): Record<string, { name: string; category: JiraStatusCategory }> {
  if (!Array.isArray(json)) return {};
  const out: Record<string, { name: string; category: JiraStatusCategory }> = {};
  for (const st of json) {
    if (!isRecord(st)) continue;
    const id = str(st.id);
    const name = str(st.name);
    if (id && name) out[id] = { name, category: parseCategory(st) };
  }
  return out;
}

/** /rest/agile/1.0/board?projectKeyOrId=… → the project's first board id. */
export function parseBoardList(json: unknown): number | null {
  if (!isRecord(json) || !Array.isArray(json.values)) return null;
  const first = json.values.find(isRecord);
  return first && typeof first.id === 'number' ? first.id : null;
}

/** /rest/agile/1.0/board/{id}/configuration → columns with mapped statuses.
 * Columns without statuses (e.g. a pure backlog lane) are dropped - nothing
 * can be moved into them. */
export function parseBoardConfig(
  json: unknown,
  statusNames: Record<string, { name: string; category: JiraStatusCategory }> = {},
): JiraBoardColumn[] {
  if (!isRecord(json) || !isRecord(json.columnConfig)) return [];
  const columns = json.columnConfig.columns;
  if (!Array.isArray(columns)) return [];
  return columns.flatMap((c): JiraBoardColumn | never[] => {
    if (!isRecord(c)) return [];
    const name = str(c.name);
    if (!name) return [];
    const statusIds = Array.isArray(c.statuses)
      ? c.statuses.filter(isRecord).flatMap((st) => str(st.id) ?? [])
      : [];
    if (statusIds.length === 0) return [];
    const statuses = statusIds.flatMap((id) => {
      const resolved = statusNames[id];
      return resolved ? { id, name: resolved.name, category: resolved.category } : [];
    });
    return { name, statusIds, statuses };
  });
}

/** /project/search response → pickable projects, sorted by key. */
export function parseProjects(json: unknown): JiraProject[] {
  if (!isRecord(json) || !Array.isArray(json.values)) return [];
  return json.values
    .flatMap((p): JiraProject | never[] => {
      if (!isRecord(p)) return [];
      const key = str(p.key);
      const name = str(p.name);
      return key ? { key, name: name ?? key } : [];
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Normalize user input ("https://acme.atlassian.net/", "ACME.atlassian.net")
 * to the bare lowercase host, or null when it can't be one. Accepts any host
 * with a dot - Jira Data Center lives on arbitrary domains.
 */
export function normalizeJiraSite(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let host: string;
  try {
    host = new URL(withScheme).host;
  } catch {
    return null;
  }
  if (!host.includes('.') || host.includes(' ')) return null;
  return host;
}

/**
 * Append the default ordering when a query has none - ORDER BY must be LAST
 * in JQL, so generated fills stay order-free (appending `AND …` to them must
 * keep working) and the ordering is applied here at search time instead.
 */
export function withDefaultOrder(jql: string): string {
  const trimmed = jql.trim();
  if (trimmed.length === 0) return trimmed;
  return /\border\s+by\b/i.test(trimmed) ? trimmed : `${trimmed} ORDER BY updated DESC`;
}

/**
 * Scope a user query to the board's project. The wrap keeps ORDER BY outside
 * the parenthesised where-clause; an empty query becomes the bare project
 * filter. Callers pass the query exactly as the user wrote it.
 */
export function scopeJql(jql: string, projectKey: string): string {
  const project = `project = ${projectKey}`;
  const trimmed = jql.trim();
  if (trimmed.length === 0) return project;
  const orderAt = trimmed.search(/\border\s+by\b/i);
  if (orderAt === -1) return `${project} AND (${trimmed})`;
  const where = trimmed.slice(0, orderAt).trim();
  const orderBy = trimmed.slice(orderAt).trim();
  if (where.length === 0) return `${project} ${orderBy}`;
  return `${project} AND (${where}) ${orderBy}`;
}
