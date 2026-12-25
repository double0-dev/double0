import { useEffect, useRef, useState } from 'react';
import { useJira, type JiraTicket } from './context';
import { mergeSearchResults, queryTicketKey, searchJql } from './search';

/** Quiet time after the last keystroke before Jira is asked. */
export const SEARCH_DEBOUNCE_MS = 300;

export type TicketSearch = {
  /** The query asks Jira for something - the SEARCH column shows. */
  active: boolean;
  /** A request is waiting or in flight; `tickets` still hold the last answer. */
  pending: boolean;
  tickets: JiraTicket[];
  /** Jira's match count (can exceed the page). */
  total: number;
  error: string | null;
};

const IDLE: TicketSearch = { active: false, pending: false, tickets: [], total: 0, error: null };

/**
 * The Jira half of the dock search: the project-wide text search plus the
 * direct key lookup, debounced, the latest query winning (an answer to a
 * query the user has typed past is dropped, never shown).
 */
export function useTicketSearch(query: string): TicketSearch {
  const { board, previewQuery, issueDetail } = useJira();
  const projectKey = board?.projectKey ?? null;
  const [state, setState] = useState<TicketSearch>(IDLE);
  const seq = useRef(0);

  const jql = projectKey ? searchJql(query, projectKey) : null;
  const key = projectKey ? queryTicketKey(query, projectKey) : null;

  useEffect(() => {
    const id = ++seq.current;
    if (!jql && !key) {
      setState(IDLE);
      return;
    }
    setState((prev) => ({ ...prev, active: true, pending: true, error: null }));
    const timer = setTimeout(() => {
      void (async () => {
        const [text, detail] = await Promise.all([
          jql ? previewQuery(jql) : Promise.resolve(null),
          key ? issueDetail(key) : Promise.resolve(null),
        ]);
        if (id !== seq.current) return;
        // A missing key is simply no hit - the text half still answers.
        const keyHit = detail && !('error' in detail) ? detail : null;
        const textHits = text && !('error' in text) ? text : null;
        const textError = text && 'error' in text ? text.error : null;
        const tickets = mergeSearchResults(keyHit, textHits?.tickets ?? []);
        const extra = keyHit && !textHits?.tickets.some((t) => t.key === keyHit.key) ? 1 : 0;
        setState({
          active: true,
          pending: false,
          tickets,
          total: (textHits?.total ?? 0) + extra,
          error: tickets.length === 0 ? textError : null,
        });
      })();
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [jql, key, previewQuery, issueDetail]);

  return state;
}
