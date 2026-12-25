import { describe, expect, it } from 'vitest';
import type { JiraColumn, JiraPlacement } from '../db/collections';
import type { JiraTicket } from './context';
import {
  mergeSearchResults,
  queryTicketKey,
  searchCards,
  searchJql,
  ticketMatches,
} from './search';

const ticket = (key: string, summary: string): JiraTicket => ({
  key,
  summary,
  status: 'To Do',
  statusId: '1',
  statusCategory: 'new',
  issueType: 'Story',
  priority: 'Medium',
  assignee: null,
  reporter: null,
  storyPoints: null,
  sprint: null,
  components: [],
  updated: null,
});

describe('narrowing the board to a search', () => {
  it('keeps a card whose key or summary contains the text, ignoring case', () => {
    const t = ticket('PROD-142', 'Rate-limit the webhook endpoint');
    expect(ticketMatches(t, 'WEBHOOK')).toBe(true);
    expect(ticketMatches(t, 'prod-14')).toBe(true);
    expect(ticketMatches(t, 'payments')).toBe(false);
  });

  it('keeps every card while the box holds only whitespace', () => {
    expect(ticketMatches(ticket('PROD-1', 'Anything'), '   ')).toBe(true);
  });
});

describe('the ticket a query names', () => {
  it('reads a bare number as a ticket of the board project', () => {
    expect(queryTicketKey('142', 'PROD')).toBe('PROD-142');
  });

  it('accepts the key in any case', () => {
    expect(queryTicketKey(' prod-142 ', 'PROD')).toBe('PROD-142');
  });

  it("ignores another project's key - the search is this board's project", () => {
    expect(queryTicketKey('PAY-9', 'PROD')).toBeNull();
  });

  it('is no key when the text is words', () => {
    expect(queryTicketKey('webhook', 'PROD')).toBeNull();
  });
});

describe('the text search sent to Jira', () => {
  it('searches the words with a trailing wildcard so a half-typed word still finds', () => {
    expect(searchJql('webhook', 'PROD')).toBe('text ~ "webhook*"');
  });

  it('asks nothing for a single character', () => {
    expect(searchJql('w', 'PROD')).toBeNull();
  });

  it('strips characters that would break the query instead of sending them', () => {
    // A quote would end the JQL string early; the Lucene operators
    // (`-`, `(`, `:`) would turn the text into a query Jira rejects.
    expect(searchJql('say "hi" (now): a-b', 'PROD')).toBe('text ~ "say hi now a b*"');
  });

  it('asks nothing when only operators were typed', () => {
    expect(searchJql('-- ""', 'PROD')).toBeNull();
  });

  it('leaves a full key to the key lookup - as text it only finds noise', () => {
    expect(searchJql('PROD-142', 'PROD')).toBeNull();
  });

  it('still searches a number as text - it may be in a summary as well as a key', () => {
    expect(searchJql('142', 'PROD')).toBe('text ~ "142*"');
  });
});

describe('merging the key hit with the text hits', () => {
  it('puts the named ticket first and does not list it twice', () => {
    const a = ticket('PROD-1', 'a');
    const b = ticket('PROD-2', 'b');
    expect(mergeSearchResults(b, [a, b]).map((t) => t.key)).toEqual(['PROD-2', 'PROD-1']);
  });

  it('is the text hits alone without a key hit', () => {
    const a = ticket('PROD-1', 'a');
    expect(mergeSearchResults(null, [a])).toEqual([a]);
  });
});

describe('search results as board cards', () => {
  it('tints a result that sits in a local column with that column color', () => {
    const now = new Date('2026-09-23T10:00:00.000Z');
    const bucket = { id: 'col-1', color: '#34d399' } as JiraColumn;
    const placement = { id: 'p-1', ticketKey: 'PROD-96', columnId: 'col-1' } as JiraPlacement;
    const cards = searchCards(
      [ticket('PROD-96', 'Rotate webhook signing keys'), ticket('PROD-77', 'Secret in logs')],
      new Map([['PROD-96', { ...placement, updatedAt: now }]]),
      [bucket],
    );
    expect(cards.map((c) => c.bucketColor)).toEqual(['#34d399', null]);
    expect(cards[0].placement?.id).toBe('p-1');
  });
});
