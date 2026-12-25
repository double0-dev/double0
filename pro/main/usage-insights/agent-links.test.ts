import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanRecords, seenLinks } from './agent-links';
import type { InsightsEvent } from './schema';

const SESSION = '11111111-1111-4111-8111-111111111111';
const PLUS_TAB = '22222222-2222-4222-8222-222222222222';
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'insights-links-'));
  mkdirSync(join(root, 'claude-sessions'));
  mkdirSync(join(root, 'opencode-sessions'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (events: InsightsEvent[]) => ({
  isSession: async (id: string) => id === SESSION,
  sessionsOfTab: async (tab: string) => (tab === PLUS_TAB ? [SESSION] : []),
  record: (ev: InsightsEvent) => events.push(ev),
  now: () => 7,
});

describe('scanRecords', () => {
  it("links the conversation tab's and a + tab's agent session to their double0 session, once", async () => {
    writeFileSync(join(root, 'claude-sessions', SESSION), 'aaaaaaaa-0000-4000-8000-000000000001\n');
    writeFileSync(join(root, 'claude-sessions', `${SESSION}.transcript`), '/x.jsonl');
    writeFileSync(join(root, 'opencode-sessions', PLUS_TAB), 'ses_abc123');
    const events: InsightsEvent[] = [];
    const seen = new Set<string>();
    expect(await scanRecords(root, seen, deps(events))).toBe(2);
    expect(events).toEqual([
      {
        t: 7,
        e: 'agent',
        agent: 'claude',
        agentSession: 'aaaaaaaa-0000-4000-8000-000000000001',
        session: SESSION,
      },
      { t: 7, e: 'agent', agent: 'opencode', agentSession: 'ses_abc123', session: SESSION },
    ]);
    expect(await scanRecords(root, seen, deps(events))).toBe(0);
    expect(seenLinks(events).size).toBe(2);
  });

  // A /clear moves the record on: the old conversation keeps its link, the
  // new one gets its own.
  it('keeps the old link when the record moves to a new conversation', async () => {
    const events: InsightsEvent[] = [];
    const seen = new Set<string>();
    writeFileSync(join(root, 'claude-sessions', SESSION), 'conv-one-0001');
    await scanRecords(root, seen, deps(events));
    writeFileSync(join(root, 'claude-sessions', SESSION), 'conv-two-0002');
    await scanRecords(root, seen, deps(events));
    expect(events.map((e) => (e.e === 'agent' ? e.agentSession : null))).toEqual([
      'conv-one-0001',
      'conv-two-0002',
    ]);
  });

  it('says nothing for a tab no session lists, or a record that is not an id', async () => {
    writeFileSync(
      join(root, 'claude-sessions', '33333333-3333-4333-8333-333333333333'),
      'conv-0003',
    );
    writeFileSync(join(root, 'claude-sessions', SESSION), 'not an id; rm -rf');
    const events: InsightsEvent[] = [];
    expect(await scanRecords(root, new Set(), deps(events))).toBe(0);
  });
});
