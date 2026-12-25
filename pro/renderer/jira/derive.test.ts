import { describe, expect, it } from 'vitest';
import type { JiraColumn, JiraPlacement } from '../db/collections';
import type { JiraTicket } from './context';
import {
  blocksToText,
  bucketKeys,
  changedProbeJql,
  deriveCards,
  jqlForColumn,
  reconcileFeeds,
  reconcileTickets,
  ticketOf,
  ticketPrompt,
  transitionForColumn,
} from './derive';

const NOW = new Date('2026-08-22T10:00:00.000Z');
const col = (id: string, kind: 'filter' | 'local', color = '#60a5fa'): JiraColumn => ({
  id,
  boardId: 'board-1',
  kind,
  name: id,
  jql: kind === 'filter' ? 'assignee = currentUser()' : '',
  color,
  sortOrder: 0,
  ownerId: 'owner',
  createdAt: NOW,
  updatedAt: NOW,
});
const place = (
  key: string,
  columnId: string | null,
  sortOrder = 0,
  sessionId: string | null = null,
): JiraPlacement => ({
  id: `pl-${key}`,
  boardId: 'board-1',
  columnId,
  ticketKey: key,
  sessionId,
  sortOrder,
  ownerId: 'owner',
  createdAt: NOW,
  updatedAt: NOW,
});
const ticket = (key: string, summary = key): JiraTicket => ({
  key,
  summary,
  status: 'In Progress',
  statusId: '3',
  statusCategory: 'indeterminate',
  issueType: 'Story',
  priority: 'High',
  assignee: null,
  reporter: null,
  storyPoints: null,
  sprint: null,
  components: [],
  updated: null,
});

describe('blocksToText', () => {
  it('flattens description blocks into the agent-prompt text, structure intact', () => {
    expect(
      blocksToText([
        { type: 'heading', level: 3, runs: [{ text: 'Root cause' }] },
        {
          type: 'paragraph',
          runs: [
            { text: 'Only ' },
            { text: 'FeatureFlag.X', code: true },
            { text: ' is read on one path.' },
          ],
        },
        {
          type: 'list',
          ordered: false,
          items: [[{ text: 'one source of truth' }], [{ text: 'toggle, default off' }]],
        },
        { type: 'list', ordered: true, items: [[{ text: 'first' }], [{ text: 'second' }]] },
        { type: 'code', text: 'GET /api/v1/tours/{id}' },
        { type: 'quote', runs: [{ text: 'quoted' }] },
        { type: 'media', label: 'Attachment' },
      ]),
    ).toBe(
      '## Root cause\n\nOnly `FeatureFlag.X` is read on one path.\n\n- one source of truth\n- toggle, default off\n\n1. first\n2. second\n\n```\nGET /api/v1/tours/{id}\n```\n\n> quoted\n\n(Attachment - see the ticket in Jira)',
    );
  });
});

describe('bucketKeys', () => {
  it('collects only claimed tickets, deduped', () => {
    expect(
      bucketKeys([place('PROD-1', 'bucket'), place('PROD-2', null), place('PROD-1', 'bucket')]),
    ).toEqual(['PROD-1']);
  });
});

describe('deriveCards', () => {
  const feedCol = col('feed', 'filter');
  const bucket = col('bucket', 'local', '#a8c945');

  it('keeps bucketed tickets in the feed, tinted the bucket color', () => {
    const { cardsByColumn } = deriveCards({
      columns: [feedCol, bucket],
      placements: [place('PROD-1', 'bucket')],
      feeds: new Map([['feed', { tickets: [ticket('PROD-1'), ticket('PROD-2')], total: 2 }]]),
      bucketTickets: [ticket('PROD-1')],
    });
    const feed = cardsByColumn.get('feed')!;
    // The duplicate stays in the feed - nothing disappears when claimed.
    expect(feed.map((c) => c.ticket.key)).toEqual(['PROD-1', 'PROD-2']);
    expect(feed[0].bucketColor).toBe('#a8c945');
    expect(feed[1].bucketColor).toBeNull();
    // At home in the bucket there is no tint - the column IS the bucket.
    expect(cardsByColumn.get('bucket')!.map((c) => [c.ticket.key, c.bucketColor])).toEqual([
      ['PROD-1', null],
    ]);
  });

  it('orders bucket cards by placement sortOrder, resolving tickets from any fetch', () => {
    const { cardsByColumn } = deriveCards({
      columns: [feedCol, bucket],
      placements: [place('PROD-9', 'bucket', 2), place('PROD-1', 'bucket', 1)],
      feeds: new Map([['feed', { tickets: [ticket('PROD-1')], total: 1 }]]),
      // PROD-9 matches no feed - it resolves from the dedicated bucket fetch.
      bucketTickets: [ticket('PROD-9')],
    });
    expect(cardsByColumn.get('bucket')!.map((c) => c.ticket.key)).toEqual(['PROD-1', 'PROD-9']);
  });

  it('skips placements whose ticket resolved nowhere, and session-only rows tint nothing', () => {
    const { cardsByColumn } = deriveCards({
      columns: [feedCol, bucket],
      placements: [place('PROD-GONE', 'bucket'), place('PROD-2', null, 0, 'session-1')],
      feeds: new Map([['feed', { tickets: [ticket('PROD-2')], total: 1 }]]),
      bucketTickets: [],
    });
    expect(cardsByColumn.get('bucket')).toEqual([]);
    const feed = cardsByColumn.get('feed')!;
    // A session-link-only placement (columnId null) must not tint the feed card
    // - the tint means "claimed by a bucket", not "has local state".
    expect(feed[0].bucketColor).toBeNull();
    expect(feed[0].placement?.sessionId).toBe('session-1');
  });

  it('prefers the bucket fetch when a ticket appears in both (fresher copy)', () => {
    const { cardsByColumn } = deriveCards({
      columns: [feedCol, bucket],
      placements: [place('PROD-1', 'bucket')],
      feeds: new Map([['feed', { tickets: [ticket('PROD-1', 'stale summary')], total: 1 }]]),
      bucketTickets: [ticket('PROD-1', 'fresh summary')],
    });
    expect(cardsByColumn.get('feed')![0].ticket.summary).toBe('fresh summary');
  });
});

describe('transitionForColumn', () => {
  const t = (id: string, toStatusId: string | null, hasScreen = false) => ({
    id,
    name: id,
    toStatus: id,
    toStatusId,
    toCategory: 'new' as const,
    hasScreen,
  });

  it('prefers a screenless transition into the column', () => {
    const column = { name: 'BLOCKED', statusIds: ['5', '6'], statuses: [] };
    expect(transitionForColumn([t('a', '2'), t('b', '5', true), t('c', '6')], column)?.id).toBe(
      'c',
    );
  });

  it('falls back to a screened transition, and null when unreachable', () => {
    const column = { name: 'BLOCKED', statusIds: ['5'], statuses: [] };
    expect(transitionForColumn([t('a', '5', true)], column)?.id).toBe('a');
    expect(transitionForColumn([t('a', '2'), t('b', null)], column)).toBeNull();
  });
});

describe('jqlForColumn', () => {
  it('builds status IN (…) from resolved names, quoting and escaping', () => {
    expect(
      jqlForColumn({
        name: 'BLOCKED',
        statusIds: ['5', '9'],
        statuses: [
          { id: '5', name: 'Blocked', category: 'new' },
          { id: '9', name: 'Waiting "external"', category: 'new' },
        ],
      }),
    ).toBe('status IN ("Blocked", "Waiting \\"external\\"")');
  });

  it('falls back to raw status ids when names did not resolve', () => {
    expect(jqlForColumn({ name: 'TODO', statusIds: ['1', '4'], statuses: [] })).toBe(
      'status IN (1, 4)',
    );
  });
});

describe('changedProbeJql', () => {
  it('over-covers the window by a minute and clamps to a day', () => {
    const now = Date.parse('2026-08-23T12:00:00Z');
    // 45s since last sync → ceil(0.75)+1 = 2 minutes.
    expect(changedProbeJql('PROD', now - 45_000, now)).toBe('project = PROD AND updated >= -2m');
    // Two days stale → clamped to 1440.
    expect(changedProbeJql('PROD', now - 2 * 86_400_000, now)).toBe(
      'project = PROD AND updated >= -1440m',
    );
    // Clock skew (since in the future) still yields a sane minimum.
    expect(changedProbeJql('PROD', now + 60_000, now)).toBe('project = PROD AND updated >= -1m');
  });
});

/** The consistent read-back of PROD-1 after the app moved it to Done. */
const DONE_1: JiraTicket = {
  ...ticket('PROD-1'),
  status: 'Done',
  statusId: '5',
  statusCategory: 'done',
  updated: '2026-08-22T10:05:00.000+0000',
};
const known = new Map([[DONE_1.key, DONE_1]]);

describe('reconcileTickets', () => {
  // Jira's search index trails a transition by seconds: the re-fetch right
  // after a move still lists the OLD status. Showing that would flip the card
  // back - the app's read-back wins until the index agrees.
  it('overlays a fetched copy that still carries the pre-move status and reports it stale', () => {
    const fetched = [ticket('PROD-1'), ticket('PROD-2')];
    const out = reconcileTickets(fetched, known);
    expect(out.stale).toEqual(['PROD-1']);
    expect(out.tickets[0]).toBe(DONE_1);
    expect(out.tickets[1]).toBe(fetched[1]);
  });

  it('is settled once the fetch agrees, and hands the array back untouched', () => {
    const fetched = [{ ...ticket('PROD-1'), status: 'Done', statusId: '5' }];
    const out = reconcileTickets(fetched, known);
    expect(out.stale).toEqual([]);
    expect(out.tickets).toBe(fetched);
  });

  it('treats a known ticket the fetch no longer lists as settled - it left the feed', () => {
    // Moved to Done out of a `resolution = EMPTY` feed: absence IS the index
    // catching up, not a reason to keep retrying.
    const out = reconcileTickets([ticket('PROD-2')], known);
    expect(out.stale).toEqual([]);
  });

  it('compares by status name when either read lacks the id', () => {
    const stale = [{ ...ticket('PROD-1'), statusId: null }];
    expect(reconcileTickets(stale, known).stale).toEqual(['PROD-1']);
    const agreeing = [{ ...ticket('PROD-1'), status: 'Done', statusId: null }];
    expect(reconcileTickets(agreeing, known).stale).toEqual([]);
  });

  it('is a no-op with nothing known', () => {
    const fetched = [ticket('PROD-1')];
    expect(reconcileTickets(fetched, new Map())).toEqual({ tickets: fetched, stale: [] });
  });
});

describe('reconcileFeeds', () => {
  it('settles every feed, reports each stale key once, and keeps untouched feeds by identity', () => {
    const feeds = new Map([
      ['a', { tickets: [ticket('PROD-1')], total: 1 }],
      ['b', { tickets: [ticket('PROD-1'), ticket('PROD-2')], total: 2 }],
      ['c', { tickets: [ticket('PROD-3')], total: 1 }],
    ]);
    const out = reconcileFeeds(feeds, known);
    expect(out.stale).toEqual(['PROD-1']);
    expect(out.feeds.get('a')?.tickets[0]).toBe(DONE_1);
    expect(out.feeds.get('b')?.tickets.map((t) => t.status)).toEqual(['Done', 'In Progress']);
    expect(out.feeds.get('c')).toBe(feeds.get('c'));
  });

  it('hands the map back untouched when every feed agrees', () => {
    const feeds = new Map([['a', { tickets: [ticket('PROD-2')], total: 1 }]]);
    const out = reconcileFeeds(feeds, known);
    expect(out.stale).toEqual([]);
    expect(out.feeds).toBe(feeds);
  });
});

describe('ticketOf', () => {
  it('strips the detail-only fields so a read-back can sit in a feed', () => {
    const detail = {
      ...DONE_1,
      descriptionBlocks: [{ type: 'paragraph' as const, runs: [{ text: 'x' }] }],
      comments: [],
      commentCount: 0,
    };
    expect(ticketOf(detail)).toEqual(DONE_1);
  });
});

describe('ticketPrompt', () => {
  const base = {
    key: 'PROD-142',
    summary: 'Rate-limit the webhook endpoint',
    description: 'Bursts from acme take the API down.',
    site: 'acme.atlassian.net',
  };

  it('appends the user add-on after the ticket title, description and link', () => {
    expect(ticketPrompt({ ...base, extra: '  Only touch the backend.\n' })).toBe(
      [
        'PROD-142 - Rate-limit the webhook endpoint',
        'Bursts from acme take the API down.',
        'Jira: https://acme.atlassian.net/browse/PROD-142',
        'Only touch the backend.',
      ].join('\n\n'),
    );
  });

  it('leaves out a blank add-on and a missing description', () => {
    // A whitespace-only add-on must not leave a dangling blank paragraph.
    expect(ticketPrompt({ ...base, description: '', extra: '   ' })).toBe(
      'PROD-142 - Rate-limit the webhook endpoint\n\nJira: https://acme.atlassian.net/browse/PROD-142',
    );
  });
});
