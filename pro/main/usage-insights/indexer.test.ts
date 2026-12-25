import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  emptyIndexState,
  indexPass,
  loadIndex,
  readEvents,
  readLinesFrom,
  saveIndex,
} from './indexer';
import { readOpenCodeDb } from './opencode-db';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'insights-indexer-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

const entry = (requestId: string, output: number, cwd = '/work/acme') =>
  JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-20T10:00:00.000Z',
    sessionId: 'sess-1',
    cwd,
    requestId,
    message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: output } },
  }) + '\n';

function claudeDir(): { dir: string; file: string } {
  const dir = join(root, '.claude');
  const project = join(dir, 'projects', '-work-acme');
  mkdirSync(join(project, 'memory'), { recursive: true });
  // Never read: memory notes and tool results are not transcripts.
  writeFileSync(join(project, 'memory', 'notes.jsonl'), entry('mem', 999));
  return { dir, file: join(project, 'sess-1.jsonl') };
}

const outputOf = (store: Awaited<ReturnType<typeof indexPass>>['store']) =>
  [...store.buckets.values()].reduce(
    (n, b) => n + Object.values(b.models).reduce((m, u) => m + u.output, 0),
    0,
  );

describe('readLinesFrom', () => {
  // A file read mid-write: its last line has no newline yet and must be read
  // again, whole, next time - never half now and half later.
  it('leaves a torn last line unconsumed and keeps byte offsets exact', async () => {
    const file = join(root, 'f.jsonl');
    writeFileSync(file, 'ünï\n{"a":1}\n{"b":');
    const lines: string[] = [];
    const offset = await readLinesFrom(file, 0, (l) => lines.push(l));
    expect(lines).toEqual(['ünï', '{"a":1}']);
    expect(offset).toBe(Buffer.byteLength('ünï\n{"a":1}\n'));
    appendFileSync(file, '2}\n');
    const more: string[] = [];
    await readLinesFrom(file, offset, (l) => more.push(l));
    expect(more).toEqual(['{"b":2}']);
  });
});

describe('indexPass', () => {
  it('reads each transcript once, then only what was appended', async () => {
    const { dir, file } = claudeDir();
    writeFileSync(file, entry('r1', 10));
    const sources = { claudeDirs: [dir], codexDirs: [], opencodeDb: null };
    const state = emptyIndexState();
    let pass = await indexPass({ sources, state });
    expect(outputOf(pass.store)).toBe(10);
    expect(state.files[file].offset).toBe(statSync(file).size);

    state.store = pass.store.toState();
    appendFileSync(file, entry('r1', 120) + entry('r2', 5));
    pass = await indexPass({ sources, state });
    // r1's real output replaced its placeholder; r2 added.
    expect(outputOf(pass.store)).toBe(125);
    expect(state.lastIndexed).not.toBeNull();
  });

  it('reads subagent transcripts and marks them', async () => {
    const { dir, file } = claudeDir();
    writeFileSync(file, entry('r1', 10));
    const sub = join(file.replace(/\.jsonl$/, ''), 'subagents');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'agent-1.jsonl'), entry('r2', 7));
    const { store } = await indexPass({
      sources: { claudeDirs: [dir], codexDirs: [], opencodeDb: null },
      state: emptyIndexState(),
    });
    const buckets = [...store.buckets.values()];
    expect(buckets.map((b) => b.subagent).sort()).toEqual([false, true]);
  });

  it('asks for a rebuild when a log shrank (its lines would count twice)', async () => {
    const { dir, file } = claudeDir();
    writeFileSync(file, entry('r1', 10) + entry('r2', 10));
    const state = emptyIndexState();
    await indexPass({ sources: { claudeDirs: [dir], codexDirs: [], opencodeDb: null }, state });
    writeFileSync(file, entry('r3', 1));
    const pass = await indexPass({
      sources: { claudeDirs: [dir], codexDirs: [], opencodeDb: null },
      state,
    });
    expect(pass.rebuild).toBe(true);
  });

  it('reads OpenCode from its database, read-only, and re-reads a session that moved', async () => {
    const db = join(root, 'opencode.db');
    const w = new DatabaseSync(db);
    w.exec(`CREATE TABLE session (id text primary key, parent_id text, directory text);
      CREATE TABLE message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
      CREATE TABLE part (id text primary key, message_id text, session_id text, time_created integer, data text);`);
    w.prepare('INSERT INTO session VALUES (?, ?, ?)').run('ses_1', null, '/work/acme');
    const put = w.prepare('INSERT OR REPLACE INTO message VALUES (?, ?, ?, ?, ?)');
    put.run(
      'a1',
      'ses_1',
      1,
      1,
      JSON.stringify({
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 1, output: 10 },
      }),
    );
    const state = emptyIndexState();
    const sources = { claudeDirs: [], codexDirs: [], opencodeDb: db };
    let pass = await indexPass({ sources, state, readOpenCode: readOpenCodeDb });
    expect(outputOf(pass.store)).toBe(10);
    // The same message completes later: its tokens are replaced, not added.
    put.run(
      'a1',
      'ses_1',
      1,
      2,
      JSON.stringify({
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 1, output: 90 },
      }),
    );
    w.close();
    state.store = pass.store.toState();
    pass = await indexPass({ sources, state, readOpenCode: readOpenCodeDb });
    expect(outputOf(pass.store)).toBe(90);
    expect(state.opencode.cursor).toBe(2);
  });

  it('skips OpenCode when its database cannot be read', async () => {
    const state = emptyIndexState();
    const pass = await indexPass({
      sources: { claudeDirs: [], codexDirs: [], opencodeDb: join(root, 'missing.db') },
      state,
      readOpenCode: readOpenCodeDb,
    });
    expect(pass.store.buckets.size).toBe(0);
  });
});

describe('the index on disk', () => {
  it('round-trips and is private to the user', async () => {
    const state = emptyIndexState();
    state.lastIndexed = 42;
    await saveIndex(join(root, 'ui'), state);
    expect(statSync(join(root, 'ui', 'index.json')).mode & 0o777).toBe(0o600);
    expect((await loadIndex(join(root, 'ui'))).lastIndexed).toBe(42);
  });

  it('starts empty from a missing, broken or older index', async () => {
    expect((await loadIndex(join(root, 'none'))).lastIndexed).toBeNull();
    mkdirSync(join(root, 'old'));
    writeFileSync(join(root, 'old', 'index.json'), JSON.stringify({ version: 0, lastIndexed: 5 }));
    expect((await loadIndex(join(root, 'old'))).lastIndexed).toBeNull();
  });

  it('reads recorded events leniently', async () => {
    writeFileSync(
      join(root, 'events-2026-11.ndjson'),
      '{"t":1,"e":"app","state":"start"}\n{"t":2,"e":"sta\n',
    );
    expect(await readEvents(root)).toEqual([{ t: 1, e: 'app', state: 'start' }]);
  });
});
