import { Worker } from 'node:worker_threads';
import type { Sources } from './indexer';
import type { GlanceResult, InsightsQuery, InsightsResult } from './schema';
import type { FromInsightsWorker, InsightsWorkerData, ToInsightsWorker } from './worker-protocol';

/**
 * Main's handle on the insights worker:
 * started on the first call, ended after `idleMs` with nothing in flight, so
 * its memory comes back between uses. Electron-free, so its test can drive a
 * fake worker.
 */
export const WORKER_IDLE_MS = 60_000;

type WorkerLike = {
  postMessage(msg: ToInsightsWorker): void;
  on(event: 'message', fn: (msg: FromInsightsWorker) => void): unknown;
  on(event: 'error', fn: (err: Error) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  terminate(): Promise<number>;
};

export type InsightsWorkerClient = {
  index(sources: Sources, opts?: { rebuild?: boolean }): Promise<number | null>;
  query(query: InsightsQuery, now: number): Promise<InsightsResult>;
  glance(query: InsightsQuery, now: number): Promise<GlanceResult>;
  cancel(): void;
  dispose(): Promise<void>;
};

export function createInsightsWorkerClient(opts: {
  workerFile: string;
  data: InsightsWorkerData;
  onProgress?: (done: number, total: number) => void;
  idleMs?: number;
  spawn?: (file: string, data: InsightsWorkerData) => WorkerLike;
}): InsightsWorkerClient {
  const spawn =
    opts.spawn ??
    ((file, data) =>
      // An empty execArgv: Electron's flags fail a worker spawn.
      new Worker(file, {
        workerData: data,
        name: 'double0-usage-insights',
        execArgv: [],
      }) as WorkerLike);
  let worker: WorkerLike | null = null;
  let seq = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    if (pending.size || !worker) return;
    idleTimer = setTimeout(() => {
      const w = worker;
      worker = null;
      void w?.terminate();
    }, opts.idleMs ?? WORKER_IDLE_MS);
  };

  const failAll = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  const ensure = (): WorkerLike => {
    if (worker) return worker;
    const w = spawn(opts.workerFile, opts.data);
    worker = w;
    w.on('message', (msg) => {
      if (msg.t === 'progress') {
        opts.onProgress?.(msg.done, msg.total);
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.t === 'error') p.reject(new Error(msg.message));
      else if (msg.t === 'result' || msg.t === 'glance') p.resolve(msg.result);
      else p.resolve(msg.lastIndexed);
      armIdle();
    });
    w.on('error', (err) => {
      if (worker === w) worker = null;
      failAll(err);
    });
    w.on('exit', () => {
      if (worker === w) worker = null;
      failAll(new Error('The usage insights worker stopped'));
    });
    return w;
  };

  const call = <T>(build: (id: number) => ToInsightsWorker): Promise<T> => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    const id = ++seq;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ensure().postMessage(build(id));
    });
  };

  return {
    index: (sources, o = {}) =>
      call<number | null>((id) => ({ t: 'index', id, sources, rebuild: o.rebuild })),
    query: (query, now) => call<InsightsResult>((id) => ({ t: 'query', id, query, now })),
    glance: (query, now) => call<GlanceResult>((id) => ({ t: 'glance', id, query, now })),
    cancel: () => worker?.postMessage({ t: 'cancel' }),
    async dispose() {
      if (idleTimer) clearTimeout(idleTimer);
      const w = worker;
      worker = null;
      failAll(new Error('disposed'));
      await w?.terminate();
    },
  };
}
