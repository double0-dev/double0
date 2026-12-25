import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetRepoTopLevelForTests, useRepoTopLevel } from './use-repo-toplevel';
import { stubApi } from '@renderer/test-support';

beforeEach(() => resetRepoTopLevelForTests());

describe('useRepoTopLevel', () => {
  it('reads the top once per folder and remembers it', async () => {
    const repoRoot = vi.fn(async () => ({ root: '/repo' }));
    stubApi({ git: { repoRoot } });
    const a = renderHook(() => useRepoTopLevel('/repo/sub'));
    await waitFor(() => expect(a.result.current).toBe('/repo'));
    const b = renderHook(() => useRepoTopLevel('/repo/sub'));
    expect(b.result.current).toBe('/repo');
    expect(repoRoot).toHaveBeenCalledTimes(1);
  });

  it('asks again after a failed read instead of keeping it', async () => {
    // A transient failure used to be cached for the window's life, and every
    // later comment got a guessed path (review, 2026-10-06).
    const repoRoot = vi.fn(async () => ({ error: 'busy' }) as { root?: string });
    stubApi({ git: { repoRoot } });
    const a = renderHook(() => useRepoTopLevel('/repo/sub'));
    await waitFor(() => expect(repoRoot).toHaveBeenCalledTimes(1));
    expect(a.result.current).toBeNull();
    repoRoot.mockResolvedValue({ root: '/repo' });
    const b = renderHook(() => useRepoTopLevel('/repo/sub'));
    await waitFor(() => expect(b.result.current).toBe('/repo'));
  });

  it('is null without a folder', () => {
    expect(renderHook(() => useRepoTopLevel(null)).result.current).toBeNull();
  });
});
