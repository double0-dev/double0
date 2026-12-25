import { parentPort, workerData } from 'node:worker_threads';
import { BucketStore } from './buckets';
import {
  emptyIndexState,
  indexPass,
  loadIndex,
  readEvents,
  saveIndex,
  type IndexState,
} from './indexer';
import { readOpenCodeDb } from './opencode-db';
import { runGlance, runQuery } from './query';
import type { FromInsightsWorker, InsightsWorkerData, ToInsightsWorker } from './worker-protocol';

/**
 * The usage insights worker thread (its own electron-vite entry,
 * out/main/usage-insights-worker.js): indexes the
 * agents' logs and answers queries, so main never reads a log and a reply
 * carries summed rows only. Started by worker-client.ts on first use and
 * ended after 60 s idle. Never import Electron here.
 */
const port = parentPort;
if (!port) throw new Error('insights-worker.ts runs only as a worker thread');
const { dir } = workerData as InsightsWorkerData;
const send = (msg: FromInsightsWorker): void => port.postMessage(msg);

let state: IndexState | null = null;
let store: BucketStore | null = null;
let cancelled = false;
/** One thing at a time: an index pass and a query never interleave. */
let chain: Promise<unknown> = Promise.resolve();

const ensureState = async (): Promise<IndexState> => (state ??= await loadIndex(dir));

const persist = async (s: IndexState, st: BucketStore): Promise<void> => {
  s.store = st.toState();
  await saveIndex(dir, s);
};

async function runIndex(msg: Extract<ToInsightsWorker, { t: 'index' }>): Promise<void> {
  cancelled = false;
  let s = await ensureState();
  if (msg.rebuild) s = state = emptyIndexState();
  for (let attempt = 0; attempt < 2; attempt++) {
    const pass = await indexPass({
      sources: msg.sources,
      state: s,
      readOpenCode: readOpenCodeDb,
      progress: (done, total) => send({ t: 'progress', done, total }),
      checkpoint: persist,
      cancelled: () => cancelled,
    });
    store = pass.store;
    if (!pass.rebuild) break;
    // A log shrank or was replaced: its lines would count twice - start over.
    s = state = emptyIndexState();
  }
  if (store) await persist(s, store);
  send({ t: 'indexed', id: msg.id, lastIndexed: s.lastIndexed });
}

async function runQueryMsg(
  msg: Extract<ToInsightsWorker, { t: 'query' | 'glance' }>,
): Promise<void> {
  const s = await ensureState();
  store ??= BucketStore.from(s.store);
  const events = await readEvents(dir);
  if (msg.t === 'glance') {
    send({
      t: 'glance',
      id: msg.id,
      result: runGlance({
        buckets: store.buckets.values(),
        query: msg.query,
        events,
        now: msg.now,
      }),
    });
    return;
  }
  send({
    t: 'result',
    id: msg.id,
    result: runQuery({ buckets: store.buckets.values(), query: msg.query, events, now: msg.now }),
  });
}

port.on('message', (msg: ToInsightsWorker) => {
  if (msg.t === 'cancel') {
    cancelled = true;
    return;
  }
  chain = chain
    .then(() => (msg.t === 'index' ? runIndex(msg) : runQueryMsg(msg)))
    .catch((err: unknown) =>
      send({ t: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) }),
    );
});
