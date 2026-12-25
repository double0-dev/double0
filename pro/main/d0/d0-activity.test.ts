import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createActivityLog, removedUserNamesIn, type D0ActivityInput } from './d0-activity';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'd0-activity-'));
  file = join(dir, 'agent-activity.jsonl');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const input = (over: Partial<D0ActivityInput> = {}): D0ActivityInput => ({
  sessionId: 's1',
  projectId: 'p1',
  ptyId: 'conversation:s1',
  ns: 'commands',
  verb: 'add',
  text: 'added the command "Dev"',
  ...over,
});

const removed = (name: string, addedBy: string | null) =>
  input({
    verb: 'remove',
    undo: {
      kind: 'command-remove',
      row: {
        id: `id-${name}`,
        projectId: 'p1',
        name,
        command: 'x',
        openPreview: false,
        addedBy,
        createdAt: '2026-11-25T00:00:00.000Z',
      },
    },
  });

describe('the d0 activity log', () => {
  it('lists newest first, folds an Undo in, and survives a torn line', () => {
    const log = createActivityLog({ file });
    const a = log.append(input());
    const b = log.append(input({ text: 'two' }));
    appendFileSync(file, '{"torn');
    expect(log.list().map((e) => e.id)).toEqual([b.id, a.id]);
    log.markUndone(a.id);
    expect(log.find(a.id)?.undoneAt).toEqual(expect.any(String));
  });

  it('keeps its parsed copy for its own writes and re-reads what another writer added', () => {
    const log = createActivityLog({ file });
    log.append(input());
    expect(log.list()).toHaveLength(1);
    // Another process (a second app on the same userData would be refused,
    // but a hand edit or a restore is possible): the files changed, so re-read.
    const other = createActivityLog({ file });
    other.append(input({ text: 'from elsewhere' }));
    expect(log.list().map((e) => e.text)).toEqual(['from elsewhere', 'added the command "Dev"']);
  });

  it('rolls over past its size and reads both files back', () => {
    const log = createActivityLog({ file, maxBytes: 200 });
    for (let i = 0; i < 5; i++) log.append(input({ text: `entry ${i}` }));
    // A fresh reader (the next launch): the current file and the rolled one.
    const texts = createActivityLog({ file, maxBytes: 200 })
      .list()
      .map((e) => e.text);
    expect(texts).toEqual(['entry 4', 'entry 3', 'entry 2']);
  });
});

describe('removedUserNamesIn', () => {
  it("names the user's commands an agent removed and nobody restored, per project", () => {
    const log = createActivityLog({ file });
    log.append(removed('Dev server', null));
    log.append(removed('Agent thing', 'agent:s1'));
    const restored = log.append(removed('Tests', null));
    log.markUndone(restored.id);
    log.append({ ...removed('Elsewhere', null), projectId: 'p2' });
    expect(removedUserNamesIn(log.list(), 'p1')).toEqual(new Set(['dev server']));
  });
});
