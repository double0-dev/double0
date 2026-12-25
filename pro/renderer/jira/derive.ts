import type { JiraColumn, JiraPlacement } from '../db/collections';
import { sortByOrder } from '../tasks/order';
import type {
  JiraBoardColumn,
  JiraCard,
  JiraIssueDetail,
  JiraTextBlock,
  JiraTicket,
  JiraTransition,
} from './context';

/** Inline runs → prompt text; code runs keep their backticks so identifiers
 * survive the flattening (`FeatureFlag.X` stays marked for the agent). */
const runsToText = (runs: { text: string; code?: boolean }[]): string =>
  runs.map((run) => (run.code ? `\`${run.text}\`` : run.text)).join('');

/**
 * Description blocks → the markdown-ish plain text fed to an agent prompt
 * when a session is started from the ticket (headings and lists survive the
 * flattening - a prompt that says "Root cause" as a heading beats one blob).
 */
export function blocksToText(blocks: JiraTextBlock[]): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case 'heading':
          return `## ${runsToText(block.runs)}`;
        case 'list':
          return block.items
            .map((item, i) =>
              block.ordered ? `${String(i + 1)}. ${runsToText(item)}` : `- ${runsToText(item)}`,
            )
            .join('\n');
        case 'code':
          return `\`\`\`\n${block.text}\n\`\`\``;
        case 'quote':
          return `> ${runsToText(block.runs)}`;
        case 'media':
          return `(${block.label} - see the ticket in Jira)`;
        default:
          return runsToText(block.runs);
      }
    })
    .join('\n\n');
}

/**
 * The prompt a session started from a ticket opens with: key + summary, the
 * flattened description, the Jira link, then the user's own add-on from the
 * details dialog (extra context they did not want to write into the ticket).
 * Blank parts are left out.
 */
export function ticketPrompt(parts: {
  key: string;
  summary: string;
  description: string;
  site: string;
  extra?: string;
}): string {
  return [
    `${parts.key} - ${parts.summary}`,
    parts.description,
    `Jira: https://${parts.site}/browse/${parts.key}`,
    parts.extra?.trim() ?? '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Pure board derivation for the Jira view - the duplicate+tint model
 * in one testable place:
 *
 *  - a FILTER column shows exactly its feed, in feed order; a ticket that is
 *    also bucketed keeps showing there, tinted the bucket's color;
 *  - a LOCAL column shows its placements in sortOrder, resolving tickets from
 *    any feed page or the dedicated bucket fetch;
 *  - a placement whose ticket can't be resolved (bucket fetch failed) is
 *    skipped rather than rendered as a broken card.
 */

export type JiraFeeds = Map<string, { tickets: JiraTicket[]; total: number }>;

/** Keys the bucket fetch must resolve: every claimed ticket. */
export function bucketKeys(placements: JiraPlacement[]): string[] {
  return [...new Set(placements.filter((p) => p.columnId != null).map((p) => p.ticketKey))];
}

export function deriveCards(args: {
  columns: JiraColumn[];
  placements: JiraPlacement[];
  feeds: JiraFeeds;
  /** Tickets fetched specifically for buckets (`key in (…)`). */
  bucketTickets: JiraTicket[];
}): {
  cardsByColumn: Map<string, JiraCard[]>;
  placementByKey: Map<string, JiraPlacement>;
  ticketByKey: Map<string, JiraTicket>;
} {
  const placementByKey = new Map(args.placements.map((p) => [p.ticketKey, p] as const));
  const colorByColumn = new Map(args.columns.map((c) => [c.id, c.color] as const));

  const ticketByKey = new Map<string, JiraTicket>();
  for (const feed of args.feeds.values()) {
    for (const ticket of feed.tickets) ticketByKey.set(ticket.key, ticket);
  }
  // Bucket fetches are fresher for claimed tickets (they re-run every sync).
  for (const ticket of args.bucketTickets) ticketByKey.set(ticket.key, ticket);

  const cardsByColumn = new Map<string, JiraCard[]>();
  for (const column of args.columns) {
    if (column.kind === 'filter') {
      const feed = args.feeds.get(column.id);
      cardsByColumn.set(
        column.id,
        (feed?.tickets ?? []).map((ticket) => {
          const placement = placementByKey.get(ticket.key) ?? null;
          const bucket = placement?.columnId != null ? placement.columnId : null;
          return {
            ticket: ticketByKey.get(ticket.key) ?? ticket,
            placement,
            bucketColor: bucket ? (colorByColumn.get(bucket) ?? null) : null,
          };
        }),
      );
      continue;
    }
    const claimed = sortByOrder(args.placements.filter((p) => p.columnId === column.id));
    cardsByColumn.set(
      column.id,
      claimed.flatMap((placement) => {
        const ticket = ticketByKey.get(placement.ticketKey);
        // No tint at home - the column IS the bucket.
        return ticket ? { ticket, placement, bucketColor: null } : [];
      }),
    );
  }
  return { cardsByColumn, placementByKey, ticketByKey };
}

/**
 * The transition that lands a ticket in a board column: any transition whose
 * target status the column holds - preferring one without a Jira screen (a
 * screened one can only finish in Jira). Null = the workflow can't reach the
 * column from the ticket's current status.
 */
export function transitionForColumn(
  transitions: JiraTransition[],
  column: JiraBoardColumn,
): JiraTransition | null {
  const reaching = transitions.filter(
    (t) => t.toStatusId != null && column.statusIds.includes(t.toStatusId),
  );
  return reaching.find((t) => !t.hasScreen) ?? reaching[0] ?? null;
}

/**
 * The JQL a picked Jira board column generates: its statuses by NAME when the
 * lookup resolved them (readable, quotes escaped), by id otherwise - Jira
 * accepts both. Always ordered by recency, and always editable afterwards:
 * the picker fills the box, the box stays the source of truth.
 */
export function jqlForColumn(column: JiraBoardColumn): string {
  const parts =
    column.statuses.length > 0
      ? column.statuses.map((st) => `"${st.name.replace(/"/g, '\\"')}"`)
      : column.statusIds;
  // No ORDER BY: it must come LAST in JQL, and a trailing one would break the
  // natural next edit (`… AND assignee = currentUser()`). The search applies
  // the default ordering to order-free queries instead (withDefaultOrder).
  return `status IN (${parts.join(', ')})`;
}

/**
 * The live-update delta probe: "did anything in this project change since the
 * last sync?" Jira's RELATIVE date math (`updated >= -Nm`) sidesteps account
 * timezones; the minute count over-covers the boundary by one and is clamped
 * to a day (anything staler should just full-sync).
 */
export function changedProbeJql(projectKey: string, sinceMs: number, nowMs: number): string {
  const minutes = Math.min(1440, Math.max(1, Math.ceil((nowMs - sinceMs) / 60_000) + 1));
  return `project = ${projectKey} AND updated >= -${String(minutes)}m`;
}

/** The card-model part of a full issue read (what the feeds hold). */
export function ticketOf(detail: JiraIssueDetail): JiraTicket {
  const {
    key,
    summary,
    status,
    statusId,
    statusCategory,
    issueType,
    priority,
    assignee,
    reporter,
    storyPoints,
    sprint,
    components,
    updated,
  } = detail;
  return {
    key,
    summary,
    status,
    statusId,
    statusCategory,
    issueType,
    priority,
    assignee,
    reporter,
    storyPoints,
    sprint,
    components,
    updated,
  };
}

/** Status identity: ids when both reads carry one, names otherwise. */
function sameStatus(a: JiraTicket, b: JiraTicket): boolean {
  return a.statusId != null && b.statusId != null
    ? a.statusId === b.statusId
    : a.status === b.status;
}

/**
 * Jira's search index is eventually consistent: for a few seconds after the
 * app moves a ticket, `/search/jql` still returns it with the OLD status.
 * `known` holds the copies the app trusts over the index (the consistent
 * `/issue` read right after a transition): every fetched copy that disagrees
 * on status is replaced by its known copy, and its key reported as `stale`
 * so the caller keeps re-fetching until the index has caught up. A known
 * ticket that is absent (it left its feeds) or agrees is settled. The input
 * array comes back as-is when nothing had to change.
 */
export function reconcileTickets(
  tickets: JiraTicket[],
  known: ReadonlyMap<string, JiraTicket>,
): { tickets: JiraTicket[]; stale: string[] } {
  if (known.size === 0) return { tickets, stale: [] };
  const stale: string[] = [];
  const next = tickets.map((ticket) => {
    const fresh = known.get(ticket.key);
    if (!fresh || sameStatus(ticket, fresh)) return ticket;
    stale.push(ticket.key);
    return fresh;
  });
  return { tickets: stale.length > 0 ? next : tickets, stale };
}

/** reconcileTickets over every feed; `stale` is the union, deduplicated. */
export function reconcileFeeds(
  feeds: JiraFeeds,
  known: ReadonlyMap<string, JiraTicket>,
): { feeds: JiraFeeds; stale: string[] } {
  if (known.size === 0) return { feeds, stale: [] };
  const stale = new Set<string>();
  const next: JiraFeeds = new Map();
  for (const [id, feed] of feeds) {
    const settled = reconcileTickets(feed.tickets, known);
    for (const key of settled.stale) stale.add(key);
    next.set(id, settled.tickets === feed.tickets ? feed : { ...feed, tickets: settled.tickets });
  }
  return { feeds: stale.size > 0 ? next : feeds, stale: [...stale] };
}
