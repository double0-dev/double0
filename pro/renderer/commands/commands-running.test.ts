import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  resetRunningCommandsForTests,
  runningCommands,
  setRunningCommands,
  useRunningCommands,
} from './commands-running';

describe('running commands per session', () => {
  beforeEach(() => resetRunningCommandsForTests());

  it('keeps each session to its own count', () => {
    setRunningCommands('a', 2);
    expect(runningCommands('a')).toBe(2);
    expect(runningCommands('b')).toBe(0);
    expect(runningCommands(null)).toBe(0);
  });

  it('tells a reader when a session starts and stops running commands', () => {
    const { result } = renderHook(() => useRunningCommands('a'));
    expect(result.current).toBe(0);
    act(() => setRunningCommands('a', 1));
    expect(result.current).toBe(1);
    act(() => setRunningCommands('a', 0));
    expect(result.current).toBe(0);
  });

  it('does not wake readers when nothing changed', () => {
    const render = vi.fn();
    renderHook(() => {
      render();
      return useRunningCommands('a');
    });
    const before = render.mock.calls.length;
    act(() => setRunningCommands('b', 0));
    act(() => setRunningCommands('a', 0));
    expect(render.mock.calls.length).toBe(before);
  });
});
