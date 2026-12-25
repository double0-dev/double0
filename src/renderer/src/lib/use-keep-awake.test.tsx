import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useKeepAwake } from './use-keep-awake';

function installBridge(initial: boolean) {
  let listener: ((on: boolean) => void) | null = null;
  let state = initial;
  const keepAwake = {
    get: vi.fn(async () => state),
    set: vi.fn(async (on: boolean) => (state = on)),
    onChanged: vi.fn((cb: (on: boolean) => void) => {
      listener = cb;
      return () => {
        listener = null;
      };
    }),
  };
  (window as unknown as { api: unknown }).api = { keepAwake };
  return { keepAwake, push: (on: boolean) => listener?.(on), listening: () => !!listener };
}

describe('useKeepAwake', () => {
  afterEach(() => {
    delete (window as unknown as { api?: unknown }).api;
  });

  it("reads main's state and flips it on a toggle", async () => {
    const { keepAwake } = installBridge(false);
    const { result } = renderHook(() => useKeepAwake());
    expect(result.current.available).toBe(true);
    await waitFor(() => expect(keepAwake.get).toHaveBeenCalled());
    act(() => result.current.toggle());
    await waitFor(() => expect(result.current.on).toBe(true));
    expect(keepAwake.set).toHaveBeenCalledWith(true);
  });

  // The switch is app-wide: a toggle in another window must light this one.
  it('follows a change made from another window and stops listening on unmount', async () => {
    const bridge = installBridge(true);
    const { result, unmount } = renderHook(() => useKeepAwake());
    await waitFor(() => expect(result.current.on).toBe(true));
    act(() => bridge.push(false));
    expect(result.current.on).toBe(false);
    unmount();
    expect(bridge.listening()).toBe(false);
  });

  it('is unavailable without the bridge', () => {
    const { result } = renderHook(() => useKeepAwake());
    expect(result.current.available).toBe(false);
    act(() => result.current.toggle());
    expect(result.current.on).toBe(false);
  });
});
