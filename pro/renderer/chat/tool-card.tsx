import { memo, useContext, useMemo, useState } from 'react';
import {
  Check,
  ChevronRight,
  CircleDashed,
  ExternalLink,
  FilePen,
  FileSearch,
  FileText,
  Globe,
  Loader2,
  SquareTerminal,
  Trash2,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { lineDiff } from './line-diff';
import {
  highlightCodeLines,
  languageForPath,
  type CodeRun,
} from '@renderer/lib/markdown/highlight';
import { WorkspaceLayoutContext } from '@renderer/lib/workspace/layout-context';
import { toolCommand, toolDiffs, toolHeadline, toolInput, type ToolDiff } from './tool-view';
import { hunkRuns, toolOutputView, type CodeLine, type PatchFile } from './tool-output';
import { cn } from '@renderer/lib/utils';
import type { ChatToolDetail } from '../../main/agent-chat/acp-translate';

const KIND_ICON: Record<string, LucideIcon> = {
  read: FileText,
  edit: FilePen,
  delete: Trash2,
  move: FilePen,
  search: FileSearch,
  execute: SquareTerminal,
  fetch: Globe,
};

/**
 * One tool call: kind icon, headline, live status; expands to the agent's
 * input, the files it touched, inline diffs and the output.
 */
export const ToolCard = memo(function ToolCard({
  id,
  name,
  args,
  detail,
  output,
}: {
  id: string;
  name: string;
  args: string;
  detail?: ChatToolDetail;
  output: string | null;
}) {
  const diffs = useMemo(() => toolDiffs(detail), [detail]);
  const [open, setOpen] = useState(false);
  const status = detail?.status ?? (output !== null ? 'completed' : 'pending');
  const Icon = KIND_ICON[detail?.kind ?? name] ?? Wrench;
  const headline = toolHeadline(name, args, detail);
  const input = toolInput(args, detail);
  const command = toolCommand(input);
  return (
    <div
      data-tool-call={id}
      className="overflow-hidden rounded-md border border-border bg-surface text-[length:calc(12px*var(--ui-font-scale,1))]"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left outline-none transition-colors hover:bg-muted/60 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRight
          className={cn(
            'size-3 shrink-0 text-foreground-subtle transition-transform',
            open && 'rotate-90',
          )}
        />
        <Icon className="size-3.5 shrink-0 text-foreground-muted" />
        <span className="chat-code min-w-0 flex-1 truncate text-foreground">{headline}</span>
        {diffs.length > 0 && <DiffStat diffs={diffs} />}
        <StatusIcon status={status} />
      </button>
      {/* An edit's change shows at once, as the terminal shows it; the card
          opens for the rest (locations, output). */}
      {diffs.length > 0 && (
        <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
          {diffs.map((d) => (
            <DiffBlock key={d.path} diff={d} />
          ))}
        </div>
      )}
      {open && (
        <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
          {command && (
            <pre className="chat-code overflow-x-auto whitespace-pre-wrap rounded bg-muted px-2 py-1.5 text-foreground">
              $ {command}
            </pre>
          )}
          {detail?.locations && detail.locations.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {detail.locations.map((l) => (
                <span
                  key={`${l.path}:${l.line ?? ''}`}
                  className="chat-code rounded bg-muted px-1.5 py-0.5 text-foreground-muted"
                >
                  {l.path}
                  {l.line ? `:${l.line}` : ''}
                </span>
              ))}
            </div>
          )}
          {!command && diffs.length === 0 && input !== null && (
            <pre className="chat-code max-h-48 overflow-auto whitespace-pre-wrap rounded bg-muted px-2 py-1.5 text-foreground-muted">
              {JSON.stringify(input, null, 2)}
            </pre>
          )}
          {output && (
            <ToolOutput
              output={output}
              failed={status === 'failed'}
              kind={detail?.kind}
              command={command}
              paths={detail?.locations?.map((l) => l.path) ?? []}
            />
          )}
        </div>
      )}
    </div>
  );
});

function StatusIcon({ status }: { status: string }) {
  switch (status) {
    case 'completed':
      return <Check aria-label="Done" className="size-3.5 shrink-0 text-success" />;
    case 'failed':
      return <X aria-label="Failed" className="size-3.5 shrink-0 text-destructive" />;
    case 'interrupted':
      return <X aria-label="Interrupted" className="size-3.5 shrink-0 text-foreground-subtle" />;
    case 'in_progress':
      return (
        <Loader2 aria-label="Running" className="size-3.5 shrink-0 animate-spin text-primary" />
      );
    default:
      return (
        <CircleDashed aria-label="Pending" className="size-3.5 shrink-0 text-foreground-subtle" />
      );
  }
}

function DiffStat({ diffs }: { diffs: ToolDiff[] }) {
  const stat = useMemo(
    () =>
      diffs.reduce(
        (acc, d) => {
          const r = lineDiff(d.oldText, d.newText);
          return { added: acc.added + r.added, removed: acc.removed + r.removed };
        },
        { added: 0, removed: 0 },
      ),
    [diffs],
  );
  return (
    <span className="chat-code shrink-0">
      <span className="text-success">+{stat.added}</span>{' '}
      <span className="text-destructive">-{stat.removed}</span>
    </span>
  );
}

/** A file's change as unified-diff hunks, git-style. */
export function DiffBlock({ diff }: { diff: ToolDiff }) {
  const result = useMemo(() => lineDiff(diff.oldText, diff.newText), [diff]);
  const tokens = useDiffTokens(diff, result.tooLarge);
  // Additions and context color from the new text, deletions from the old.
  const runs = useMemo(
    () =>
      result.hunks.map((h) =>
        tokens
          ? h.lines.map((l) =>
              l.kind === 'del' ? tokens.old[(l.oldNo ?? 0) - 1] : tokens.new[(l.newNo ?? 0) - 1],
            )
          : null,
      ),
    [result, tokens],
  );
  const layout = useContext(WorkspaceLayoutContext);
  // ACP paths are absolute; open in an editor tab when there is a workspace.
  // Windows' `C:\…` and UNC `\\server\…` paths too (review, 2026-10-06).
  const canOpen = !!layout && /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(diff.path);
  return (
    <div className="overflow-hidden rounded border border-border">
      <div className="chat-code flex items-center gap-2 bg-muted px-2 py-1 text-foreground-muted">
        <span className="min-w-0 flex-1 truncate">{diff.path}</span>
        <span className="shrink-0">
          <span className="text-success">+{result.added}</span>{' '}
          <span className="text-destructive">-{result.removed}</span>
        </span>
        {canOpen && (
          <button
            type="button"
            title="Open the file in an editor tab"
            onClick={() => layout.openFile(diff.path)}
            className="flex shrink-0 items-center gap-1 rounded px-1 font-sans text-foreground-muted outline-none transition-colors hover:bg-background hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          >
            <ExternalLink className="size-3" /> Open
          </button>
        )}
      </div>
      <DiffRows hunks={result.hunks} runs={runs} />
    </div>
  );
}

type RowLine = {
  kind: 'context' | 'add' | 'del';
  text: string;
  oldNo?: number | null;
  newNo?: number | null;
};

/** Diff rows, git-style: number, marker, colored text; `runs` aligned with each hunk's lines. */
function DiffRows({
  hunks,
  runs,
}: {
  hunks: Array<{ lines: RowLine[] }>;
  runs: Array<Array<CodeRun[] | undefined> | null>;
}) {
  return (
    <div className="chat-code max-h-80 overflow-auto leading-[1.45]">
      {/* As wide as the longest line, so a row's tint and the hunk divider
          run on when the box scrolls sideways (they stopped at its edge). */}
      <div className="w-max min-w-full">
        {hunks.map((h, i) => (
          <div key={i} className={cn(i > 0 && 'border-t border-dashed border-border')}>
            {h.lines.map((l, j) => (
              <div
                key={j}
                className={cn(
                  'flex whitespace-pre',
                  // Tinted clearly, as the terminal shows a change - a
                  // 10% tint all but vanished on a dark theme.
                  l.kind === 'add' && 'bg-success/20',
                  l.kind === 'del' && 'bg-destructive/20',
                )}
              >
                <span className="w-10 shrink-0 select-none pr-2 text-right text-foreground-subtle">
                  {l.kind === 'add' ? l.newNo : l.oldNo}
                </span>
                <span
                  className={cn(
                    'w-4 shrink-0 select-none',
                    l.kind === 'add' ? 'text-success' : l.kind === 'del' ? 'text-destructive' : '',
                  )}
                >
                  {l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}
                </span>
                <span className="pr-3 text-foreground">
                  <Runs runs={runs[i]?.[j]} text={l.text} />
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function Runs({ runs, text }: { runs: CodeRun[] | undefined; text: string }) {
  if (!runs) return <>{text}</>;
  return (
    <>
      {runs.map((r, k) => (
        <span key={k} className={r.className}>
          {r.text}
        </span>
      ))}
    </>
  );
}

/**
 * A tool's output: a unified diff per file, a file's text as highlighted code
 * with its line numbers, else plain (tool-output.ts decides).
 */
function ToolOutput({
  output,
  failed,
  kind,
  command,
  paths,
}: {
  output: string;
  failed: boolean;
  kind?: string;
  command: string | null;
  paths: string[];
}) {
  const text = output.length > 20_000 ? `${output.slice(0, 20_000)}\n… (truncated)` : output;
  // `paths` is rebuilt per render; its contents are what matter.
  const pathsKey = paths.join('\0');
  const view = useMemo(
    () => (failed ? null : toolOutputView(text, { kind, command, paths })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [text, failed, kind, command, pathsKey],
  );
  if (view?.kind === 'diff') return <PatchOutput preamble={view.preamble} files={view.files} />;
  if (view?.kind === 'code') return <CodeOutput lang={view.lang} lines={view.lines} />;
  return (
    <pre
      className={cn(
        'chat-code max-h-72 overflow-auto whitespace-pre-wrap rounded px-2 py-1.5',
        failed ? 'bg-destructive/10 text-destructive' : 'bg-muted text-foreground',
      )}
    >
      {text}
    </pre>
  );
}

function CodeOutput({ lang, lines }: { lang: string; lines: CodeLine[] }) {
  const runs = useMemo(
    () => highlightCodeLines(lines.map((l) => l.text).join('\n'), lang),
    [lines, lang],
  );
  const numbered = lines.some((l) => l.no !== null);
  return (
    <div className="chat-code max-h-72 overflow-auto rounded bg-muted py-1.5 leading-[1.45]">
      <div className="w-max min-w-full">
        {lines.map((l, i) => (
          <div key={i} className="flex whitespace-pre">
            {numbered && (
              <span className="w-10 shrink-0 select-none pr-3 text-right text-foreground-subtle">
                {l.no}
              </span>
            )}
            <span className={cn('pr-3 text-foreground', !numbered && 'pl-2')}>
              <Runs runs={runs?.[i]} text={l.text} />
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function PatchOutput({ preamble, files }: { preamble: string; files: PatchFile[] }) {
  return (
    <div className="flex flex-col gap-2">
      {preamble && (
        <pre className="chat-code max-h-40 overflow-auto whitespace-pre-wrap rounded bg-muted px-2 py-1.5 text-foreground-muted">
          {preamble}
        </pre>
      )}
      {files.map((f, i) => (
        <PatchFileBlock key={`${f.path ?? ''}:${i}`} file={f} />
      ))}
    </div>
  );
}

function PatchFileBlock({ file }: { file: PatchFile }) {
  const runs = useMemo(() => {
    const lang = file.path ? languageForPath(file.path) : null;
    return file.hunks.map((h) => hunkRuns(h.lines, lang));
  }, [file]);
  return (
    <div className="overflow-hidden rounded border border-border">
      <div className="chat-code flex items-center gap-2 bg-muted px-2 py-1 text-foreground-muted">
        <span className="min-w-0 flex-1 truncate">{file.path ?? 'diff'}</span>
        <span className="shrink-0">
          <span className="text-success">+{file.adds}</span>{' '}
          <span className="text-destructive">-{file.dels}</span>
        </span>
      </div>
      {file.hunks.length > 0 && <DiffRows hunks={file.hunks} runs={runs} />}
    </div>
  );
}

/**
 * Syntax colors for a diff (lib/chat/highlight.ts): per whole side, so
 * multi-line constructs color right; null for an unknown language or a side
 * too large - the rows render plain text then. Synchronous: no wait.
 */
function useDiffTokens(
  diff: ToolDiff,
  tooLarge: boolean,
): { old: CodeRun[][]; new: CodeRun[][] } | null {
  return useMemo(() => {
    if (tooLarge) return null;
    const lang = languageForPath(diff.path);
    const strip = (t: string) => (t.endsWith('\n') ? t.slice(0, -1) : t);
    const next = highlightCodeLines(strip(diff.newText), lang);
    const old = diff.oldText ? highlightCodeLines(strip(diff.oldText), lang) : [];
    return next && old ? { old, new: next } : null;
  }, [diff, tooLarge]);
}
