import type { ChatToolDetail } from '../../main/agent-chat/acp-translate';

/**
 * Pure helpers behind the chat tool cards:
 * what a tool call's header says and which parts of its ACP detail render.
 */

export type ToolDiff = { path: string; oldText: string; newText: string };

/** The card's headline: the agent's own title, else the tool name + its headline argument. */
export function toolHeadline(name: string, args: string, detail?: ChatToolDetail): string {
  if (detail?.title) return detail.title;
  const input = parseArgs(args);
  const lead = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? input?.url;
  return typeof lead === 'string' ? `${name} ${lead}` : name;
}

/** The ACP `diff` blocks of a tool call (whole old / new text per file). */
export function toolDiffs(detail?: ChatToolDetail): ToolDiff[] {
  return (detail?.content ?? [])
    .filter((c): c is Extract<typeof c, { type: 'diff' }> => c.type === 'diff')
    .map((c) => ({ path: c.path, oldText: c.oldText ?? '', newText: c.newText }));
}

/** The shell command a tool runs, when its input has one (`{ command }`). */
export function toolCommand(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const command = (input as { command?: unknown }).command;
  return typeof command === 'string' ? command : null;
}

/** The tool's input: the agent's raw input, else the AG-UI arguments (null when empty). */
export function toolInput(args: string, detail?: ChatToolDetail): unknown {
  if (detail?.rawInput !== undefined && detail.rawInput !== null) return detail.rawInput;
  const parsed = parseArgs(args);
  return parsed && Object.keys(parsed).length > 0 ? parsed : null;
}

function parseArgs(args: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(args);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * A message's parts as the chat lays them out: a run of two or more tool
 * calls in a row folds into one group - the way the terminal shows "Ran 3
 * commands, read 2 files" - unless a call carries a diff (an edit shows its
 * change, as in the terminal). Tool results are not parts of their own here
 * (each card reads its result), so they never break a run.
 */
export type ChatSegment<P> =
  | { kind: 'part'; part: P; index: number }
  | { kind: 'tools'; parts: Array<{ part: P; index: number }> };

export function groupToolRuns<P extends { type: string; id?: string }>(
  parts: P[],
  hasDiff: (part: P) => boolean,
): ChatSegment<P>[] {
  const out: ChatSegment<P>[] = [];
  let run: Array<{ part: P; index: number }> = [];
  const flush = () => {
    if (run.length >= 2) out.push({ kind: 'tools', parts: run });
    else for (const r of run) out.push({ kind: 'part', ...r });
    run = [];
  };
  parts.forEach((part, index) => {
    if (part.type === 'tool-result') return;
    if (part.type === 'tool-call' && !hasDiff(part)) {
      run.push({ part, index });
      return;
    }
    // Whitespace between calls does not end the run.
    if (part.type === 'text' && !String((part as { content?: unknown }).content ?? '').trim())
      return;
    flush();
    out.push({ kind: 'part', part, index });
  });
  flush();
  return out;
}

const KIND_PHRASE: Record<string, [string, string, string]> = {
  // kind: [verb (done), verb (ongoing), noun]
  execute: ['Ran', 'Running', 'command'],
  read: ['Read', 'Reading', 'file'],
  search: ['Searched', 'Searching', 'pattern'],
  fetch: ['Fetched', 'Fetching', 'page'],
  edit: ['Edited', 'Editing', 'file'],
  think: ['Ran', 'Running', 'agent'],
};

/** A group's one line: "Ran 2 commands, read 3 files" (ongoing: "Running 2 commands…"). */
export function toolGroupSummary(details: Array<ChatToolDetail | undefined>): string {
  const counts = new Map<string, number>();
  for (const d of details) {
    const kind = d?.kind && KIND_PHRASE[d.kind] ? d.kind : 'other';
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const ongoing = details.some(
    (d) => !d?.status || d.status === 'pending' || d.status === 'in_progress',
  );
  const phrases = [...counts].map(([kind, n]) => {
    const [done, doing, noun] = KIND_PHRASE[kind] ?? ['Used', 'Using', 'tool'];
    return `${ongoing ? doing : done} ${n} ${noun}${n === 1 ? '' : 's'}`;
  });
  const line = phrases
    .map((p, i) => (i === 0 ? p : p.charAt(0).toLowerCase() + p.slice(1)))
    .join(', ');
  return ongoing ? `${line}…` : line;
}
