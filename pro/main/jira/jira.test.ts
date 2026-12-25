import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * jira.ts holds the per-connection API tokens (encrypted at rest, keyed by the
 * jira_connections row id) and the Jira Cloud HTTP calls. Electron is stubbed
 * - a reversible safeStorage fake and a queued global fetch - but the token
 * store really lands in a temp userData dir, so "the token is not on disk in
 * the clear" is a real assertion.
 */

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));

const USER_DATA = mkdtempSync(join(tmpdir(), 'double0-jira-'));

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
const encryptionAvailable = { value: true };

vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA, isPackaged: false },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  safeStorage: {
    isEncryptionAvailable: () => encryptionAvailable.value,
    encryptString: (s: string) => Buffer.from(`enc:${s}`),
    decryptString: (b: Buffer) => {
      const s = b.toString();
      if (!s.startsWith('enc:')) throw new Error('not our ciphertext');
      return s.slice(4);
    },
  },
}));

/** Queued API replies + a log of what was fetched, for header/body asserts. */
const apiResponses: { status: number; json: unknown }[] = [];
const fetched: { url: string; init: RequestInit }[] = [];
vi.stubGlobal(
  'fetch',
  vi.fn(async (url: string, init: RequestInit) => {
    fetched.push({ url, init });
    const next = apiResponses.shift() ?? { status: 200, json: {} };
    return {
      status: next.status,
      ok: next.status >= 200 && next.status < 300,
      json: async () => next.json,
      text: async () => JSON.stringify(next.json),
    };
  }),
);

const { registerJiraIpc } = await import('./jira');

const frame = { url: 'app://renderer/index.html' };
const trusted = { senderFrame: frame, sender: { mainFrame: frame } };
const foreignFrame = { url: 'https://evil.example.com' };
const untrusted = { senderFrame: foreignFrame, sender: { mainFrame: foreignFrame } };

const invoke = (channel: string, payload: unknown, event: unknown = trusted): unknown => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler(event, payload);
};

const CONNECTION = '00000000-0000-4000-8000-00000000c001';
const emma = { accountId: '5b10a2844c20165700ede21g', displayName: 'Emma Wilson' };
const auth = { connectionId: CONNECTION, site: 'acme.atlassian.net', email: 'emmaw@example.com' };

let dispose: () => void;
beforeAll(() => {
  dispose = registerJiraIpc();
});
afterAll(() => {
  dispose();
  rmSync(USER_DATA, { recursive: true, force: true });
});

beforeEach(() => {
  apiResponses.length = 0;
  fetched.length = 0;
  encryptionAvailable.value = true;
});

const connect = async (): Promise<unknown> => {
  apiResponses.push({ status: 200, json: emma });
  return invoke('jira:connect', { ...auth, site: 'https://ACME.atlassian.net/', token: 'tok-123' });
};

describe('jira:connect', () => {
  it('validates against /myself, stores the token encrypted, returns the account', async () => {
    const res = (await connect()) as { site?: string; account?: unknown; error?: string };
    expect(res.error).toBeUndefined();
    expect(res.site).toBe('acme.atlassian.net');
    expect(res.account).toEqual(emma);
    const req = fetched[0];
    expect(req.url).toBe('https://acme.atlassian.net/rest/api/3/myself');
    expect((req.init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('emmaw@example.com:tok-123').toString('base64')}`,
    );
    const stored = readFileSync(join(USER_DATA, 'jira-tokens.json'), 'utf8');
    expect(stored).not.toContain('tok-123');
    const entry = (JSON.parse(stored) as Record<string, { enc?: string }>)[CONNECTION];
    expect(Buffer.from(entry.enc ?? '', 'base64').toString()).toBe('enc:"tok-123"');
  });

  it('rejects a bad token without storing it', async () => {
    apiResponses.push({ status: 401, json: {} });
    const res = (await invoke('jira:connect', {
      connectionId: 'other-conn',
      site: 'acme.atlassian.net',
      email: 'emmaw@example.com',
      token: 'nope',
    })) as { error?: string };
    expect(res.error).toMatch(/rejected the credentials/);
    const states = (await invoke('jira:tokenStates', { connectionIds: ['other-conn'] })) as {
      states: Record<string, boolean>;
    };
    expect(states.states['other-conn']).toBe(false);
  });

  it('refuses when the keychain is unavailable', async () => {
    encryptionAvailable.value = false;
    const res = (await invoke('jira:connect', { ...auth, token: 'tok' })) as { error?: string };
    expect(res.error).toMatch(/Secure storage/);
  });

  it('rejects an untrusted sender', async () => {
    const res = (await invoke('jira:connect', { ...auth, token: 'tok' }, untrusted)) as {
      error?: string;
    };
    expect(res.error).toBe('Untrusted sender');
  });

  it('rejects junk sites', async () => {
    const res = (await invoke('jira:connect', { ...auth, site: 'not a host', token: 'tok' })) as {
      error?: string;
    };
    expect(res.error).toMatch(/site/);
  });
});

describe('jira:search', () => {
  it('scopes the JQL to the project and parses tickets with the stored token', async () => {
    await connect();
    fetched.length = 0;
    apiResponses.push({
      status: 200,
      json: {
        issues: [
          {
            key: 'PROD-142',
            fields: {
              summary: 'Rate-limit the webhook endpoint',
              status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            },
          },
        ],
      },
    });
    apiResponses.push({ status: 200, json: { count: 12 } });
    const res = (await invoke('jira:search', {
      ...auth,
      jql: 'assignee = currentUser() ORDER BY updated DESC',
      projectKey: 'PROD',
      withCount: true,
    })) as { result?: { tickets: { key: string }[]; total: number }; error?: string };
    expect(res.error).toBeUndefined();
    expect(res.result?.tickets.map((t) => t.key)).toEqual(['PROD-142']);
    // The true total came from the approximate-count round trip.
    expect(res.result?.total).toBe(12);
    const body = JSON.parse(String(fetched[0].init.body)) as { jql: string };
    expect(body.jql).toBe('project = PROD AND (assignee = currentUser()) ORDER BY updated DESC');
    expect(fetched[1].url).toContain('/search/approximate-count');
  });

  it('demands a reconnect when no token is stored for the connection', async () => {
    const res = (await invoke('jira:search', {
      connectionId: 'unknown-conn',
      site: 'acme.atlassian.net',
      email: 'emmaw@example.com',
      jql: 'x',
    })) as { error?: string };
    expect(res.error).toMatch(/reconnect/i);
  });
});

describe('jira:boardColumns', () => {
  it('resolves the project board and maps its columns', async () => {
    await connect();
    fetched.length = 0;
    apiResponses.push({ status: 200, json: { values: [{ id: 7 }] } });
    apiResponses.push({
      status: 200,
      json: {
        columnConfig: {
          columns: [
            { name: 'TODO', statuses: [{ id: '1' }] },
            { name: 'BLOCKED', statuses: [{ id: '5' }] },
          ],
        },
      },
    });
    apiResponses.push({
      status: 200,
      json: [
        { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
        { id: '5', name: 'Blocked', statusCategory: { key: 'indeterminate' } },
      ],
    });
    const res = (await invoke('jira:boardColumns', { ...auth, projectKey: 'PROD' })) as {
      columns?: { name: string; statusIds: string[] }[];
      error?: string;
    };
    expect(res.error).toBeUndefined();
    expect(res.columns).toEqual([
      { name: 'TODO', statusIds: ['1'], statuses: [{ id: '1', name: 'To Do', category: 'new' }] },
      {
        name: 'BLOCKED',
        statusIds: ['5'],
        statuses: [{ id: '5', name: 'Blocked', category: 'indeterminate' }],
      },
    ]);
    expect(fetched[0].url).toBe(
      'https://acme.atlassian.net/rest/agile/1.0/board?projectKeyOrId=PROD&maxResults=1',
    );
    expect(fetched[1].url).toBe('https://acme.atlassian.net/rest/agile/1.0/board/7/configuration');
    expect(fetched[2].url).toBe('https://acme.atlassian.net/rest/api/3/status');
  });

  it('treats a project without a board as empty, not an error', async () => {
    await connect();
    apiResponses.push({ status: 200, json: { values: [] } });
    const res = (await invoke('jira:boardColumns', { ...auth, projectKey: 'PROD' })) as {
      columns?: unknown[];
    };
    expect(res.columns).toEqual([]);
  });
});

describe('jira:transition', () => {
  it('posts the chosen transition', async () => {
    await connect();
    fetched.length = 0;
    apiResponses.push({ status: 204, json: null });
    const res = (await invoke('jira:transition', {
      ...auth,
      key: 'PROD-142',
      transitionId: '21',
    })) as { ok?: boolean; error?: string };
    expect(res.ok).toBe(true);
    expect(fetched[0].url).toBe('https://acme.atlassian.net/rest/api/3/issue/PROD-142/transitions');
    expect(JSON.parse(String(fetched[0].init.body))).toEqual({ transition: { id: '21' } });
  });
});

describe('jira:changedCount', () => {
  it('answers the delta probe with one approximate-count request', async () => {
    await connect();
    fetched.length = 0;
    apiResponses.push({ status: 200, json: { count: 3 } });
    const res = (await invoke('jira:changedCount', {
      ...auth,
      jql: 'project = PROD AND updated >= -2m',
    })) as { count?: number; error?: string };
    expect(res.error).toBeUndefined();
    expect(res.count).toBe(3);
    expect(fetched).toHaveLength(1);
    expect(fetched[0].url).toContain('/search/approximate-count');
    expect(JSON.parse(String(fetched[0].init.body))).toEqual({
      jql: 'project = PROD AND updated >= -2m',
    });
  });
});

describe('jira:disconnect', () => {
  it('forgets the token', async () => {
    await connect();
    const drop = (await invoke('jira:disconnect', { connectionId: CONNECTION })) as {
      ok?: boolean;
    };
    expect(drop.ok).toBe(true);
    const states = (await invoke('jira:tokenStates', { connectionIds: [CONNECTION] })) as {
      states: Record<string, boolean>;
    };
    expect(states.states[CONNECTION]).toBe(false);
  });
});
