import { describe, expect, it } from 'vitest';

import {
  adfToBlocks,
  normalizeJiraSite,
  withDefaultOrder,
  parseBoardConfig,
  parseBoardList,
  parseStatusNames,
  parseIssueDetail,
  parseMyself,
  parseProjects,
  parseSearch,
  parseTransitions,
  scopeJql,
  searchFields,
} from './jira-parse';

const emma = { accountId: '5b10a2844c20165700ede21g', displayName: 'Emma Wilson' };
const james = { accountId: '5b10a2844c20165700ede22h', displayName: 'James Carter' };

const adf = (text: string) => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

const issue = {
  key: 'PROD-142',
  fields: {
    summary: 'Rate-limit the webhook endpoint',
    status: { id: '10004', name: 'In Review', statusCategory: { key: 'indeterminate' } },
    issuetype: { name: 'Story' },
    priority: { name: 'High' },
    assignee: emma,
    reporter: james,
    components: [{ name: 'payments' }, { name: 'api' }],
    updated: '2026-08-20T09:30:00.000+0000',
    customfield_10016: 5,
    customfield_10020: [
      { name: 'PROD Sprint 23', state: 'closed' },
      { name: 'PROD Sprint 24', state: 'active' },
    ],
  },
};

describe('parseSearch', () => {
  it('maps a full issue to a ticket', () => {
    const { tickets, total } = parseSearch({ issues: [issue], total: 12 });
    expect(total).toBe(12);
    expect(tickets).toEqual([
      {
        key: 'PROD-142',
        summary: 'Rate-limit the webhook endpoint',
        status: 'In Review',
        statusId: '10004',
        statusCategory: 'indeterminate',
        issueType: 'Story',
        priority: 'High',
        assignee: emma,
        reporter: james,
        storyPoints: 5,
        sprint: 'PROD Sprint 24',
        components: ['payments', 'api'],
        updated: '2026-08-20T09:30:00.000+0000',
      },
    ]);
  });

  it('tolerates minimal issues and junk entries', () => {
    const { tickets, total } = parseSearch({
      issues: [{ key: 'PROD-1', fields: {} }, { fields: {} }, null, 'nope'],
    });
    expect(total).toBe(1);
    expect(tickets[0]).toMatchObject({
      key: 'PROD-1',
      summary: '',
      status: 'Unknown',
      statusCategory: 'new',
      issueType: 'Task',
      priority: null,
      assignee: null,
      storyPoints: null,
      sprint: null,
      components: [],
    });
  });

  it('reads story points from a custom field id override', () => {
    const { tickets } = parseSearch(
      { issues: [{ key: 'PROD-2', fields: { customfield_99999: 3 } }] },
      { storyPointsField: 'customfield_99999' },
    );
    expect(tickets[0].storyPoints).toBe(3);
  });

  it('returns empty on garbage', () => {
    expect(parseSearch(null)).toEqual({ tickets: [], total: 0 });
    expect(parseSearch('x')).toEqual({ tickets: [], total: 0 });
  });
});

describe('searchFields', () => {
  it('includes the custom field ids', () => {
    expect(searchFields()).toContain('customfield_10016');
    expect(searchFields({ sprintField: 'customfield_777' })).toContain('customfield_777');
  });
});

describe('adfToBlocks', () => {
  it('keeps headings, paragraphs and lists structured - the Jira-parity render', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'The two screens contradict each other.' }],
        },
        { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Root cause' }] },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'The flag is only read on one path.' }],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'Keep one source of truth.' }],
                },
              ],
            },
            {
              type: 'listItem',
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Add a toggle' }] },
                {
                  type: 'bulletList',
                  content: [
                    {
                      type: 'listItem',
                      content: [
                        { type: 'paragraph', content: [{ type: 'text', text: 'default off' }] },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'GET /api/v1/tours/{id}' }] },
        {
          type: 'blockquote',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'quoted' }] }],
        },
      ],
    };
    expect(adfToBlocks(doc)).toEqual([
      { type: 'paragraph', runs: [{ text: 'The two screens contradict each other.' }] },
      { type: 'heading', level: 3, runs: [{ text: 'Root cause' }] },
      { type: 'paragraph', runs: [{ text: 'The flag is only read on one path.' }] },
      {
        type: 'list',
        ordered: false,
        items: [
          [{ text: 'Keep one source of truth.' }],
          [{ text: 'Add a toggle' }],
          [{ text: 'default off' }],
        ],
      },
      { type: 'code', text: 'GET /api/v1/tours/{id}' },
      { type: 'quote', runs: [{ text: 'quoted' }] },
    ]);
  });

  it('keeps inline marks - code chips, bold, links - as styled runs', () => {
    const doc = {
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Read ' },
            { type: 'text', text: 'Response.features', marks: [{ type: 'code' }] },
            { type: 'text', text: ' in ' },
            { type: 'text', text: 'FetchTourDetailsUseCase', marks: [{ type: 'code' }] },
            { type: 'text', text: ' - ' },
            { type: 'text', text: 'important', marks: [{ type: 'strong' }] },
            { type: 'text', text: ', see ' },
            {
              type: 'text',
              text: 'the spec',
              marks: [{ type: 'link', attrs: { href: 'https://acme.atlassian.net/wiki/spec' } }],
            },
          ],
        },
      ],
    };
    expect(adfToBlocks(doc)).toEqual([
      {
        type: 'paragraph',
        runs: [
          { text: 'Read ' },
          { text: 'Response.features', code: true },
          { text: ' in ' },
          { text: 'FetchTourDetailsUseCase', code: true },
          { text: ' - ' },
          { text: 'important', strong: true },
          { text: ', see ' },
          { text: 'the spec', href: 'https://acme.atlassian.net/wiki/spec' },
        ],
      },
    ]);
  });

  it('surfaces panels, expands, checklists and media instead of dropping them', () => {
    const doc = {
      content: [
        {
          type: 'panel',
          attrs: { panelType: 'info' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Inside a panel.' }] }],
        },
        {
          type: 'expand',
          attrs: { title: 'Steps to reproduce' },
          content: [
            {
              type: 'orderedList',
              content: [
                {
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'step one' }] }],
                },
              ],
            },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { state: 'DONE' },
              content: [{ type: 'text', text: 'shipped bit' }],
            },
            {
              type: 'taskItem',
              attrs: { state: 'TODO' },
              content: [{ type: 'text', text: 'open bit' }],
            },
          ],
        },
        { type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'x' } }] },
        { type: 'rule' },
      ],
    };
    expect(adfToBlocks(doc)).toEqual([
      { type: 'paragraph', runs: [{ text: 'Inside a panel.' }] },
      { type: 'heading', level: 4, runs: [{ text: 'Steps to reproduce' }] },
      { type: 'list', ordered: true, items: [[{ text: 'step one' }]] },
      {
        type: 'list',
        ordered: false,
        items: [
          [{ text: '☑ ' }, { text: 'shipped bit' }],
          [{ text: '☐ ' }, { text: 'open bit' }],
        ],
      },
      { type: 'media', label: 'Attachment' },
    ]);
  });

  it('splits plain API-v2 strings into paragraphs and swallows junk', () => {
    expect(adfToBlocks('first chunk\n\nsecond chunk')).toEqual([
      { type: 'paragraph', runs: [{ text: 'first chunk' }] },
      { type: 'paragraph', runs: [{ text: 'second chunk' }] },
    ]);
    expect(adfToBlocks(null)).toEqual([]);
    expect(adfToBlocks({ content: 'nope' })).toEqual([]);
  });
});

describe('parseIssueDetail', () => {
  it('adds description and comments to the ticket', () => {
    const detail = parseIssueDetail({
      ...issue,
      fields: {
        ...issue.fields,
        description: adf('Burst retries hammer /hooks after every push.'),
        comment: {
          total: 8,
          comments: [
            {
              author: emma,
              created: '2026-08-20T10:00:00.000+0000',
              body: adf('Repro’d against staging.'),
            },
            { author: james, created: '2026-08-19T10:00:00.000+0000', body: adf('Agreed on 429.') },
          ],
        },
      },
    });
    expect(detail?.descriptionBlocks).toEqual([
      { type: 'paragraph', runs: [{ text: 'Burst retries hammer /hooks after every push.' }] },
    ]);
    expect(detail?.commentCount).toBe(8);
    expect(detail?.comments).toEqual([
      {
        author: 'Emma Wilson',
        created: '2026-08-20T10:00:00.000+0000',
        body: [{ type: 'paragraph', runs: [{ text: 'Repro’d against staging.' }] }],
      },
      {
        author: 'James Carter',
        created: '2026-08-19T10:00:00.000+0000',
        body: [{ type: 'paragraph', runs: [{ text: 'Agreed on 429.' }] }],
      },
    ]);
  });

  it('keeps links, inline cards and code in comment bodies', () => {
    const detail = parseIssueDetail({
      ...issue,
      fields: {
        ...issue.fields,
        comment: {
          total: 1,
          comments: [
            {
              author: emma,
              created: '2026-08-20T10:00:00.000+0000',
              body: {
                type: 'doc',
                version: 1,
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'Fixed in ' },
                      {
                        type: 'text',
                        text: 'MR !42',
                        marks: [
                          {
                            type: 'link',
                            attrs: { href: 'https://gitlab.com/acme/-/merge_requests/42' },
                          },
                        ],
                      },
                      { type: 'text', text: ', see ' },
                      {
                        type: 'inlineCard',
                        attrs: { url: 'https://acme.atlassian.net/wiki/spec' },
                      },
                      { type: 'text', text: ' and ' },
                      { type: 'text', text: 'retry()', marks: [{ type: 'code' }] },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    });
    expect(detail?.comments).toEqual([
      {
        author: 'Emma Wilson',
        created: '2026-08-20T10:00:00.000+0000',
        body: [
          {
            type: 'paragraph',
            runs: [
              { text: 'Fixed in ' },
              { text: 'MR !42', href: 'https://gitlab.com/acme/-/merge_requests/42' },
              { text: ', see ' },
              {
                text: 'https://acme.atlassian.net/wiki/spec',
                href: 'https://acme.atlassian.net/wiki/spec',
              },
              { text: ' and ' },
              { text: 'retry()', code: true },
            ],
          },
        ],
      },
    ]);
  });

  it('returns null for keyless payloads', () => {
    expect(parseIssueDetail({ fields: {} })).toBeNull();
    expect(parseIssueDetail(null)).toBeNull();
  });
});

describe('parseTransitions', () => {
  it('maps transitions and flags screens', () => {
    const parsed = parseTransitions({
      transitions: [
        { id: '11', name: 'To Do', to: { name: 'To Do', statusCategory: { key: 'new' } } },
        {
          id: '21',
          name: 'In Progress',
          to: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          hasScreen: false,
        },
        {
          id: '31',
          name: 'Done',
          to: { name: 'Done', statusCategory: { key: 'done' } },
          hasScreen: true,
        },
        {
          id: '41',
          name: 'Close',
          to: { name: 'Closed', statusCategory: { key: 'done' } },
          fields: { resolution: { required: true } },
        },
      ],
    });
    // The target status id is what board-column moves match against.
    expect(parsed[1].toStatusId).toBe('3');
    expect(parsed[0].toStatusId).toBeNull();
    expect(parsed.map((t) => [t.id, t.toStatus, t.toCategory, t.hasScreen])).toEqual([
      ['11', 'To Do', 'new', false],
      ['21', 'In Progress', 'indeterminate', false],
      ['31', 'Done', 'done', true],
      ['41', 'Closed', 'done', true],
    ]);
  });

  it('handles junk', () => {
    expect(parseTransitions(null)).toEqual([]);
    expect(parseTransitions({ transitions: [null, { name: 'x' }] })).toEqual([]);
  });
});

describe('parseMyself / parseProjects', () => {
  it('parses the account probe', () => {
    expect(parseMyself(emma)).toEqual(emma);
    expect(parseMyself({})).toBeNull();
  });

  it('parses and sorts projects', () => {
    expect(
      parseProjects({ values: [{ key: 'PROD', name: 'Production' }, { key: 'CORE' }, null] }),
    ).toEqual([
      { key: 'CORE', name: 'CORE' },
      { key: 'PROD', name: 'Production' },
    ]);
    expect(parseProjects(undefined)).toEqual([]);
  });
});

describe('board columns', () => {
  it('finds the first board and maps columns to status ids', () => {
    expect(parseBoardList({ values: [{ id: 7, name: 'PROD board' }, { id: 9 }] })).toBe(7);
    expect(parseBoardList({ values: [] })).toBeNull();
    expect(parseBoardList(null)).toBeNull();

    const columns = parseBoardConfig({
      columnConfig: {
        columns: [
          { name: 'TODO', statuses: [{ id: '1' }, { id: '4' }] },
          { name: 'BLOCKED', statuses: [{ id: '5' }] },
          // A pure backlog lane holds no statuses - nothing can move there.
          { name: 'Backlog', statuses: [] },
          null,
        ],
      },
    });
    expect(columns).toEqual([
      { name: 'TODO', statusIds: ['1', '4'], statuses: [] },
      { name: 'BLOCKED', statusIds: ['5'], statuses: [] },
    ]);
    expect(parseBoardConfig({})).toEqual([]);
  });

  it('resolves status names/categories into the columns when provided', () => {
    const names = parseStatusNames([
      { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
      { id: '5', name: 'Blocked', statusCategory: { key: 'indeterminate' } },
      { junk: true },
    ]);
    expect(names).toEqual({
      '1': { name: 'To Do', category: 'new' },
      '5': { name: 'Blocked', category: 'indeterminate' },
    });
    const columns = parseBoardConfig(
      {
        columnConfig: {
          columns: [{ name: 'BLOCKED', statuses: [{ id: '5' }, { id: '99' }] }],
        },
      },
      names,
    );
    // The unresolvable id (99) stays in statusIds but yields no named status.
    expect(columns).toEqual([
      {
        name: 'BLOCKED',
        statusIds: ['5', '99'],
        statuses: [{ id: '5', name: 'Blocked', category: 'indeterminate' }],
      },
    ]);
    expect(parseStatusNames(null)).toEqual({});
  });
});

describe('normalizeJiraSite', () => {
  it('strips scheme, path and case down to the host', () => {
    expect(normalizeJiraSite('https://acme.atlassian.net/')).toBe('acme.atlassian.net');
    expect(normalizeJiraSite('ACME.atlassian.net')).toBe('acme.atlassian.net');
    expect(normalizeJiraSite('  https://jira.partner.dev/secure/Dashboard.jspa ')).toBe(
      'jira.partner.dev',
    );
  });

  it('rejects non-hosts', () => {
    expect(normalizeJiraSite('')).toBeNull();
    expect(normalizeJiraSite('not a host')).toBeNull();
    expect(normalizeJiraSite('localhost')).toBeNull();
  });
});

describe('withDefaultOrder', () => {
  it('appends the default ordering only when none is present', () => {
    expect(withDefaultOrder('status IN ("Blocked") AND assignee = currentUser()')).toBe(
      'status IN ("Blocked") AND assignee = currentUser() ORDER BY updated DESC',
    );
    // An explicit ORDER BY - any casing - is respected untouched.
    expect(withDefaultOrder('type = Bug order by priority DESC')).toBe(
      'type = Bug order by priority DESC',
    );
    expect(withDefaultOrder('   ')).toBe('');
  });
});

describe('scopeJql', () => {
  it('wraps a plain query', () => {
    expect(scopeJql('assignee = currentUser()', 'PROD')).toBe(
      'project = PROD AND (assignee = currentUser())',
    );
  });

  it('keeps ORDER BY outside the parens', () => {
    expect(scopeJql('component = "payments" ORDER BY updated DESC', 'PROD')).toBe(
      'project = PROD AND (component = "payments") ORDER BY updated DESC',
    );
  });

  it('handles order-by-only and empty queries', () => {
    expect(scopeJql('ORDER BY updated DESC', 'PROD')).toBe('project = PROD ORDER BY updated DESC');
    expect(scopeJql('   ', 'PROD')).toBe('project = PROD');
  });
});
