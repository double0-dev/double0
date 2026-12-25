import type { JiraColumn, JiraPlacement } from '../db/collections';
import type { JiraCard, JiraTicket } from './context';

/**
 * Searching the Jira board from the Tasks dock filter.
 * Two halves, both pure here:
 *
 *  - the board NARROWS at once - a card stays when its key or summary
 *    contains the text (`ticketMatches`), no request made;
 *  - Jira is ASKED for the rest of the project - a text search plus, when the
 *    text names a ticket (`PROD-142`, or just `142`), a direct key lookup.
 *    The key lookup is a separate `/issue` read, never `key = …` in the JQL:
 *    Jira rejects the whole query when that key does not exist.
 */

/** Below this the Jira half stays idle - one letter matches half the project. */
export const MIN_SEARCH_CHARS = 2;

/** Lucene's reserved characters in a `text ~` term, plus the JQL quote. */
const RESERVED = /[+\-&|!(){}[\]^~*?\\:"/]/g;

export function ticketMatches(ticket: JiraTicket, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return ticket.key.toLowerCase().includes(q) || ticket.summary.toLowerCase().includes(q);
}

/**
 * The ticket key a query names within this project: `prod-142` and `142` both
 * mean `PROD-142`. Another project's key is not this board's ticket.
 */
export function queryTicketKey(query: string, projectKey: string): string | null {
  const q = query.trim().toUpperCase();
  if (/^\d+$/.test(q)) return `${projectKey}-${q}`;
  const m = /^([A-Z][A-Z0-9_]*)-(\d+)$/.exec(q);
  if (!m || m[1] !== projectKey.toUpperCase()) return null;
  return `${m[1]}-${m[2]}`;
}

/**
 * The where-clause of the text search (main scopes it to the project and adds
 * the ordering), or null when there is nothing to ask for: too short, or the
 * query is a ticket key - `text ~ "PROD 142*"` only finds noise.
 */
export function searchJql(query: string, projectKey: string): string | null {
  const q = query.trim();
  if (q.length < MIN_SEARCH_CHARS) return null;
  if (queryTicketKey(q, projectKey) && !/^\d+$/.test(q)) return null;
  const term = q.replace(RESERVED, ' ').replace(/\s+/g, ' ').trim();
  if (term.length < MIN_SEARCH_CHARS) return null;
  // The trailing wildcard finds `webhooks` from `webhook` - Jira matches whole
  // words otherwise. It applies to the last word only, which is the one the
  // user is still typing.
  return `text ~ "${term}*"`;
}

/** The named ticket first, then Jira's order; a ticket found twice counts once. */
export function mergeSearchResults(
  keyHit: JiraTicket | null,
  textHits: JiraTicket[],
): JiraTicket[] {
  if (!keyHit) return textHits;
  return [keyHit, ...textHits.filter((t) => t.key !== keyHit.key)];
}

/**
 * Search results as board cards. A result that already sits in a local column
 * carries that column's tint - the same duplicate+tint rule the filter
 * columns follow, so a ticket reads the same wherever it shows.
 */
export function searchCards(
  tickets: JiraTicket[],
  placementByKey: Map<string, JiraPlacement>,
  columns: JiraColumn[],
): JiraCard[] {
  const colorByColumn = new Map(columns.map((c) => [c.id, c.color] as const));
  return tickets.map((ticket) => {
    const placement = placementByKey.get(ticket.key) ?? null;
    const bucketColor = placement?.columnId
      ? (colorByColumn.get(placement.columnId) ?? null)
      : null;
    return { ticket, placement, bucketColor };
  });
}
