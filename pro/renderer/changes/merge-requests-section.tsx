import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  GitPullRequest,
  GitPullRequestCreateArrow,
  LoaderCircle,
  type LucideIcon,
} from 'lucide-react';
import { useGit } from './git-context';
import { CreateRequestDialog } from './create-request-dialog';
import { useMergeRequests } from './merge-requests-context';
import {
  branchesLine,
  newMergeRequestUrl,
  pipelineGlyph,
  providerWords,
  rowChip,
  unavailableMessage,
  type MergeRequest,
  type PipelineGlyph,
} from './merge-requests-view';
import { initialsOf } from '@renderer/lib/format';
import { requestOpenSettings } from '@renderer/lib/settings/open-settings';
import { cn } from '@renderer/lib/utils';
import { HoverScrollText } from '@renderer/components/hover-scroll-text';
import type { SectionHandle } from './changes-dock-panel';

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

const CHIP_TONE = {
  muted: 'bg-muted text-foreground-muted',
  success: 'bg-success/15 text-success',
  destructive: 'bg-destructive/15 text-destructive',
} as const;

/**
 * The dock's MERGE REQUESTS (PULL REQUESTS on GitHub) section: one two-line
 * row per open MR - icon · title · `!N`, then `source → target` · chip ·
 * pipeline glyph · author. Clicking a row opens the MR
 * panel and reveals its branch; the header's arrow opens the provider's new
 * merge request page for the checked-out branch.
 */
export function MergeRequestsSection({
  open,
  onToggle,
  query,
  handle,
}: {
  open: boolean;
  onToggle: () => void;
  /** Drag handle props from the dock: the header reorders the section. */
  handle?: SectionHandle;
  /** The dock's ref filter - matches title, number and branches. */
  query: string;
}) {
  const git = useGit();
  const mrs = useMergeRequests();
  const [creating, setCreating] = useState(false);
  if (!mrs) return null;
  const { context, items, selected } = mrs;
  const words = providerWords(context?.provider ?? null);
  const all = items ?? [];
  const q = query.trim().toLowerCase();
  const shown = all.filter(
    (mr) =>
      !q ||
      mr.title.toLowerCase().includes(q) ||
      `${words.sigil}${mr.number}`.includes(q) ||
      mr.sourceBranch.toLowerCase().includes(q) ||
      mr.targetBranch.toLowerCase().includes(q),
  );
  const branch = git.status?.repo && !git.status.detached ? git.status.branch : null;
  const newUrl = branch && context?.available ? newMergeRequestUrl(context, branch) : null;
  const message = unavailableMessage(context);
  const Chevron = open || !!q ? ChevronDown : ChevronRight;

  return (
    <>
      <div className="flex w-full items-center gap-1.5 px-3 pb-1 pt-2">
        <button
          {...handle}
          type="button"
          title="Click to collapse or expand, drag to move the section"
          onClick={onToggle}
          className="flex items-center gap-1.5 text-left"
        >
          <Chevron className="size-[11px] shrink-0 text-foreground-muted" />
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
            {words.section}
          </span>
          {context?.available && (
            <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
              {all.length}
            </span>
          )}
        </button>
        <span className="min-w-0 flex-1" />
        {newUrl && (
          <button
            type="button"
            aria-label={`${words.newItem} for ${branch}`}
            title={`${words.newItem} for ${branch}`}
            onClick={() => setCreating(true)}
            className="text-foreground-muted transition-colors hover:text-foreground"
          >
            <GitPullRequestCreateArrow className="size-3" />
          </button>
        )}
      </div>
      {branch && creating && (
        <CreateRequestDialog open={creating} onOpenChange={setCreating} head={branch} />
      )}
      {(open || !!q) &&
        (message ? (
          <div className="flex flex-col items-start gap-1.5 px-3 pb-2 pl-[26px]">
            <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
              {message}
            </p>
            {(context?.reason === 'not-connected' || context?.reason === 'capability-off') && (
              <button
                type="button"
                onClick={() => requestOpenSettings('integrations')}
                className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-primary hover:underline"
              >
                Open Integrations
              </button>
            )}
          </div>
        ) : (
          <>
            {mrs.error && (
              <p className="px-3 pb-1 pl-[26px] font-mono text-[length:calc(10px*var(--ui-font-scale,1))] leading-snug text-destructive">
                {mrs.error}
              </p>
            )}
            {items == null && context?.available && !mrs.error && (
              <p className="px-3 py-1 pl-[26px] font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
                Loading…
              </p>
            )}
            {items != null && shown.length === 0 && (
              <p className="px-3 py-1 pl-[26px] font-mono text-[length:calc(1em_-_1px)] text-foreground-subtle">
                Nothing open.
              </p>
            )}
            {shown.map((mr) => (
              <MergeRequestRow
                key={mr.number}
                mr={mr}
                sigil={words.sigil}
                selected={selected?.number === mr.number}
                onSelect={() => mrs.select(selected?.number === mr.number ? null : mr)}
              />
            ))}
          </>
        ))}
    </>
  );
}

function MergeRequestRow({
  mr,
  sigil,
  selected,
  onSelect,
}: {
  mr: MergeRequest;
  sigil: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const chip = rowChip(mr);
  const glyph = mr.pipeline ? pipelineGlyph(mr.pipeline.state) : null;
  const Glyph = glyph ? GLYPHS[glyph.icon] : null;
  return (
    <div
      role="button"
      tabIndex={0}
      title={`${mr.title} - ${branchesLine(mr)}`}
      data-hover-scroll-root
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onSelect();
      }}
      className={cn(
        'flex cursor-pointer items-start gap-2 py-[5px] pl-[26px] pr-3',
        selected ? 'bg-accent' : 'hover:bg-muted/40',
      )}
    >
      <GitPullRequest
        className={cn(
          'mt-px size-3 shrink-0',
          selected ? 'text-primary' : mr.draft ? 'text-foreground-subtle' : 'text-success',
        )}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <HoverScrollText
            className={cn(
              'min-w-0 flex-1 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium',
              mr.draft ? 'text-foreground-muted' : 'text-foreground',
            )}
          >
            {mr.title}
          </HoverScrollText>
          <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-subtle">
            {sigil}
            {mr.number}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <HoverScrollText className="min-w-0 flex-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
            {branchesLine(mr)}
          </HoverScrollText>
          {chip && (
            <span
              className={cn(
                'shrink-0 rounded-full px-1.5 py-px text-[length:calc(9px*var(--ui-font-scale,1))] font-semibold',
                CHIP_TONE[chip.tone],
              )}
            >
              {chip.label}
            </span>
          )}
          {glyph && Glyph && (
            <Glyph
              aria-label={`Pipeline ${glyph.label}`}
              className={cn('size-[11px] shrink-0', TONE[glyph.tone])}
            />
          )}
          <span
            title={mr.author.name}
            className="flex size-3.5 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[length:calc(7px*var(--ui-font-scale,1))] font-bold text-foreground-muted"
          >
            {initialsOf(mr.author.name)}
          </span>
        </div>
      </div>
    </div>
  );
}
