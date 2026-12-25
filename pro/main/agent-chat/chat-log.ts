/**
 * On-disk record of a chat session:
 *
 *   <root>/<sessionId>/chunks.jsonl   every AG-UI chunk, one JSON per line
 *   <root>/<sessionId>/meta.json      { acpSessionId } - for `session/load` on the next start
 *
 * The chunk log is the display source of truth: a window that opens the chat
 * replays it through TanStack's `StreamProcessor`. A torn trailing line (the
 * app died mid-write) is skipped, never fatal.
 */
import { appendFile, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StreamChunk } from '@tanstack/ai';

export type ChatMeta = { acpSessionId?: string };

/** Ids are uuids from the session row; anything else must never become a path. */
const SESSION_ID = /^[0-9a-f-]{8,64}$/i;

export function assertChatSessionId(sessionId: string): void {
  if (!SESSION_ID.test(sessionId)) throw new Error('invalid chat session id');
}

/** Parse a JSONL chunk log, skipping blank and torn lines. */
export function parseChunkLog(text: string): StreamChunk[] {
  const out: StreamChunk[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof (parsed as { type?: unknown }).type === 'string'
      ) {
        out.push(parsed as StreamChunk);
      }
    } catch {
      // A torn final line from a crash mid-append: drop it.
    }
  }
  return out;
}

/**
 * A log that ends inside a run (the app quit or crashed mid-turn) would replay
 * as "working" forever. Returns the chunks that close it as an error - empty
 * when the last run is closed.
 */
export function danglingRunCloser(chunks: StreamChunk[], now = Date.now()): StreamChunk[] {
  let open: string | null = null;
  for (const c of chunks) {
    if (c.type === 'RUN_STARTED') open = (c as { runId: string }).runId;
    else if (c.type === 'RUN_FINISHED' || c.type === 'RUN_ERROR') open = null;
  }
  if (open === null) return [];
  const message = 'Interrupted - the app was closed during this turn.';
  // Closed like AcpTranslator.failTurn: the reason, then RUN_FINISHED (not
  // RUN_ERROR, which derails TanStack's processor for the next turn).
  return [
    { type: 'CUSTOM', name: 'double0.error', value: { message }, timestamp: now } as StreamChunk,
    {
      type: 'RUN_FINISHED',
      runId: open,
      threadId: '',
      finishReason: null,
      timestamp: now,
    } as StreamChunk,
  ];
}

export class ChatLog {
  /** Appends are chained so lines never interleave. */
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly root: string,
    private readonly sessionId: string,
    /**
     * Owner-only folder and files (a remote host's `~/.double0/agent-chats` -
     * another user there must not read the conversation).
     */
    private readonly opts: { private?: boolean } = {},
  ) {
    assertChatSessionId(sessionId);
  }

  private get dirMode(): { mode?: number } {
    return this.opts.private ? { mode: 0o700 } : {};
  }

  private get fileMode(): { mode?: number } {
    return this.opts.private ? { mode: 0o600 } : {};
  }

  private get dir(): string {
    return join(this.root, this.sessionId);
  }

  async read(): Promise<StreamChunk[]> {
    await this.writes;
    try {
      return parseChunkLog(await readFile(join(this.dir, 'chunks.jsonl'), 'utf8'));
    } catch {
      return [];
    }
  }

  /**
   * One page of the log from byte `offset` (a host
   * chat's log crosses the bridge in pages, never in one frame): whole lines
   * up to `maxBytes` - at least one line even past it - parsed; `next` the
   * byte offset after the last line returned (null at the end), `size` the
   * file's size at the read. A torn last line is neither returned nor
   * counted: it is read again next time.
   */
  async readPage(
    offset: number,
    maxBytes: number,
  ): Promise<{ chunks: StreamChunk[]; next: number | null; size: number }> {
    await this.writes;
    let file;
    try {
      file = await open(join(this.dir, 'chunks.jsonl'), 'r');
    } catch {
      return { chunks: [], next: null, size: 0 };
    }
    try {
      const size = (await file.stat()).size;
      if (offset >= size) return { chunks: [], next: null, size };
      const parts: Buffer[] = [];
      let read = 0;
      let end = -1;
      // Read `maxBytes`, then on until the first newline when no whole line
      // fit (a 5 MB attachments chunk is one line).
      for (let pos = offset; pos < size;) {
        const want =
          read < maxBytes ? Math.min(maxBytes - read, size - pos) : Math.min(1 << 20, size - pos);
        const buf = Buffer.alloc(want);
        const { bytesRead } = await file.read(buf, 0, want, pos);
        if (bytesRead === 0) break;
        const got = buf.subarray(0, bytesRead);
        const within = read < maxBytes;
        parts.push(got);
        pos += bytesRead;
        read += bytesRead;
        // Within the budget: up to its last whole line. Past it (no whole
        // line fit): up to the FIRST line end - one line, never more.
        const nl = within ? got.lastIndexOf(0x0a) : got.indexOf(0x0a);
        if (nl >= 0) end = read - bytesRead + nl;
        if (read >= maxBytes && end >= 0) break;
      }
      if (end < 0) return { chunks: [], next: null, size };
      const text = Buffer.concat(parts)
        .subarray(0, end + 1)
        .toString('utf8');
      const next = offset + end + 1;
      return { chunks: parseChunkLog(text), next: next >= size ? null : next, size };
    } finally {
      await file.close();
    }
  }

  append(chunks: StreamChunk[]): Promise<void> {
    if (chunks.length === 0) return this.writes;
    const text = chunks.map((c) => JSON.stringify(c)).join('\n') + '\n';
    this.writes = this.writes
      .then(async () => {
        await mkdir(this.dir, { recursive: true, ...this.dirMode });
        await appendFile(join(this.dir, 'chunks.jsonl'), text, {
          encoding: 'utf8',
          ...this.fileMode,
        });
      })
      .catch((error: unknown) => {
        console.error('[agent-chat] log append failed:', error);
      });
    return this.writes;
  }

  async readMeta(): Promise<ChatMeta> {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(this.dir, 'meta.json'), 'utf8'));
      const id = (parsed as { acpSessionId?: unknown })?.acpSessionId;
      return typeof id === 'string' ? { acpSessionId: id } : {};
    } catch {
      return {};
    }
  }

  async writeMeta(meta: ChatMeta): Promise<void> {
    await mkdir(this.dir, { recursive: true, ...this.dirMode });
    await writeFile(join(this.dir, 'meta.json'), JSON.stringify(meta), {
      encoding: 'utf8',
      ...this.fileMode,
    });
  }

  /** Forget the chat entirely (the session was deleted). */
  async remove(): Promise<void> {
    await this.writes;
    await rm(this.dir, { recursive: true, force: true });
  }
}
