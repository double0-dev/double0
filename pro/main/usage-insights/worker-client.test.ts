import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInsightsWorkerClient } from './worker-client';
import type { FromInsightsWorker, ToInsightsWorker } from './worker-protocol';

afterEach(() => {
  vi.useRealTimers();
});

function fakeWorker() {
  const handlers: Record<string, ((v: never) => void)[]> = {};
  const sent: ToInsightsWorker[] = [];
  const w = {
    sent,
    terminated: false,
    postMessage: (m: ToInsightsWorker) => sent.push(m),
    on: (ev: string, fn: (v: never) => void) => (handlers[ev] ??= []).push(fn),
    terminate: async () => {
      w.terminated = true;
      return 0;
    },
    reply: (m: FromInsightsWorker) => handlers.message?.forEach((fn) => fn(m as never)),
    exit: () => handlers.exit?.forEach((fn) => fn(1 as never)),
  };
  return w;
}

describe('createInsightsWorkerClient', () => {
  // The worker's memory comes back between uses (Performance budget).
  it('starts the worker on first use and ends it after the idle time', async () => {
    vi.useFakeTimers();
    const workers: ReturnType<typeof fakeWorker>[] = [];
    const client = createInsightsWorkerClient({
      workerFile: 'w.js',
      data: { dir: '/tmp/x' },
      idleMs: 1_000,
      spawn: () => {
        const w = fakeWorker();
        workers.push(w);
        return w;
      },
    });
    expect(workers).toHaveLength(0);
    const done = client.index({ claudeDirs: [], codexDirs: [], opencodeDb: null });
    expect(workers).toHaveLength(1);
    workers[0].reply({ t: 'indexed', id: 1, lastIndexed: 5 });
    await expect(done).resolves.toBe(5);
    vi.advanceTimersByTime(999);
    expect(workers[0].terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(workers[0].terminated).toBe(true);
    void client.index({ claudeDirs: [], codexDirs: [], opencodeDb: null });
    expect(workers).toHaveLength(2);
  });

  it('never ends a worker with a call in flight', () => {
    vi.useFakeTimers();
    const w = fakeWorker();
    const client = createInsightsWorkerClient({
      workerFile: 'w.js',
      data: { dir: '/x' },
      idleMs: 10,
      spawn: () => w,
    });
    void client.query({ roots: [], include: null, period: '7d', sessionKeys: {} }, 1);
    vi.advanceTimersByTime(1_000);
    expect(w.terminated).toBe(false);
  });

  it('passes progress on and rejects in-flight calls when the worker dies', async () => {
    const w = fakeWorker();
    const progress = vi.fn();
    const client = createInsightsWorkerClient({
      workerFile: 'w.js',
      data: { dir: '/x' },
      onProgress: progress,
      spawn: () => w,
    });
    const call = client.index({ claudeDirs: [], codexDirs: [], opencodeDb: null });
    w.reply({ t: 'progress', done: 3, total: 9 });
    expect(progress).toHaveBeenCalledWith(3, 9);
    w.exit();
    await expect(call).rejects.toThrow(/stopped/);
  });

  it('turns a worker error reply into a rejection', async () => {
    const w = fakeWorker();
    const client = createInsightsWorkerClient({
      workerFile: 'w.js',
      data: { dir: '/x' },
      spawn: () => w,
    });
    const call = client.query({ roots: [], include: null, period: '7d', sessionKeys: {} }, 1);
    w.reply({ t: 'error', id: 1, message: 'bad' });
    await expect(call).rejects.toThrow('bad');
  });
});
