import { describe, expect, it, vi } from 'vitest';
import { SharedRefs } from './shared-refs';

describe('SharedRefs', () => {
  it('creates once and hands the same value to a second holder', () => {
    const refs = new SharedRefs<{ id: number }>(() => {});
    const create = vi.fn(() => ({ id: 1 }));
    const a = refs.acquire('file:///acme/a.ts', create);
    const b = refs.acquire('file:///acme/a.ts', create);
    expect(create).toHaveBeenCalledTimes(1);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.value).toBe(a.value);
    expect(refs.refsOf('file:///acme/a.ts')).toBe(2);
  });

  // The crash: the same file open in two sessions, one tab closed - the
  // model was disposed under the editor still showing it.
  it('disposes only when the last holder releases', () => {
    const dispose = vi.fn();
    const refs = new SharedRefs<string>(dispose);
    const a = refs.acquire('k', () => 'model');
    const b = refs.acquire('k', () => 'other');
    a.release();
    expect(dispose).not.toHaveBeenCalled();
    expect(refs.refsOf('k')).toBe(1);
    b.release();
    expect(dispose).toHaveBeenCalledExactlyOnceWith('model');
    expect(refs.refsOf('k')).toBe(0);
  });

  it('ignores a second release of the same hold', () => {
    const dispose = vi.fn();
    const refs = new SharedRefs<string>(dispose);
    const a = refs.acquire('k', () => 'model');
    const b = refs.acquire('k', () => 'model');
    a.release();
    a.release();
    expect(dispose).not.toHaveBeenCalled();
    b.release();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('creates afresh after the last release', () => {
    const refs = new SharedRefs<number>(() => {});
    let n = 0;
    refs.acquire('k', () => ++n).release();
    const again = refs.acquire('k', () => ++n);
    expect(again.created).toBe(true);
    expect(again.value).toBe(2);
  });
});
