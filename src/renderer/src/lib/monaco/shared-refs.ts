/**
 * Reference-counted values keyed by string - one Monaco model and one file
 * registration per URI, however many editors show it.
 *
 * Every session view stays mounted, so the same file open in two sessions is
 * two mounted editors on one URI. Each used to register the URI with the
 * file overlay (the second threw "file ... already exists" and took the
 * window down) and dispose the model on unmount while the other editor still
 * showed it. Now the first `acquire` creates, the last `release` disposes.
 */
export interface SharedRef<T> {
  value: T;
  /** True when this acquire made the value (the first holder). */
  created: boolean;
  release(): void;
}

export class SharedRefs<T> {
  private readonly entries = new Map<string, { value: T; refs: number }>();

  constructor(private readonly disposeValue: (value: T) => void) {}

  acquire(key: string, create: () => T): SharedRef<T> {
    let entry = this.entries.get(key);
    const created = !entry;
    if (!entry) {
      entry = { value: create(), refs: 0 };
      this.entries.set(key, entry);
    }
    entry.refs++;
    const held = entry;
    let released = false;
    return {
      value: held.value,
      created,
      release: () => {
        if (released) return;
        released = true;
        held.refs--;
        if (held.refs > 0) return;
        // A later acquire may have replaced the entry only after this one
        // was gone, so only drop the map slot when it is still ours.
        if (this.entries.get(key) === held) this.entries.delete(key);
        this.disposeValue(held.value);
      },
    };
  }

  /** Holders of `key` (0 when none) - for tests. */
  refsOf(key: string): number {
    return this.entries.get(key)?.refs ?? 0;
  }
}
