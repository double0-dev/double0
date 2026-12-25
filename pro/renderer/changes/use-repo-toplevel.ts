import { useEffect, useState } from 'react';

const known = new Map<string, string | null>();

/**
 * The top of the repo `cwd` is in (`git rev-parse --show-toplevel`), cached per
 * folder. Git names files from there, and a session rooted in a subfolder
 * ("New session here") runs its agent below it - the prompt's paths have to
 * be rewritten from one to the other.
 * Null until known, or when it can't be read.
 */
/** Tests only. */
export function resetRepoTopLevelForTests(): void {
  known.clear();
}

export function useRepoTopLevel(cwd: string | null): string | null {
  const [top, setTop] = useState<string | null>(() => (cwd ? (known.get(cwd) ?? null) : null));
  useEffect(() => {
    if (!cwd) return setTop(null);
    if (known.has(cwd)) return setTop(known.get(cwd) ?? null);
    const repoRoot = window.api?.git?.repoRoot;
    if (typeof repoRoot !== 'function') return setTop(null);
    let live = true;
    void repoRoot(cwd)
      .then((r) => {
        const root = typeof r?.root === 'string' ? r.root : null;
        // Only an answer is remembered: a failed read (git busy, a folder not
        // yet a repo) is asked again next time instead of staying wrong for
        // the window's life (review, 2026-10-06).
        if (root) known.set(cwd, root);
        if (live) setTop(root);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [cwd]);
  return top;
}
