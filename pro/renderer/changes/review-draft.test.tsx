import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetReviewDraftsForTests, useReviewDraft } from './review-draft';
import type { Draft } from './diff-comments';

const draft = (text: string): Draft => ({
  anchor: {
    path: 'src/a.ts',
    base: 'head',
    lines: [{ kind: 'add', oldNo: null, newNo: 3, text: 'x' }],
  },
  text,
  sending: false,
  error: null,
});

beforeEach(() => resetReviewDraftsForTests());

describe('useReviewDraft', () => {
  it('keeps a half-typed comment across the diff view unmounting', () => {
    // The drawer unmounts a file's diff when another file is expanded; the
    // comment used to go with it (review, 2026-10-06).
    const first = renderHook(() => useReviewDraft('s1'));
    act(() => first.result.current[1](draft('half a tho')));
    first.unmount();
    const again = renderHook(() => useReviewDraft('s1'));
    expect(again.result.current[0]?.text).toBe('half a tho');
  });

  it('keeps sessions apart and takes functional updates', () => {
    const a = renderHook(() => useReviewDraft('s1'));
    const b = renderHook(() => useReviewDraft('s2'));
    act(() => a.result.current[1](draft('one')));
    act(() => a.result.current[1]((d) => (d ? { ...d, text: `${d.text}!` } : d)));
    expect(a.result.current[0]?.text).toBe('one!');
    expect(b.result.current[0]).toBeNull();
  });

  it('holds nothing without a session', () => {
    const none = renderHook(() => useReviewDraft(null));
    act(() => none.result.current[1](draft('x')));
    expect(none.result.current[0]).toBeNull();
  });
});
