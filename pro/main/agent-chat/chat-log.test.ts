import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StreamChunk } from '@tanstack/ai';
import { ChatLog, assertChatSessionId, danglingRunCloser, parseChunkLog } from './chat-log';

const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const chunk = (type: string, extra: Record<string, unknown> = {}): StreamChunk =>
  ({ type, timestamp: 1, ...extra }) as StreamChunk;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-log-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('ChatLog', () => {
  it('appends in order and reads back, even with appends racing', async () => {
    const log = new ChatLog(root, SID);
    void log.append([chunk('RUN_STARTED', { runId: 'r1' })]);
    void log.append([
      chunk('TEXT_MESSAGE_CONTENT', { delta: 'a' }),
      chunk('TEXT_MESSAGE_CONTENT', { delta: 'b' }),
    ]);
    await log.append([chunk('RUN_FINISHED', { runId: 'r1' })]);
    expect((await log.read()).map((c) => c.type)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_CONTENT',
      'RUN_FINISHED',
    ]);
  });

  it('reads an empty log for a chat that never ran', async () => {
    expect(await new ChatLog(root, SID).read()).toEqual([]);
    expect(await new ChatLog(root, SID).readMeta()).toEqual({});
  });

  it('round-trips the ACP session id and forgets everything on remove', async () => {
    const log = new ChatLog(root, SID);
    await log.writeMeta({ acpSessionId: 'acp-1' });
    await log.append([chunk('RUN_STARTED')]);
    expect(await log.readMeta()).toEqual({ acpSessionId: 'acp-1' });
    await log.remove();
    expect(await log.read()).toEqual([]);
    expect(await log.readMeta()).toEqual({});
  });

  it('skips a torn last line from a crash mid-write', async () => {
    mkdirSync(join(root, SID));
    writeFileSync(
      join(root, SID, 'chunks.jsonl'),
      `${JSON.stringify(chunk('RUN_STARTED'))}\n{"type":"TEXT_MES`,
    );
    expect((await new ChatLog(root, SID).read()).map((c) => c.type)).toEqual(['RUN_STARTED']);
  });

  it('refuses a session id that could escape the folder', () => {
    expect(() => new ChatLog(root, '../../etc')).toThrow();
    expect(() => assertChatSessionId('a/b')).toThrow();
    expect(() => assertChatSessionId(SID)).not.toThrow();
  });
});

describe('parseChunkLog', () => {
  it('ignores blank lines and non-chunk JSON', () => {
    expect(parseChunkLog('\n{"x":1}\n42\n{"type":"RUN_STARTED"}\n').map((c) => c.type)).toEqual([
      'RUN_STARTED',
    ]);
  });
});

describe('danglingRunCloser', () => {
  it('closes a run the app quit in the middle of', () => {
    const out = danglingRunCloser(
      [
        chunk('RUN_STARTED', { runId: 'r1' }),
        chunk('RUN_FINISHED', { runId: 'r1' }),
        chunk('RUN_STARTED', { runId: 'r2' }),
      ],
      5,
    );
    expect(out.map((c) => c.type)).toEqual(['CUSTOM', 'RUN_FINISHED']);
    expect(out[1]).toMatchObject({ runId: 'r2' });
  });

  it('adds nothing when the last run ended (finished or failed)', () => {
    expect(
      danglingRunCloser([
        chunk('RUN_STARTED', { runId: 'r1' }),
        chunk('RUN_ERROR', { runId: 'r1' }),
      ]),
    ).toEqual([]);
    expect(danglingRunCloser([])).toEqual([]);
  });
});

describe('ChatLog pages (a host log crosses the bridge in pages)', () => {
  const write = (text: string): void => {
    mkdirSync(join(root, SID), { recursive: true });
    writeFileSync(join(root, SID, 'chunks.jsonl'), text);
  };
  const line = (n: number): string =>
    JSON.stringify(chunk('TEXT_MESSAGE_CONTENT', { delta: `${n}`.repeat(10) }));

  it('reads whole lines up to the budget, then on from where it stopped, to the end', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => line(i));
    write(`${lines.join('\n')}\n`);
    const log = new ChatLog(root, SID);
    const size = Buffer.byteLength(`${lines.join('\n')}\n`);
    const deltas: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await log.readPage(offset, 3 * (lines[0].length + 1) + 5);
      pages += 1;
      expect(page.size).toBe(size);
      deltas.push(...page.chunks.map((c) => (c as { delta: string }).delta));
      if (page.next === null) break;
      // Never in the middle of a line.
      expect(page.next).toBeGreaterThan(offset);
      offset = page.next;
    }
    expect(pages).toBe(4);
    expect(deltas).toEqual(lines.map((_, i) => `${i}`.repeat(10)));
  });

  it('returns one line past the budget rather than none (a 5 MB attachments chunk)', async () => {
    const big = JSON.stringify(
      chunk('CUSTOM', { name: 'double0.attachments', value: 'A'.repeat(5_000_000) }),
    );
    write(`${big}\n${line(1)}\n`);
    const log = new ChatLog(root, SID);
    const first = await log.readPage(0, 64 * 1024);
    expect(first.chunks).toHaveLength(1);
    expect(first.next).toBe(Buffer.byteLength(big) + 1);
    const second = await log.readPage(first.next!, 64 * 1024);
    expect(second.chunks.map((c) => (c as { delta: string }).delta)).toEqual(['1'.repeat(10)]);
    expect(second.next).toBeNull();
  });

  it('neither returns nor counts a torn last line - it is read again next time', async () => {
    write(`${line(1)}\n{"type":"TEXT_MES`);
    const log = new ChatLog(root, SID);
    const page = await log.readPage(0, 1 << 20);
    expect(page.chunks).toHaveLength(1);
    expect(page.next).toBe(line(1).length + 1);
    // From there only the torn line remains: nothing, and the end.
    expect(await log.readPage(page.next!, 1 << 20)).toMatchObject({ chunks: [], next: null });
  });

  it('a missing log and an offset past the end are empty pages', async () => {
    const log = new ChatLog(root, SID);
    expect(await log.readPage(0, 1024)).toEqual({ chunks: [], next: null, size: 0 });
    write(`${line(1)}\n`);
    expect(await log.readPage(10_000, 1024)).toMatchObject({ chunks: [], next: null });
  });
});
