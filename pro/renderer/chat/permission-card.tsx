import { useState } from 'react';
import { ShieldQuestion } from 'lucide-react';
import { TextPart } from '@tanstack/ai-react/ui';
import { markdownHighlighter } from '@renderer/lib/markdown/highlight';
import { Button } from '@renderer/components/ui/button';
import type { ChatToolDetail } from '../../main/agent-chat/acp-translate';
import type { ChatPermissionRequest } from '../../main/agent-chat/chat-state';
import { toolCommand, toolDiffs } from './tool-view';
import { DiffBlock } from './tool-card';

/**
 * The agent is blocked until this is answered - a real pause (the same agent
 * process continues). Options come from the agent, in its order; the allow
 * ones are the primary buttons, the reject ones secondary.
 */
export function PermissionCard({
  request,
  className = '',
  tool,
  onAnswer,
}: {
  request: ChatPermissionRequest;
  /** Extra classes on the card (the chat's enter animation). */
  className?: string;
  tool?: ChatToolDetail;
  /** Resolves false when the answer did not land (the card takes clicks again). */
  onAnswer: (optionId: string | null) => Promise<unknown> | void;
}) {
  // One answer at a time: a double click must not answer twice - for a plan
  // that is a second key press in Claude's TUI (review, 2026-10-06).
  const [answering, setAnswering] = useState(false);
  const answer = (optionId: string | null): void => {
    if (answering) return;
    setAnswering(true);
    void Promise.resolve(onAnswer(optionId)).then(
      (ok) => {
        if (ok === false) setAnswering(false);
      },
      () => setAnswering(false),
    );
  };
  const command = toolCommand(tool?.rawInput);
  const diffs = toolDiffs(tool);
  // Claude's plan, up for approval (ExitPlanMode's input).
  const plan = tool?.name === 'ExitPlanMode' ? planText(tool.rawInput) : null;
  return (
    <div
      role="alertdialog"
      aria-label="Permission request"
      className={`${className} flex flex-col gap-2 rounded-lg border border-warning/50 bg-warning/10 px-3.5 py-3 text-[length:calc(13px*var(--ui-font-scale,1))]`}
    >
      <div className="flex items-start gap-2">
        <ShieldQuestion className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium text-foreground">
            {plan !== null ? 'Ready to code? Here is the plan' : 'The agent asks for permission'}
          </span>
          <span className="break-words font-mono text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-muted">
            {request.title ?? tool?.title ?? 'Run a tool'}
          </span>
        </div>
      </div>
      {plan && (
        <div className="max-h-80 overflow-y-auto rounded border border-border bg-background px-3 py-2">
          <TextPart
            content={plan}
            role="assistant"
            highlighter={markdownHighlighter}
            className="rendered-markdown text-[length:calc(13px*var(--ui-font-scale,1))] leading-relaxed text-foreground"
          />
        </div>
      )}
      {command && (
        <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-muted px-2 py-1.5 font-mono text-[length:calc(12px*var(--ui-font-scale,1))]">
          $ {command}
        </pre>
      )}
      {diffs.map((d) => (
        <div key={d.path} className="text-[length:calc(12px*var(--ui-font-scale,1))]">
          <DiffBlock diff={d} />
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        {request.options.map((o) => (
          <Button
            key={o.optionId}
            type="button"
            size="sm"
            variant={o.kind.startsWith('allow') ? 'default' : 'outline'}
            disabled={answering}
            onClick={() => answer(o.optionId)}
          >
            {o.name}
          </Button>
        ))}
        {request.options.length === 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={answering}
            onClick={() => answer(null)}
          >
            Dismiss
          </Button>
        )}
      </div>
    </div>
  );
}

function planText(input: unknown): string | null {
  const plan = (input as { plan?: unknown } | null)?.plan;
  return typeof plan === 'string' && plan.trim() ? plan : null;
}
