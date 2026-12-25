import {
  ArrowRight,
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { FilePath } from '@renderer/components/file-path';
import { useGit } from './git-context';
import { MergeBar } from './merge-bar';
import { FailedChecksLine } from '../pipelines/failed-checks-line';
import { RequestThreads } from './request-threads';
import { changesKey, useRememberedScroll } from './remembered';
import { fileGlyph, letterClass } from '@renderer/lib/git/glyphs';
import type { GitCommitFile } from '@renderer/lib/git/types';
import {
  mergeRequestRefs,
  pipelineGlyph,
  providerWords,
  type MergeRequest,
  type MergeRequestsContext,
  type PipelineGlyph,
} from './merge-requests-view';
import { initialsOf, relativeShort } from '@renderer/lib/format';
import { useNow } from '@renderer/lib/use-now';
import { cn } from '@renderer/lib/utils';

const GLYPHS: Record<PipelineGlyph['icon'], LucideIcon> = {
  'circle-check': CircleCheck,
  'circle-x': CircleX,
  'loader-circle': LoaderCircle,
  'circle-dashed': CircleDashed,
  'circle-slash': CircleSlash,
};
const TONE: Record<PipelineGlyph['tone'], string> = {
  success: 'text-success',
  destructive: 'text-destructive',
  warning: 'text-warning',
  muted: 'text-foreground-subtle',
};

function Heading({ label, count }: { label: string; count?: string }) {
  return (
    <div className="flex items-center gap-1.5 px-3 pb-1.5 pt-3">
      <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
        {label}
      </span>
      {count && (
        <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
          {count}
        </span>
      )}
    </div>
  );
}

function Line({
  lead,
  children,
  meta,
}: {
  lead: ReactNode;
  children: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2 px-3 py-1">
      {lead}
      <span className="min-w-0 flex-1 truncate text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
        {children}
      </span>
      {meta}
    </div>
  );
}

/**
 * The right-hand panel for a merge request picked in the dock (design:
 * `Screen/…Changes · Merge Requests`, `Label/Changes · Merge requests & tasks`
 * column 2): title, state, author, branches, the pipeline, reviewers with
 * their verdicts, the description and the change size. Its one action is
 * Check out ‹branch› while the branch is not checked out here - approving,
 * commenting and merging stay on the provider (Open on GitLab/GitHub).
 */
/** The merge request's diff as this clone sees it: every file between the
 * source tip and where it left the target. */
type Changes =
  | { state: 'loading' }
  | { state: 'fork' }
  | { state: 'not-fetched' }
  | { state: 'error'; message: string }
  | { state: 'ready'; head: string; base: string; files: GitCommitFile[] };

function Avatar({ name, src }: { name: string; src: string | null }) {
  const [broken, setBroken] = useState(false);
  if (src && !broken) {
    return (
      <img
        src={src}
        alt=""
        onError={() => setBroken(true)}
        className="size-4 shrink-0 rounded-full bg-muted object-cover"
      />
    );
  }
  return (
    <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[length:calc(7px*var(--ui-font-scale,1))] font-bold text-foreground-muted">
      {initialsOf(name)}
    </span>
  );
}

/** The merge bar shows only where the connected account can write. */
const mergeRequestsWritable = (context: MergeRequestsContext | null): boolean =>
  !!context?.available && !!window.api?.mergeRequests?.detail;

export function MergeRequestPanel({
  mr,
  context,
  onClose,
  onOpenFile,
  activePath,
}: {
  mr: MergeRequest;
  context: MergeRequestsContext | null;
  onClose: () => void;
  /** Open one file's diff (head vs the merge-base) in the content area. */
  onOpenFile?: (file: GitCommitFile, range: { head: string; base: string }) => void;
  /** The file whose diff is open, to highlight its row. */
  activePath?: string | null;
}) {
  const git = useGit();
  const now = useNow();
  const words = providerWords(context?.provider ?? null);
  const current = git.status?.repo && !git.status.detached ? git.status.branch : null;
  const checkedOut = current === mr.sourceBranch;
  const localExists = git.refs?.branches.some((b) => b.name === mr.sourceBranch) ?? false;
  const tracking = git.refs?.remotes.find((r) => r.branches.includes(mr.sourceBranch))?.name;
  const glyph = mr.pipeline ? pipelineGlyph(mr.pipeline.state) : null;
  const Glyph = glyph ? GLYPHS[glyph.icon] : null;
  const open = (): void => {
    window.open(mr.url, '_blank');
  };

  // The file list: resolve the two ends from this clone's refs, then list
  // what changed between them. Re-read when the refs move (a fetch brings
  // the branch in, a push moves its tip).
  const { refs, loadMergeBase, loadCommitFiles } = git;
  const ends = mergeRequestRefs(mr, refs?.repo ? refs : null);
  const endsKey = ends ? `${ends.base}..${ends.head}` : null;
  const [changes, setChanges] = useState<Changes>({ state: 'loading' });
  const [tick, setTick] = useState(0);
  // Back on the same MR after the Changes tool closed: where it was scrolled.
  const bodyScroll = useRememberedScroll<HTMLDivElement>(
    changesKey(git.cwd, 'mr', String(mr.number)),
    changes.state !== 'loading',
  );
  useEffect(() => {
    if (mr.fromFork) {
      setChanges({ state: 'fork' });
      return;
    }
    if (!endsKey || !ends) {
      setChanges({ state: refs ? 'not-fetched' : 'loading' });
      return;
    }
    let alive = true;
    setChanges({ state: 'loading' });
    void (async () => {
      const range = await loadMergeBase(ends.base, ends.head);
      if (!alive) return;
      if (!range.head || !range.base) {
        setChanges(
          range.code === 'ENOREF'
            ? { state: 'not-fetched' }
            : { state: 'error', message: range.error ?? 'Could not read the changes' },
        );
        return;
      }
      const listed = await loadCommitFiles(range.head, range.base);
      if (!alive) return;
      setChanges(
        listed.files
          ? { state: 'ready', head: range.head, base: range.base, files: listed.files }
          : { state: 'error', message: listed.error ?? 'Could not read the changes' },
      );
    })();
    return () => {
      alive = false;
    };
    // `ends` is keyed by endsKey; refs only matter through it and the tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mr.number, mr.fromFork, endsKey, tick, refs, loadMergeBase, loadCommitFiles]);

  // A local branch of that name is switched to; otherwise a tracking branch is
  // created from the remote one - fetched first when this clone has never
  // seen it (`switch -c` from a remote-tracking ref also sets the upstream).
  async function checkOut(): Promise<void> {
    if (localExists) {
      void git.checkout(mr.sourceBranch);
      return;
    }
    if (!tracking) {
      const fetched = await git.fetchRemote();
      if (!fetched.ok) return;
    }
    void git.createBranch(mr.sourceBranch, true, `${tracking ?? 'origin'}/${mr.sourceBranch}`);
  }

  return (
    <div className="flex w-full min-w-0 flex-col border-l border-border bg-surface">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
            {words.panel}
          </span>
          <span className="rounded-sm border border-border bg-muted px-1.5 py-px font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
            {words.sigil}
            {mr.number}
          </span>
        </div>
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            aria-label={words.openOn}
            title={words.openOn}
            onClick={open}
            className="text-foreground-muted hover:text-foreground"
          >
            <ExternalLink className="size-[13px]" />
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="text-foreground-muted hover:text-foreground"
          >
            <X className="size-[13px]" />
          </button>
        </div>
      </div>

      <div ref={bodyScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-2 border-b border-border px-3 pb-3.5 pt-3">
          <h3 className="text-[length:calc(14px*var(--ui-font-scale,1))] font-semibold leading-snug text-foreground">
            {mr.title}
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                'flex items-center gap-1 rounded-full border px-[7px] py-px text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold',
                mr.draft
                  ? 'border-border bg-muted text-foreground-muted'
                  : 'border-success bg-success/10 text-success',
              )}
            >
              <GitPullRequest className="size-2.5" />
              {mr.draft ? 'Draft' : 'Open'}
            </span>
            <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
              {mr.author.name}
              {mr.createdAt ? ` · opened ${relativeShort(new Date(mr.createdAt), now)} ago` : ''}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground">
            <GitBranch className="size-[11px] shrink-0 text-foreground-muted" />
            <span className="truncate">{mr.sourceBranch}</span>
            <ArrowRight className="size-[11px] shrink-0 text-foreground-subtle" />
            <span className="truncate">{mr.targetBranch}</span>
          </div>
        </div>

        {mr.pipeline && glyph && Glyph && (
          <>
            <Heading label="PIPELINE" />
            <Line lead={<Glyph className={cn('size-3 shrink-0', TONE[glyph.tone])} />}>
              {mr.pipeline.label ? `${mr.pipeline.label} ${glyph.label}` : `Checks ${glyph.label}`}
            </Line>
          </>
        )}

        {mr.reviewers.length > 0 && (
          <>
            <Heading
              label="REVIEWERS"
              count={
                mr.approvals.required != null
                  ? `${mr.approvals.given} / ${mr.approvals.required}`
                  : undefined
              }
            />
            {mr.reviewers.map((r) => (
              <Line
                key={r.login}
                lead={<Avatar name={r.name} src={r.avatarUrl} />}
                meta={
                  r.state === 'approved' ? (
                    <span className="flex items-center gap-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-success">
                      <Check className="size-[11px]" />
                      Approved
                    </span>
                  ) : r.state === 'changes-requested' ? (
                    <span className="flex items-center gap-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-destructive">
                      <CircleAlert className="size-[11px]" />
                      Changes requested
                    </span>
                  ) : (
                    <span className="flex items-center gap-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                      <CircleDashed className="size-[11px]" />
                      Waiting
                    </span>
                  )
                }
              >
                {r.name}
              </Line>
            ))}
          </>
        )}

        {mr.description.trim() && (
          <>
            <Heading label="DESCRIPTION" />
            <p className="line-clamp-[12] whitespace-pre-wrap px-3 pb-1 text-[length:calc(12px*var(--ui-font-scale,1))] leading-relaxed text-foreground-muted">
              {mr.description.trim()}
            </p>
          </>
        )}

        <Heading
          label="CHANGES"
          count={changes.state === 'ready' ? String(changes.files.length) : undefined}
        />
        {mr.stats && (
          <Line
            lead={<GitCommitHorizontal className="size-3 shrink-0 text-foreground-muted" />}
            meta={
              <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
                +{mr.stats.additions} −{mr.stats.deletions}
              </span>
            }
          >
            {`${mr.stats.commits} commit${mr.stats.commits === 1 ? '' : 's'} · ${mr.stats.files} file${
              mr.stats.files === 1 ? '' : 's'
            }`}
          </Line>
        )}
        {changes.state === 'fork' ? (
          <p className="px-3 py-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
            {`A fork's files show on ${context?.provider === 'github' ? 'GitHub' : 'GitLab'}.`}
          </p>
        ) : changes.state === 'loading' ? (
          <p className="px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
            Loading…
          </p>
        ) : changes.state === 'not-fetched' ? (
          <div className="flex flex-col items-start gap-2 px-3 py-1.5">
            <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
              {`${mr.sourceBranch} is not on this clone yet - fetch to list its files.`}
            </p>
            <button
              type="button"
              disabled={git.busy != null}
              onClick={() => void git.fetchRemote().then(() => setTick((t) => t + 1))}
              className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:border-border-strong disabled:opacity-50"
            >
              <RefreshCw className={cn('size-3', git.busy === 'fetch' && 'animate-spin')} />
              Fetch
            </button>
          </div>
        ) : changes.state === 'error' ? (
          <p className="break-words px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-destructive">
            {changes.message}
          </p>
        ) : changes.files.length === 0 ? (
          <p className="px-3 py-1 font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
            No file changes.
          </p>
        ) : (
          <div className="pb-2">
            {changes.files.map((f) => {
              const { icon: Icon, iconClass } = fileGlyph(f.letter);
              const openFile = (): void =>
                onOpenFile?.(f, { head: changes.head, base: changes.base });
              return (
                <div
                  key={f.path}
                  role="button"
                  tabIndex={0}
                  title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
                  onClick={openFile}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openFile();
                    }
                  }}
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-1.5 py-1 pl-3 pr-3 text-left outline-none',
                    activePath === f.path ? 'bg-accent' : 'hover:bg-muted/40',
                  )}
                >
                  <Icon className={cn('size-3 shrink-0', iconClass)} />
                  <FilePath
                    path={f.path}
                    muted={f.letter === 'D'}
                    className="min-w-0 flex-1 font-mono font-medium"
                  />
                  <span
                    className={cn(
                      'shrink-0 font-mono text-[length:calc(1em_-_1px)] font-bold',
                      letterClass(f.letter),
                    )}
                  >
                    {f.letter}
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {mergeRequestsWritable(context) && <RequestThreads mr={mr} context={context} />}
      </div>

      {mergeRequestsWritable(context) && (
        <div className="flex shrink-0 flex-col gap-2 border-t border-border p-3">
          {mr.pipeline?.state === 'failed' && <FailedChecksLine refName={mr.sourceBranch} />}
          <MergeBar mr={mr} context={context} />
        </div>
      )}
      <div className="flex shrink-0 flex-col gap-2 border-t border-border p-3">
        {mr.fromFork ? (
          <>
            <button
              type="button"
              onClick={open}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary-hover"
            >
              <ExternalLink className="size-[13px]" />
              {words.openOn}
            </button>
            <p className="text-center text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
              {`From a fork - ${mr.sourceBranch} is not on this repository's origin.`}
            </p>
          </>
        ) : checkedOut ? (
          <>
            <button
              type="button"
              onClick={open}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary-hover"
            >
              <ExternalLink className="size-[13px]" />
              {words.openOn}
            </button>
            <p className="text-center text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
              Checked out here - review and approve on{' '}
              {context?.provider === 'github' ? 'GitHub' : 'GitLab'}.
            </p>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={git.busy != null}
              onClick={() => void checkOut()}
              className="flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
            >
              <GitBranch className="size-[13px]" />
              {`Check out ${mr.sourceBranch}`}
            </button>
            <p className="text-center text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
              {localExists
                ? `Switches to your local ${mr.sourceBranch}.`
                : `Fetches ${tracking ?? 'origin'}/${mr.sourceBranch} and switches to it.`}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
