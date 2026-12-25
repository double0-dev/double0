import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventLog, createStatusRecorder, pruneEvents, recordLimits } from './events';
import type { InsightsEvent } from './schema';
import type { UsageAccount } from '../usage/agent-usage-model';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'insights-events-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('createEventLog', () => {
  it('appends batches to a private file per month', async () => {
    const log = createEventLog(dir, { flushMs: 10_000 });
    log.record({ t: new Date(2026, 10, 3).getTime(), e: 'app', state: 'start' });
    log.record({ t: new Date(2026, 11, 1).getTime(), e: 'app', state: 'quit' });
    expect(readdirSync(dir)).toEqual([]);
    await log.flush();
    expect(readdirSync(dir).sort()).toEqual(['events-2026-11.ndjson', 'events-2026-12.ndjson']);
    expect(statSync(join(dir, 'events-2026-11.ndjson')).mode & 0o777).toBe(0o600);
    await log.clear();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('prunes months that ended more than 400 days ago', async () => {
    writeFileSync(join(dir, 'events-2025-01.ndjson'), '');
    writeFileSync(join(dir, 'events-2026-11.ndjson'), '');
    await pruneEvents(dir, new Date(2026, 11, 1).getTime());
    expect(readdirSync(dir)).toEqual(['events-2026-11.ndjson']);
  });
});

describe('createStatusRecorder', () => {
  // The row hook fires on every label and updatedAt write; only a status
  // change is time worth recording.
  it('records a change only, not a repeated status', () => {
    const got: InsightsEvent[] = [];
    const rec = createStatusRecorder(
      {
        record: (e) => got.push(e),
        flush: async () => {},
        clear: async () => {},
        dispose: async () => {},
      },
      () => 7,
    );
    rec.row({ id: 's1', status: 'active', label: 'a' });
    rec.row({ id: 's1', status: 'active', label: 'b' });
    rec.row({ id: 's1', status: 'idle' });
    rec.row({ nonsense: true });
    rec.deleted('s1');
    expect(got).toEqual([
      { t: 7, e: 'status', session: 's1', status: 'active' },
      { t: 7, e: 'status', session: 's1', status: 'idle' },
      { t: 7, e: 'deleted', session: 's1' },
    ]);
  });
});

describe('recordLimits', () => {
  const account = (usedPercent: number, hostId: string | null = null): UsageAccount => ({
    key: 'claude:~/.claude',
    hostId,
    provider: 'claude',
    dir: '~/.claude',
    explicitDir: false,
    label: 'default',
    email: 'emmaw@example.com',
    plan: null,
    windows: [{ id: 'five_hour', label: '5-hour', usedPercent, resetsAt: 1 }],
    updatedAt: 1,
    error: null,
  });

  it('keeps a point when a window moved by a point or more, never a host account', () => {
    const got: InsightsEvent[] = [];
    const on = recordLimits({ record: (e) => got.push(e) }, () => 1);
    on([account(10)]);
    on([account(10.4)]);
    on([account(12)]);
    on([account(50, 'host-1')]);
    expect(got.map((e) => (e.e === 'limit' ? e.percent : null))).toEqual([10, 12]);
  });
});
