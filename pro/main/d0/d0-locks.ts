/**
 * One at a time per key:
 * two `d0 commands add` of one name raced past the clash check,
 * two adds at 199 past the 200 cap, and two quick `run`s of one command typed
 * it into a shell twice. Work for a key waits for the work before it; other
 * keys run at once. Pure.
 */
export function createKeyedQueue(): {
  run: <T>(key: string, work: () => Promise<T>) => Promise<T>;
  /** Keys with work queued or running (tests). */
  size: () => number;
} {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run(key, work) {
      const before = tails.get(key) ?? Promise.resolve();
      const mine = before.then(work, work);
      const tail = mine.catch(() => {});
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return mine;
    },
    size: () => tails.size,
  };
}
