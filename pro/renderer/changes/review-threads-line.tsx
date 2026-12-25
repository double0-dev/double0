import { useEffect, useState } from 'react';
import { MessageSquare } from 'lucide-react';
import { useGitOptional } from '@renderer/lib/git/context';
import { cn } from '@renderer/lib/utils';
import { useMergeRequests } from './merge-requests-context';
import {
  openReviewThreads,
  providerWords,
  type MergeRequest,
  type MergeRequestsContext,
} from './merge-requests-view';

const SMALL = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/**
 * "2 open review threads on #42 · View" in the session drawer:
 * the open request of the branch checked out here, read
 * when this mounts and again when the window regains focus. View selects the
 * request and opens the Changes tool on its panel, where the threads are read,
 * answered, sent to the agent and resolved. Nothing shows without such a
 * request or with every thread resolved.
 */
export function ReviewThreadsLine({
  refName,
  onOpen,
  className,
}: {
  refName: string;
  /** Open the Changes tool on this session (the drawer's footer action). */
  onOpen: () => void;
  className?: string;
}) {
  const git = useGitOptional();
  const mrs = useMergeRequests();
  const root = git?.cwd ?? null;
  const branch = git?.status?.repo && !git.status.detached ? git.status.branch : null;
  const eligible = !!root && branch === refName;
  const [found, setFound] = useState<{
    mr: MergeRequest;
    provider: MergeRequestsContext['provider'];
    open: number;
  } | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!eligible || !root || !window.api?.mergeRequests) {
      setFound(null);
      return;
    }
    let alive = true;
    void (async () => {
      const list = await window.api.mergeRequests.list(root);
      if (!alive) return;
      if (!list.items || !list.context?.available) return setFound(null);
      const mr = list.items.find((m) => m.sourceBranch === refName && !m.fromFork);
      if (!mr) return setFound(null);
      const r = await window.api.mergeRequests.threads(root, mr.number);
      if (!alive) return;
      if ('error' in r) return setFound(null);
      setFound({ mr, provider: list.context.provider, open: openReviewThreads(r.threads) });
    })();
    return () => {
      alive = false;
    };
  }, [eligible, root, refName, tick]);

  useEffect(() => {
    const onFocus = (): void => setTick((t) => t + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  if (!eligible || !found || found.open === 0) return null;
  const words = providerWords(found.provider);
  return (
    <div className={cn('flex items-center gap-2', SMALL, className)}>
      <MessageSquare className="size-3 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 truncate text-foreground">
        {found.open} open review {found.open === 1 ? 'thread' : 'threads'} on {words.sigil}
        {found.mr.number}
      </span>
      <button
        type="button"
        onClick={() => {
          mrs?.select(found.mr);
          onOpen();
        }}
        className="shrink-0 font-semibold text-primary hover:underline"
      >
        View
      </button>
    </div>
  );
}
