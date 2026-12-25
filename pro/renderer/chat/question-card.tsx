import { useState } from 'react';
import { MessageCircleQuestion } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { answerText, type QuestionDraft } from './question';
import { cn } from '@renderer/lib/utils';
import type { ChatQuestionRequest } from '../../main/agent-chat/chat-state';

/**
 * Claude asks the user (AskUserQuestion) - answered here as in the TUI: one
 * option, several for a multi-select question, or the user's own words. A
 * lone single-choice question sends on the click.
 */
export function QuestionCard({
  request,
  className = '',
  onAnswer,
}: {
  request: ChatQuestionRequest;
  /** Extra classes on the card (the chat's enter animation). */
  className?: string;
  onAnswer: (answers: Record<string, string>) => void;
}) {
  const [drafts, setQuestionDrafts] = useState<Record<string, QuestionDraft>>({});
  const draft = (q: string): QuestionDraft => drafts[q] ?? { picked: [], other: '' };
  const quick = request.questions.length === 1 && !request.questions[0].multiSelect;
  const complete = request.questions.every((q) => answerText(draft(q.question)) !== '');

  function send(next: Record<string, QuestionDraft>) {
    const answers: Record<string, string> = {};
    for (const q of request.questions)
      answers[q.question] = answerText(next[q.question] ?? { picked: [], other: '' });
    onAnswer(answers);
  }

  function pick(question: string, label: string, multi: boolean) {
    const d = draft(question);
    const picked = multi
      ? d.picked.includes(label)
        ? d.picked.filter((l) => l !== label)
        : [...d.picked, label]
      : [label];
    const next = { ...drafts, [question]: { picked, other: multi ? d.other : '' } };
    setQuestionDrafts(next);
    if (quick) send(next);
  }

  return (
    <div
      role="alertdialog"
      aria-label="Question from Claude"
      className={`${className} flex flex-col gap-3 rounded-lg border border-primary/40 bg-primary/5 px-3.5 py-3 text-[length:calc(13px*var(--ui-font-scale,1))]`}
    >
      {request.questions.map((q) => {
        const d = draft(q.question);
        return (
          <div key={q.question} className="flex flex-col gap-2">
            <div className="flex items-start gap-2">
              <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-primary" />
              <div className="flex min-w-0 flex-col gap-0.5">
                {q.header && (
                  <span className="text-[length:calc(11px*var(--ui-font-scale,1))] font-medium uppercase tracking-wide text-foreground-muted">
                    {q.header}
                  </span>
                )}
                <span className="font-medium text-foreground">{q.question}</span>
              </div>
            </div>
            <div className="flex flex-wrap gap-2 pl-6">
              {q.options.map((o) => {
                const on = d.picked.includes(o.label);
                return (
                  <button
                    key={o.label}
                    type="button"
                    aria-pressed={on}
                    title={o.description ?? undefined}
                    onClick={() => pick(q.question, o.label, q.multiSelect)}
                    className={cn(
                      'flex flex-col items-start rounded-md border px-2.5 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40',
                      on
                        ? 'border-primary bg-accent text-accent-foreground'
                        : 'border-border bg-surface text-foreground hover:border-border-strong',
                    )}
                  >
                    <span className="font-medium">{o.label}</span>
                    {o.description && (
                      <span className="text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-muted">
                        {o.description}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <input
              aria-label={`Your own answer to: ${q.question}`}
              value={d.other}
              placeholder="Or type your own answer"
              onChange={(e) =>
                setQuestionDrafts({
                  ...drafts,
                  [q.question]: {
                    picked: q.multiSelect ? d.picked : [],
                    other: e.target.value,
                  },
                })
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter' && complete) {
                  e.preventDefault();
                  send(drafts);
                }
              }}
              className="ml-6 h-8 rounded-md border border-border bg-surface px-2 outline-none placeholder:text-foreground-subtle focus-visible:ring-1 focus-visible:ring-ring"
            />
          </div>
        );
      })}
      {!quick || Object.values(drafts).some((d) => d.other.trim()) ? (
        <div className="flex justify-end">
          <Button type="button" size="sm" disabled={!complete} onClick={() => send(drafts)}>
            Send answer
          </Button>
        </div>
      ) : null}
    </div>
  );
}
