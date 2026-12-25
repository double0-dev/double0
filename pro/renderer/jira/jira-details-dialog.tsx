import { useEffect, useState } from 'react';
import {
  ChevronDown,
  Loader2,
  Paperclip,
  Play,
  Sparkles,
  SquareArrowOutUpRight,
  TriangleAlert,
} from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@renderer/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { Button } from '@renderer/components/ui/button';
import { cn } from '@renderer/lib/utils';
import { describeBranchChoice, describeWorktreeChoice, useInRepo } from '../tasks/worktree';
import { GitOptionRow } from '../tasks/git-option-row';
import {
  JIRA_STATUS_META,
  useJira,
  type JiraInlineRun,
  type JiraIssueDetail,
  type JiraTextBlock,
  type JiraTicket,
  type JiraTransition,
} from './context';

function relativeDay(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const days = Math.floor((Date.now() - date.getTime()) / 86_400_000);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  return `${String(days)} days ago`;
}

/** Styled inline text: code chips, bold, italic, links (marks can combine). */
function InlineRuns({ runs }: { runs: JiraInlineRun[] }) {
  return (
    <>
      {runs.map((run, i) => {
        if (run.code) {
          return (
            <code
              key={i}
              className="rounded-[4px] border border-border bg-muted px-1 py-px font-mono text-[11px] text-foreground"
            >
              {run.text}
            </code>
          );
        }
        let node: React.ReactNode = run.text;
        if (run.strong) node = <strong className="font-semibold text-foreground">{node}</strong>;
        if (run.em) node = <em>{node}</em>;
        if (run.href) {
          const href = run.href;
          return (
            <button
              key={i}
              type="button"
              onClick={() => window.open(href)}
              className="text-primary hover:underline"
            >
              {node}
            </button>
          );
        }
        return <span key={i}>{node}</span>;
      })}
    </>
  );
}

/**
 * Structural ADF blocks (headings, lists, code, quotes, media placeholders,
 * paragraphs) rendered the way Jira shows them. Shared by the description and
 * every comment so links and code chips survive in both; `size="sm"` is the
 * comment scale.
 */
function TextBlocks({
  blocks,
  size = 'md',
  onOpenInJira,
}: {
  blocks: JiraTextBlock[];
  size?: 'md' | 'sm';
  onOpenInJira: () => void;
}) {
  const body = size === 'sm' ? 'text-xs' : 'text-[12.5px]';
  return (
    <div className={cn('flex flex-col', size === 'sm' ? 'gap-1.5' : 'gap-2')}>
      {blocks.map((block, i) => {
        if (block.type === 'heading') {
          return (
            <p key={i} className={cn('pt-1 font-semibold text-foreground', body)}>
              <InlineRuns runs={block.runs} />
            </p>
          );
        }
        if (block.type === 'list') {
          const List = block.ordered ? 'ol' : 'ul';
          return (
            <List
              key={i}
              className={cn(
                'flex flex-col gap-1 pl-5',
                block.ordered ? 'list-decimal' : 'list-disc',
              )}
            >
              {block.items.map((item, j) => (
                <li key={j} className={cn('leading-relaxed text-foreground-muted', body)}>
                  <InlineRuns runs={item} />
                </li>
              ))}
            </List>
          );
        }
        if (block.type === 'code') {
          return (
            <pre
              key={i}
              className="overflow-x-auto rounded-md border border-border bg-surface px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-foreground-muted"
            >
              {block.text}
            </pre>
          );
        }
        if (block.type === 'quote') {
          return (
            <p
              key={i}
              className={cn(
                'border-l-2 border-border pl-3 leading-relaxed whitespace-pre-wrap text-foreground-muted italic',
                body,
              )}
            >
              <InlineRuns runs={block.runs} />
            </p>
          );
        }
        if (block.type === 'media') {
          return (
            <button
              key={i}
              type="button"
              onClick={onOpenInJira}
              className="flex w-fit items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-[10.5px] text-foreground-muted transition-colors hover:border-border-strong hover:text-foreground"
            >
              <Paperclip className="size-3" /> {block.label} - view in Jira
            </button>
          );
        }
        return (
          <p
            key={i}
            className={cn('leading-relaxed whitespace-pre-wrap text-foreground-muted', body)}
          >
            <InlineRuns runs={block.runs} />
          </p>
        );
      })}
    </div>
  );
}

function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <span className="w-[110px] shrink-0 text-xs text-foreground-subtle">{label}</span>
      <span className="flex min-w-0 items-center gap-2 text-[12.5px] text-foreground">
        {children}
      </span>
    </div>
  );
}

/**
 * Read-only ticket details over the board:
 * status is the ONE editable Jira field (a dropdown of the ticket's live
 * workflow transitions); everything else links out. The footer's Create
 * session is the whole point of the integration - the worktree tick above it
 * decides whether that session gets an isolated worktree + branch (same row
 * as the local task details, same wording).
 */
export function JiraDetailsDialog({
  ticket,
  onClose,
}: {
  ticket: JiraTicket | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={ticket != null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[640px]">
        {ticket && <DetailsBody key={ticket.key} ticket={ticket} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function DetailsBody({ ticket, onClose }: { ticket: JiraTicket; onClose: () => void }) {
  const {
    issueDetail,
    transitionsFor,
    applyTransition,
    openInJira,
    startTicketSession,
    openTicketSession,
    placementByKey,
    sessionsById,
    connection,
    projectPath,
  } = useJira();
  const [detail, setDetail] = useState<JiraIssueDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [transitions, setTransitions] = useState<JiraTransition[]>([]);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);

  useEffect(() => {
    let live = true;
    void issueDetail(ticket.key).then((res) => {
      if (!live) return;
      if ('error' in res) setLoadError(res.error);
      else setDetail(res);
    });
    void transitionsFor(ticket.key).then((t) => {
      if (live) setTransitions(t);
    });
    return () => {
      live = false;
    };
  }, [ticket.key, issueDetail, transitionsFor]);

  const shown = detail ?? ticket;
  const status = JIRA_STATUS_META[shown.statusCategory];
  const placement = placementByKey.get(ticket.key);
  const session = placement?.sessionId ? sessionsById.get(placement.sessionId) : null;

  // Same choice as on a local task card: Create session either cuts an isolated
  // worktree + branch named after the ticket, or runs straight in the project
  // folder - optionally on a new branch. Both off by default (decided
  // 2026-09-29). The probe locks the ticks on non-git projects instead of
  // promising a branch the launch can't deliver.
  const [worktree, setWorktree] = useState(false);
  const [branch, setBranch] = useState(false);
  // Extra context for the agent that does not belong in the ticket itself -
  // appended after the ticket's title + description in the prompt.
  const [extraPrompt, setExtraPrompt] = useState('');
  const inRepo = useInRepo(projectPath);
  const choice = describeWorktreeChoice({
    checked: worktree,
    inRepo,
    // The branch is named after the session, which startTicketSession names
    // from the ticket it is handed - not from the (possibly fresher) detail.
    title: `${ticket.key} ${ticket.summary}`,
    path: null,
    projectPath,
  });
  const wantsWorktree = worktree && !choice.disabled;
  const branchChoice = describeBranchChoice({
    checked: branch,
    inRepo,
    title: `${ticket.key} ${ticket.summary}`,
  });
  const wantsBranch = !wantsWorktree && branch && !branchChoice.disabled;

  const move = async (t: JiraTransition): Promise<void> => {
    if (t.hasScreen) {
      openInJira(ticket.key);
      return;
    }
    setMoving(true);
    setMoveError(null);
    const res = await applyTransition(ticket.key, t.id);
    setMoving(false);
    if (res.error !== undefined) {
      setMoveError(res.error);
      return;
    }
    // Jira's read-back of the ticket when it came (status, updated, …), the
    // move's target otherwise; the board re-fetches either way.
    const moved = res.ticket ?? {
      status: t.toStatus,
      statusId: t.toStatusId,
      statusCategory: t.toCategory,
    };
    setDetail((d) => (d ? { ...d, ...moved } : d));
    setTransitions(await transitionsFor(ticket.key));
  };

  return (
    <div className="flex max-h-[76vh] flex-col gap-3.5">
      <DialogHeader>
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs font-semibold text-foreground-muted">
            {ticket.key}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                disabled={moving}
                className={cn(
                  'flex items-center gap-1 rounded-sm px-2 py-0.5 font-mono text-[10.5px] font-medium',
                  status.chip,
                )}
              >
                {moving ? <Loader2 className="size-2.5 animate-spin" /> : null}
                {shown.status}
                <ChevronDown className="size-2.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-48 bg-surface-elevated">
              {transitions.length === 0 && (
                <DropdownMenuItem disabled>No moves available</DropdownMenuItem>
              )}
              {transitions.map((t) => (
                <DropdownMenuItem key={t.id} onSelect={() => void move(t)}>
                  <span
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      JIRA_STATUS_META[t.toCategory].dot,
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">{t.name}</span>
                  {t.hasScreen && (
                    <SquareArrowOutUpRight className="size-3 shrink-0 text-foreground-subtle" />
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {shown.updated && (
            <span className="font-mono text-[10.5px] text-foreground-subtle">
              updated {relativeDay(shown.updated)}
            </span>
          )}
        </div>
        <DialogTitle className="text-left text-lg leading-snug">{shown.summary}</DialogTitle>
      </DialogHeader>

      {moveError && (
        <p className="flex items-center gap-1.5 font-mono text-[11px] text-destructive">
          <TriangleAlert className="size-3" /> {moveError}
        </p>
      )}
      {loadError && (
        <p className="flex items-center gap-1.5 font-mono text-[11px] text-warning">
          <TriangleAlert className="size-3" /> {loadError}
        </p>
      )}

      {/* Only the content scrolls - the header (and its close button) and the
          footer stay put, and the scrollbar stays clear of both. */}
      <div className="-mr-3 flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto pr-3">
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-medium text-foreground">Description</span>
          {detail == null && loadError == null ? (
            <p className="flex items-center gap-1.5 py-2 font-mono text-[11px] text-foreground-subtle">
              <Loader2 className="size-3 animate-spin" /> loading
            </p>
          ) : (detail?.descriptionBlocks.length ?? 0) === 0 ? (
            <p className="text-[12.5px] text-foreground-subtle">No description.</p>
          ) : (
            <TextBlocks
              blocks={detail?.descriptionBlocks ?? []}
              onOpenInJira={() => openInJira(ticket.key)}
            />
          )}
        </div>

        <div className="h-px bg-border" />

        <div className="flex flex-col gap-2.5">
          <MetaRow label="Assignee">{shown.assignee?.displayName ?? '-'}</MetaRow>
          <MetaRow label="Reporter">{shown.reporter?.displayName ?? '-'}</MetaRow>
          <MetaRow label="Priority">{shown.priority ?? '-'}</MetaRow>
          <MetaRow label="Components">
            {shown.components.length > 0
              ? shown.components.map((c) => (
                  <span
                    key={c}
                    className="rounded-full border border-border bg-input px-2 py-0.5 font-mono text-[10.5px] text-foreground-muted"
                  >
                    {c}
                  </span>
                ))
              : '-'}
          </MetaRow>
          <MetaRow label="Story points">
            {shown.storyPoints != null ? `${String(shown.storyPoints)} SP` : '-'}
          </MetaRow>
          <MetaRow label="Sprint">{shown.sprint ?? '-'}</MetaRow>
        </div>

        {detail && (
          <>
            <div className="h-px bg-border" />
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-foreground">Comments</span>
                <span className="font-mono text-[10.5px] text-foreground-subtle">
                  {detail.commentCount}
                </span>
                <span className="flex-1" />
                <button
                  type="button"
                  onClick={() => openInJira(ticket.key)}
                  className="flex items-center gap-1.5 font-mono text-[11px] text-foreground-muted hover:text-foreground"
                >
                  <SquareArrowOutUpRight className="size-3" /> View all in Jira
                </button>
              </div>
              {detail.comments.length === 0 ? (
                <p className="text-[11.5px] text-foreground-subtle">No comments.</p>
              ) : (
                <div className="flex max-h-40 flex-col gap-3 overflow-y-auto pr-1">
                  {detail.comments.map((comment, i) => (
                    <div key={i} className="flex flex-col gap-0.5">
                      <div className="flex items-baseline gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {comment.author}
                        </span>
                        <span className="font-mono text-[10px] text-foreground-subtle">
                          {relativeDay(comment.created)}
                        </span>
                      </div>
                      <TextBlocks
                        blocks={comment.body}
                        size="sm"
                        onOpenInJira={() => openInJira(ticket.key)}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {/* A worktree always brings its own branch, so the branch tick only
            shows while the worktree is off. */}
        <div className="flex flex-col gap-3.5">
          <GitOptionRow
            label="Create a git worktree for the session"
            checked={worktree}
            choice={choice}
            onCheckedChange={setWorktree}
          />
          {!wantsWorktree && (
            <GitOptionRow
              label="Create a branch for the session"
              checked={branch}
              choice={branchChoice}
              onCheckedChange={setBranch}
            />
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="jira-extra-prompt" className="text-[13px] font-medium text-foreground">
            Additional instructions
          </label>
          <textarea
            id="jira-extra-prompt"
            value={extraPrompt}
            onChange={(e) => setExtraPrompt(e.target.value)}
            placeholder="Optional - appended to the ticket's title and description in the agent prompt. Not saved to Jira."
            rows={3}
            className="min-h-[76px] resize-none rounded-md border border-border bg-input px-3 py-2 text-[length:calc(12.5px*var(--ui-font-scale,1))] text-foreground outline-none transition-colors placeholder:text-foreground-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
          />
        </div>

        {session && (
          <div className="flex items-center gap-2.5 rounded-lg bg-surface px-3.5 py-3">
            <Sparkles className="size-3.5 shrink-0 text-primary" />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="font-mono text-[11.5px] font-medium text-primary">
                {session.agent || 'Session'} · {session.status}
              </span>
              <span className="truncate font-mono text-[10.5px] text-foreground-muted">
                {session.label}
              </span>
            </div>
            <Button variant="outline" size="xs" onClick={() => openTicketSession(ticket.key)}>
              <SquareArrowOutUpRight className="size-3" /> Open session
            </Button>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 pt-1">
        <Button variant="ghost" size="xs" onClick={() => openInJira(ticket.key)}>
          <SquareArrowOutUpRight className="size-3" /> Open in Jira
          {connection && (
            <span className="font-mono text-[10px] text-foreground-subtle">{connection.site}</span>
          )}
        </Button>
        <span className="flex-1" />
        <Button
          size="xs"
          onClick={() => {
            onClose();
            void startTicketSession(ticket, {
              worktree: wantsWorktree,
              branch: wantsBranch,
              ...(extraPrompt.trim() ? { extraPrompt } : {}),
            });
          }}
        >
          <Play className="size-3" /> Create session
        </Button>
      </div>
    </div>
  );
}
