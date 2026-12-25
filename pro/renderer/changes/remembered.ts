import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type RefCallback,
  type SetStateAction,
} from 'react';

/**
 * Changes-tool state that outlives its component. Opening another rail tool
 * (Sessions, say) closes the Changes overlay and unmounts every part of it, so
 * plain `useState` lost the commit message being typed, filters, expanded
 * sections and every list's scroll offset. These hooks keep them in renderer
 * memory, keyed by the caller (always starting with the repo - `changesKey`),
 * for this window's life: a reload starts fresh.
 */

/** Keys remembered at most - the least recently written is forgotten first. */
const CAP = 500;

const values = new Map<string, unknown>();
const listeners = new Map<string, Set<() => void>>();

function write(key: string, value: unknown): void {
  values.delete(key);
  values.set(key, value);
  if (values.size > CAP) {
    const oldest = values.keys().next().value;
    if (oldest !== undefined) values.delete(oldest);
  }
  for (const fn of listeners.get(key) ?? []) fn();
}

/** The key prefix for one repo's (or checkout's) state. */
export function changesKey(cwd: string | null, ...parts: string[]): string {
  return [cwd ?? '', ...parts].join(' ');
}

const MISSING = Symbol('missing');

/**
 * `useState` whose value lives under `key`: a remount (or another mounted copy
 * with the same key) reads what was last set. `initial` is the value until the
 * first set, and the value for every key never set.
 */
export function useRememberedState<T>(
  key: string,
  initial: T,
): [T, (action: SetStateAction<T>) => void] {
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const subscribe = useCallback(
    (onChange: () => void) => {
      let set = listeners.get(key);
      if (!set) listeners.set(key, (set = new Set()));
      set.add(onChange);
      return () => {
        set.delete(onChange);
        if (set.size === 0) listeners.delete(key);
      };
    },
    [key],
  );
  const stored = useSyncExternalStore(subscribe, () =>
    values.has(key) ? values.get(key) : MISSING,
  );
  const value = stored === MISSING ? initial : (stored as T);
  const set = useCallback(
    (action: SetStateAction<T>): void => {
      const prev = values.has(key) ? (values.get(key) as T) : initialRef.current;
      const next = typeof action === 'function' ? (action as (prev: T) => T)(prev) : (action as T);
      if (values.has(key) && Object.is(prev, next)) return;
      write(key, next);
    },
    [key],
  );
  return [value, set];
}

/**
 * `useRef` whose `.current` lives under `key` - bookkeeping a handler or an
 * effect reads (what a prefill wrote, say) that must agree with remembered
 * state after a remount. Writing it renders nothing, as with a ref.
 */
export function useRememberedRef<T>(key: string, initial: T): { current: T } {
  const initialRef = useRef(initial);
  return useMemo(
    () => ({
      get current(): T {
        return values.has(key) ? (values.get(key) as T) : initialRef.current;
      },
      set current(next: T) {
        values.delete(key);
        values.set(key, next);
      },
    }),
    [key],
  );
}

type Offset = { top: number; left: number };
const offsets = new Map<string, Offset>();

/**
 * Attach to a scroll container: it opens at the offset last seen under `key`
 * (the top for a key never scrolled). `ready` = its content is on the page -
 * an offset applied to a list still loading would be clamped to nothing - and
 * the offset is applied once per key, so a refresh never moves the reader.
 */
export function useRememberedScroll<E extends HTMLElement>(
  key: string,
  ready = true,
): RefCallback<E> {
  const el = useRef<E | null>(null);
  // The key whose offset is on the element; until it is, nothing records -
  // the clamp while another key's content swaps in must not land under it.
  const applied = useRef<string | null>(null);
  const keyRef = useRef(key);
  keyRef.current = key;
  const readyRef = useRef(ready);
  readyRef.current = ready;

  const apply = useCallback((node: E, k: string): void => {
    applied.current = k;
    const saved = offsets.get(k);
    node.scrollTop = saved?.top ?? 0;
    node.scrollLeft = saved?.left ?? 0;
  }, []);

  // Another key, or the content just landed.
  useLayoutEffect(() => {
    const node = el.current;
    if (node && ready && applied.current !== key) apply(node, key);
  }, [key, ready, apply]);

  return useCallback(
    (node: E | null) => {
      el.current = node;
      if (!node) return;
      // A fresh element (a list rendered only once its data came) starts over.
      applied.current = null;
      if (readyRef.current) apply(node, keyRef.current);
      const onScroll = (): void => {
        const k = keyRef.current;
        // A hidden copy (a session view kept mounted behind another) has no
        // box; a scroll it fires must not overwrite the visible copy's offset.
        if (applied.current !== k || node.clientHeight === 0) return;
        offsets.delete(k);
        offsets.set(k, { top: node.scrollTop, left: node.scrollLeft });
        if (offsets.size > CAP) {
          const oldest = offsets.keys().next().value;
          if (oldest !== undefined) offsets.delete(oldest);
        }
      };
      node.addEventListener('scroll', onScroll, { passive: true });
      return () => node.removeEventListener('scroll', onScroll);
    },
    [apply],
  );
}

/** Test seam: forget everything. */
export function resetRemembered(): void {
  values.clear();
  offsets.clear();
}
