import { memo, useEffect, useRef, useState } from 'react';
import type { UIMessage } from '@tanstack/ai';
import { TextPart } from '@tanstack/ai-react/ui';
import { markdownHighlighter } from '@renderer/lib/markdown/highlight';
import { Brain, Check, ChevronRight, CircleAlert, Loader2 } from 'lucide-react';
import { groupToolRuns, toolDiffs, toolGroupSummary } from './tool-view';
import type { ChatToolDetail } from '../../main/agent-chat/acp-translate';
import type { ChatSideState } from '../../main/agent-chat/chat-state';
import { ToolCard } from './tool-card';
import { chatMarkdownComponents } from './chat-markdown';

/**
 * The conversation: TanStack AI `UIMessage`s rendered part by part, in order.
 * Markdown uses TanStack's `TextPart` (`@tanstack/ai-react/ui`: streaming-safe,
 * HTML escaped); its `ThinkingPart` hardcodes colors, so thinking is a themed
 * disclosure here. Tool calls render as our cards because their detail (status, diff, locations)
 * lives in the side state, keyed by tool-call id.
 */
export function ChatMessages({
  messages,
  side,
  running,
  working = false,
  baseline,
}: {
  messages: UIMessage[];
  /** The messages already there when the chat opened: shown as they are, never animated. */
  baseline?: ReadonlySet<string>;
  side: ChatSideState;
  running: boolean;
  /** The agent is on it (sent, or mid-turn and not waiting on the user): show the dots. */
  working?: boolean;
}) {
  return (
    <>
      {messages.map((m, i) => (
        // `content-visibility: auto` skips layout and paint for rows off screen:
        // a long conversation laid out every row (markdown, highlighted code,
        // diffs) each time the view was shown. The padding, taken back by the
        // margin, keeps a row's own ring and shadows inside its paint containment.
        <div
          key={m.id}
          className="-m-1 p-1 [contain-intrinsic-size:auto_160px] [content-visibility:auto]"
        >
          <Message
            message={m}
            tools={side.tools}
            images={side.attachments[m.id]}
            cwd={side.cwd}
            live={running && i === messages.length - 1}
            fresh={!!baseline && !baseline.has(m.id)}
          />
        </div>
      ))}
      {working && <WorkingDots />}
    </>
  );
}

/** How long a part counts as arriving (its enter animation is shorter). */
const ENTER_MS = 400;

/** A row re-renders when its message, its live flag, or one of ITS tool calls changed. */
type RowProps = {
  message: UIMessage;
  tools: ChatSideState['tools'];
  images?: ChatSideState['attachments'][string];
  /** The agent's folder: a relative image path in its reply resolves there. */
  cwd: string | null;
  live: boolean;
  /** Arrived after the chat opened: it (and its parts) animate in. */
  fresh: boolean;
};

function sameRow(a: RowProps, b: RowProps): boolean {
  if (
    a.message !== b.message ||
    a.live !== b.live ||
    a.images !== b.images ||
    a.cwd !== b.cwd ||
    a.fresh !== b.fresh
  ) {
    return false;
  }
  return b.message.parts.every((p) => p.type !== 'tool-call' || a.tools[p.id] === b.tools[p.id]);
}

const Message = memo(function Message({ message, tools, images, cwd, live, fresh }: RowProps) {
  // Parts mount as they stream in; in a fresh message each fades in on arrival.
  // Each part animates in once, when it first shows: it keeps the class for
  // the animation's length (a re-render must not cut it short), and a part
  // remounted after that (a regroup) stays still.
  const firstShown = useRef(new Map<string, number>());
  const enterFor = (key: string): string => {
    if (!fresh) return '';
    // The time a part first shows is render-time state by design: a re-render
    // inside ENTER_MS keeps the class, a later one drops it.
    // eslint-disable-next-line react-hooks/purity -- see above
    const now = Date.now();
    const at = firstShown.current.get(key) ?? now;
    if (!firstShown.current.has(key)) firstShown.current.set(key, now);
    return now - at < ENTER_MS ? 'chat-enter' : '';
  };
  // Which tool groups are open, by their first call: kept across a regroup.
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
  if (message.role === 'user') {
    const text = message.parts.map((p) => (p.type === 'text' ? p.content : '')).join('');
    return (
      <div
        data-user-message={message.id}
        className={`${fresh ? 'chat-enter-user ' : ''}flex scroll-my-6 flex-col items-end gap-1.5 rounded-lg transition-shadow duration-500 data-[flash]:ring-2 data-[flash]:ring-primary/60`}
      >
        {images && images.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1.5">
            {images.map((img, i) => (
              <img
                key={i}
                src={`data:${img.mimeType};base64,${img.data}`}
                alt={`Attachment ${i + 1}`}
                className="max-h-40 max-w-[240px] rounded border border-border object-contain"
              />
            ))}
          </div>
        )}
        {text && (
          <div className="max-w-[85%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg border border-border bg-surface px-3.5 py-2 text-[length:calc(13px*var(--ui-font-scale,1))] leading-relaxed text-foreground">
            {text}
          </div>
        )}
      </div>
    );
  }
  const results = new Map<string, string>();
  for (const p of message.parts) {
    if (p.type === 'tool-result') {
      results.set(
        p.toolCallId,
        typeof p.content === 'string' ? p.content : JSON.stringify(p.content),
      );
    }
  }
  const card = (part: Extract<(typeof message.parts)[number], { type: 'tool-call' }>) => (
    <ToolCard
      id={part.id}
      name={part.name}
      args={part.arguments}
      detail={tools[part.id]}
      output={results.get(part.id) ?? null}
    />
  );
  const segments = groupToolRuns(message.parts, (p) =>
    p.type === 'tool-call' ? toolDiffs(tools[p.id]).length > 0 : false,
  );
  return (
    <div className="flex flex-col gap-2.5">
      {segments.map((seg) => {
        if (seg.kind === 'tools') {
          const calls = seg.parts.flatMap(({ part }) => (part.type === 'tool-call' ? [part] : []));
          return (
            <div key={calls[0].id} className={enterFor(calls[0].id)}>
              <ToolGroup
                details={calls.map((c) => tools[c.id])}
                open={openGroups.has(calls[0].id)}
                onToggle={() =>
                  setOpenGroups((prev) => {
                    const next = new Set(prev);
                    if (!next.delete(calls[0].id)) next.add(calls[0].id);
                    return next;
                  })
                }
              >
                {calls.map((c) => (
                  <div key={c.id}>{card(c)}</div>
                ))}
              </ToolGroup>
            </div>
          );
        }
        const { part, index: idx } = seg;
        switch (part.type) {
          case 'text':
            return part.content.trim() ? (
              <TextPart
                key={idx}
                content={part.content}
                role="assistant"
                highlighter={markdownHighlighter}
                components={chatMarkdownComponents(cwd)}
                className={`${enterFor(`#${idx}`)} rendered-markdown text-[length:calc(13px*var(--ui-font-scale,1))] leading-relaxed text-foreground`}
              />
            ) : null;
          case 'thinking':
            return part.content.trim() ? (
              <Thinking
                key={idx}
                className={enterFor(`#${idx}`)}
                content={part.content}
                done={!live || idx < message.parts.length - 1}
              />
            ) : null;
          case 'tool-call':
            return (
              <div key={part.id} className={enterFor(part.id)}>
                {card(part)}
              </div>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}, sameRow);

/** The agent's reasoning: open while it streams, folded once the agent moves on. */
function Thinking({
  content,
  done,
  className = '',
}: {
  content: string;
  done: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(!done);
  useEffect(() => {
    if (done) setOpen(false);
  }, [done]);
  return (
    <div
      className={`${className} text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-muted`}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 rounded outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ChevronRight className={`size-3 transition-transform ${open ? 'rotate-90' : ''}`} />
        <Brain className="size-3.5" />
        {done ? 'Thought' : 'Thinking…'}
      </button>
      {open && (
        <div className="mt-1 whitespace-pre-wrap border-l border-border pl-3 italic leading-relaxed">
          {content}
        </div>
      )}
    </div>
  );
}

/** Three bouncing dots under the last message: sent, and the agent is working on it. */
export function WorkingDots() {
  return (
    <div
      role="status"
      aria-label="The agent is working"
      className="flex h-5 items-center gap-1 px-1"
    >
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="size-1.5 rounded-full bg-foreground-muted motion-safe:animate-bounce"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </div>
  );
}

/**
 * Consecutive tool calls folded into one line, the way the terminal shows
 * them ("Ran 3 commands, read 2 files"); opens to the cards.
 */
function ToolGroup({
  details,
  open,
  onToggle,
  children,
}: {
  details: Array<ChatToolDetail | undefined>;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  const failed = details.some((d) => d?.status === 'failed');
  const ongoing = details.some(
    (d) => !d?.status || d.status === 'pending' || d.status === 'in_progress',
  );
  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-fit items-center gap-1.5 rounded text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-muted outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ChevronRight className={`size-3 transition-transform ${open ? 'rotate-90' : ''}`} />
        {ongoing ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : failed ? (
          <CircleAlert className="size-3.5 text-destructive" />
        ) : (
          <Check className="size-3.5 text-success" />
        )}
        <span>{toolGroupSummary(details)}</span>
      </button>
      {open && <div className="flex flex-col gap-1.5 pl-4">{children}</div>}
    </div>
  );
}
