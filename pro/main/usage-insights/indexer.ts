import { createReadStream } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BucketStore, type BucketStoreState } from './buckets';
import { readClaudeLine } from './readers/claude';
import { emptyChatState, readChatLine, type ChatState } from './readers/chat';
import { emptyCodexState, readCodexLine, type CodexState } from './readers/codex';
import {
  readOpenCodeSession,
  type OpenCodeMessageRow,
  type OpenCodePartRow,
  type OpenCodeSessionRow,
} from './readers/opencode';
import type { InsightsEvent, Rec } from './schema';

/**
 * The incremental indexer: every log is read once,
 * then only the bytes past its stored offset. Node only - it runs in the
 * worker and never imports Electron. A torn last line (a file mid-write)
 * stays unconsumed until its newline lands.
 */

/** Bump when the bucket or file state shape changes: the next pass rebuilds. */
export const INDEX_VERSION = 2;

export type Sources = {
  claudeDirs: string[];
  codexDirs: string[];
  opencodeDb: string | null;
  /** `<userData>/agent-chats`: double0's chat sessions' chunk logs. */
  chatRoot?: string | null;
};

type FileState = {
  ino: number;
  size: number;
  offset: number;
  codex?: CodexState;
  chat?: ChatState;
};

export type IndexState = {
  version: number;
  files: Record<string, FileState>;
  opencode: { db: string | null; cursor: number };
  store: BucketStoreState | null;
  lastIndexed: number | null;
};

export const emptyIndexState = (): IndexState => ({
  version: INDEX_VERSION,
  files: {},
  opencode: { db: null, cursor: 0 },
  store: null,
  lastIndexed: null,
});

export const INDEX_FILE = 'index.json';

/** Load the index; a missing, broken or older one starts empty. */
export async function loadIndex(dir: string): Promise<IndexState> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, INDEX_FILE), 'utf8')) as IndexState;
    return parsed && parsed.version === INDEX_VERSION ? parsed : emptyIndexState();
  } catch {
    return emptyIndexState();
  }
}

/** Write the index atomically, private to the user (0600 in a 0700 folder). */
export async function saveIndex(dir: string, state: IndexState): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `${INDEX_FILE}.${process.pid}.tmp`);
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, join(dir, INDEX_FILE));
}

/** Every Claude transcript under a config dir: `projects/**\/*.jsonl`, minus memory and tool results. */
export async function claudeFiles(configDir: string): Promise<string[]> {
  return walk(
    join(configDir, 'projects'),
    (name) => name.endsWith('.jsonl'),
    (name) => name === 'memory' || name === 'tool-results',
  );
}

/** Every chat session's chunk log: `<root>/<session id>/chunks.jsonl`. */
export async function chatFiles(
  root: string,
): Promise<{ path: string; kind: 'chat'; session: string }[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const out: { path: string; kind: 'chat'; session: string }[] = [];
  for (const name of names) {
    if (!/^[0-9a-f-]{8,64}$/i.test(name)) continue;
    const path = join(root, name, 'chunks.jsonl');
    try {
      if ((await stat(path)).isFile()) out.push({ path, kind: 'chat', session: name });
    } catch {
      // No log yet.
    }
  }
  return out;
}

export async function codexFiles(codexHome: string): Promise<string[]> {
  return walk(
    join(codexHome, 'sessions'),
    (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'),
  );
}

async function walk(
  root: string,
  wanted: (name: string) => boolean,
  skipDir: (name: string) => boolean = () => false,
): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!skipDir(e.name)) await visit(p, depth + 1);
      } else if (e.isFile() && wanted(e.name)) out.push(p);
    }
  };
  await visit(root, 0);
  return out;
}

/**
 * Read a file's complete lines from `offset`; returns the offset after the
 * last newline (a torn last line is read again next time).
 */
export async function readLinesFrom(
  path: string,
  offset: number,
  onLine: (line: string) => void,
): Promise<number> {
  let consumed = offset;
  let pending: Buffer = Buffer.alloc(0);
  // Bytes, not text: a newline byte never sits inside a UTF-8 sequence, so
  // offsets stay exact whatever the line holds.
  const stream = createReadStream(path, { start: offset, highWaterMark: 1 << 20 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    const buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let start = 0;
    let nl = buf.indexOf(10, start);
    while (nl !== -1) {
      onLine(buf.toString('utf8', start, nl));
      consumed += nl - start + 1;
      start = nl + 1;
      nl = buf.indexOf(10, start);
    }
    pending = buf.subarray(start);
  }
  return consumed;
}

export type IndexProgress = (done: number, total: number) => void;

export type OpenCodeReader = (
  db: string,
  cursor: number,
) => {
  cursor: number;
  sessions: {
    session: OpenCodeSessionRow;
    messages: OpenCodeMessageRow[];
    parts: OpenCodePartRow[];
  }[];
} | null;

export type IndexPassOptions = {
  sources: Sources;
  state: IndexState;
  progress?: IndexProgress;
  /** Persist mid-pass (offsets survive a quit during the first index). */
  checkpoint?: (state: IndexState, store: BucketStore) => Promise<void>;
  cancelled?: () => boolean;
  readOpenCode?: OpenCodeReader;
  now?: () => number;
};

const yieldNow = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * One indexing pass. Returns the store and whether a file shrank or was
 * replaced (its earlier lines would count twice: the caller rebuilds).
 */
export async function indexPass(
  opts: IndexPassOptions,
): Promise<{ store: BucketStore; rebuild: boolean }> {
  const { state, sources } = opts;
  const store = BucketStore.from(state.store);
  const jobs: { path: string; kind: 'claude' | 'codex' | 'chat'; session?: string }[] = [];
  for (const dir of sources.claudeDirs)
    for (const path of await claudeFiles(dir)) jobs.push({ path, kind: 'claude' });
  for (const dir of sources.codexDirs)
    for (const path of await codexFiles(dir)) jobs.push({ path, kind: 'codex' });
  if (sources.chatRoot) for (const job of await chatFiles(sources.chatRoot)) jobs.push(job);

  let done = 0;
  let lastCheckpoint = Date.now();
  opts.progress?.(0, jobs.length);
  for (const job of jobs) {
    if (opts.cancelled?.()) break;
    let st;
    try {
      st = await stat(job.path);
    } catch {
      done += 1;
      continue;
    }
    const prev = state.files[job.path];
    if (prev && (prev.ino !== st.ino || st.size < prev.offset)) return { store, rebuild: true };
    if (!prev || st.size > prev.offset) {
      const fileState: FileState = prev ?? { ino: st.ino, size: 0, offset: 0 };
      const subagent = /[\\/]subagents[\\/]/.test(job.path);
      const codex = job.kind === 'codex' ? (fileState.codex ?? emptyCodexState()) : undefined;
      const chat = job.kind === 'chat' ? (fileState.chat ?? emptyChatState()) : undefined;
      try {
        fileState.offset = await readLinesFrom(job.path, fileState.offset, (line) => {
          const recs: Rec[] =
            job.kind === 'claude'
              ? readClaudeLine(line, { subagent })
              : job.kind === 'chat'
                ? readChatLine(line, job.session!, chat!)
                : readCodexLine(line, codex!);
          for (const r of recs) store.add(r, job.path);
        });
      } catch {
        // An unreadable file is tried again next pass.
      }
      fileState.size = st.size;
      fileState.ino = st.ino;
      if (codex) fileState.codex = codex;
      if (chat) fileState.chat = chat;
      state.files[job.path] = fileState;
    }
    done += 1;
    opts.progress?.(done, jobs.length);
    await yieldNow();
    if (opts.checkpoint && Date.now() - lastCheckpoint > 5_000) {
      lastCheckpoint = Date.now();
      await opts.checkpoint(state, store);
    }
  }

  const db = sources.opencodeDb;
  if (db && opts.readOpenCode && !opts.cancelled?.()) {
    if (state.opencode.db !== db) state.opencode = { db, cursor: 0 };
    const read = opts.readOpenCode(db, state.opencode.cursor);
    if (read) {
      store.removeSessions('opencode', new Set(read.sessions.map((s) => s.session.id)));
      for (const s of read.sessions)
        for (const r of readOpenCodeSession(s.session, s.messages, s.parts)) store.add(r, db);
      state.opencode.cursor = read.cursor;
    }
  }
  state.lastIndexed = (opts.now ?? Date.now)();
  return { store, rebuild: false };
}

/** Recorded events from every `events-*.ndjson` in `dir`, lenient. */
export async function readEvents(dir: string): Promise<InsightsEvent[]> {
  let names: string[];
  try {
    names = (await readdir(dir))
      .filter((n) => /^(events|links)-\d{4}-\d{2}\.ndjson$/.test(n))
      .sort();
  } catch {
    return [];
  }
  const out: InsightsEvent[] = [];
  for (const name of names) {
    let text: string;
    try {
      text = await readFile(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const ev = JSON.parse(line) as InsightsEvent;
        if (ev && typeof ev.t === 'number' && typeof ev.e === 'string') out.push(ev);
      } catch {
        // A torn line from a crash mid-append.
      }
    }
  }
  return out;
}
