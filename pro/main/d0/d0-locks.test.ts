import { describe, expect, it } from 'vitest';
import { createKeyedQueue } from './d0-locks';

describe('createKeyedQueue', () => {
  it('runs work for one key one at a time, in order, and other keys at once', async () => {
    const q = createKeyedQueue();
    const log: string[] = [];
    let release: () => void = () => {};
    const first = q.run('p1', async () => {
      log.push('a start');
      await new Promise<void>((r) => (release = r));
      log.push('a end');
      return 'a';
    });
    const second = q.run('p1', async () => {
      log.push('b');
      return 'b';
    });
    const other = q.run('p2', async () => {
      log.push('c');
      return 'c';
    });
    expect(await other).toBe('c');
    expect(log).toEqual(['a start', 'c']);
    release();
    expect(await Promise.all([first, second])).toEqual(['a', 'b']);
    expect(log).toEqual(['a start', 'c', 'a end', 'b']);
  });

  it('keeps going after a failure and forgets idle keys', async () => {
    const q = createKeyedQueue();
    await expect(q.run('k', async () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await q.run('k', async () => 2)).toBe(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(q.size()).toBe(0);
  });
});
