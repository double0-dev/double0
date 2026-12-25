import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Loader2, Pencil, X } from 'lucide-react';
import { chatActions, cliPtyId, useChatSession, type ChatAttachment } from './chat-store';
import { registerChatJump } from './chat-jump';
import { scrollTopAfterResize, stickAfterScroll } from './chat-scroll';
import { registerEditorFocus } from '@renderer/lib/workspace/surface-focus';
import { ChatComposer } from './chat-composer';
import { ChatHeader } from './chat-header';
import { ChatMessages } from './chat-messages';
import { PermissionCard } from './permission-card';
import { QuestionCard } from './question-card';
import { PlanPanel } from './plan-panel';
import { BackgroundPanel } from './background-panel';
import { ScreenDialogCard } from './screen-dialog-card';
import { useMentionFiles } from './use-mention-files';
import { HoverScrollText } from '@renderer/components/hover-scroll-text';
import { useHostStatus } from '@renderer/lib/hosts/host-status';
import { useHosts } from '../hosts/hosts-store';

/**
 * A chat session's view: header (agent, state,
 * mode), the conversation, then - pinned above the composer - open permission
 * requests and the agent's plan. Everything comes from the session's chunk
 * stream via the chat store; actions go to main over `chat:*`.
 */
export function ChatView({
  sessionId,
  hostId = null,
  tabId,
  active,
  hidden = false,
  onShowTerminal,
}: {
  sessionId: string;
  /**
   * The session's host: its agent runs in that host's daemon.
   * While the host is away the view says so and the composer is off - the
   * agent keeps running there, and the reconnect reloads the chat.
   */
  hostId?: string | null;
  /** The tab showing it: ⇧⌘→ back into the surface focuses this view's input. */
  tabId?: string;
  active: boolean;
  /** Kept mounted under a tab showing its terminal: the tab's focus and the
   * Inputs list go to the terminal, not here. */
  hidden?: boolean;
  /** Set for the chat view over a terminal tab's `claude`: flip back to the terminal. */
  onShowTerminal?: () => void;
}) {
  const cli = onShowTerminal !== undefined;
  const view = useChatSession(sessionId);
  const hostStatus = useHostStatus(hostId);
  const hostLabel = useHosts().find((h) => h.id === hostId)?.label ?? 'The server';
  const hostAway = !!hostId && hostStatus?.state !== 'connected';
  const { side, messages } = view;
  const mention = useMentionFiles(side.cwd);
  /** Queued text taken back to edit: the composer puts it in its box. */
  const [insert, setInsert] = useState<{
    text: string;
    images: ChatAttachment[];
    seq: number;
  } | null>(null);
  // A dialog card had the keyboard: when it goes, the message box takes it back.
  const dialogOpen = !!side.screenDialog;
  useEffect(() => {
    if (dialogOpen || !active) return;
    // Only focus that went nowhere (the card unmounted under it).
    const at = document.activeElement;
    if (at && at !== document.body) return;
    rootRef.current?.querySelector('textarea')?.focus({ preventScroll: true });
  }, [dialogOpen, active]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // Follow the stream while the user is at the bottom; scrolling up pins the view.
  const [stick, setStick] = useState(true);
  const [sendError, setSendError] = useState<string | null>(null);

  // Stay at the bottom while the content grows on its own too: markdown,
  // diffs and code blocks lay out after the messages land.
  const stickRef = useRef(stick);
  stickRef.current = stick;
  // The ref changes with the decision, not at the next render: a resize or a
  // re-render in between read the old `true` and pulled the list back down.
  const setStuck = (v: boolean): void => {
    stickRef.current = v;
    setStick(v);
  };
  // A wheel, key or scrollbar gesture in progress: only such a scroll may let
  // go of the bottom (chat-scroll.ts > stickAfterScroll).
  const userScrollUntil = useRef(0);
  const pointerHeld = useRef(false);
  const lastTopRef = useRef(0);
  const markUserScroll = (): void => {
    userScrollUntil.current = performance.now() + 400;
  };
  // The list's own height moves too: a composer growing a line shrinks it.
  // Read at every resize and scroll, so a scroll event that a resize caused
  // follows the composer instead of reading as the user scrolling up.
  const viewHeightRef = useRef<number | null>(null);
  const followViewHeight = (el: HTMLDivElement) => {
    const oldHeight = viewHeightRef.current;
    const newHeight = el.clientHeight;
    // A hidden view measures 0: no height to compare with until it shows again.
    viewHeightRef.current = newHeight || null;
    if (!oldHeight || !newHeight || oldHeight === newHeight) return;
    el.scrollTop = scrollTopAfterResize({
      stuck: stickRef.current,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      oldHeight,
      newHeight,
    });
  };
  useEffect(() => {
    const content = contentRef.current;
    const el = scrollRef.current;
    if (!content || !el || typeof ResizeObserver === 'undefined') return;
    viewHeightRef.current = el.clientHeight || null;
    const ro = new ResizeObserver(() => {
      followViewHeight(el);
      if (stickRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!tabId || hidden) return;
    return registerEditorFocus(tabId, () => rootRef.current?.querySelector('textarea')?.focus());
  }, [tabId, hidden]);

  useEffect(() => {
    if (side.state === 'running') setSendError(null);
  }, [side.state]);

  const busy = side.state === 'running' || side.state === 'needs-input';
  // What the chat held when it opened (or reloaded): shown still; anything
  // after it animates in (chat-messages.tsx).
  const baselineRef = useRef<Set<string> | null>(null);
  if (!view.loaded) baselineRef.current = null;
  else if (baselineRef.current === null) baselineRef.current = new Set(messages.map((m) => m.id));
  // Sent, not yet picked up: a terminal's Claude shows the prompt only once
  // its transcript has it - the dots cover that gap from the click on. Keyed
  // on the message count, not the state: a quick turn can start and finish
  // within one published frame.
  const [sentAt, setSentAt] = useState<number | null>(null);
  const countRef = useRef(messages.length);
  countRef.current = messages.length;
  // A turn that failed at once adds no message: its error ends the wait.
  useEffect(() => {
    if (side.error) setSentAt(null);
  }, [side.error]);
  const awaiting =
    sentAt !== null &&
    messages.length <= sentAt &&
    side.state !== 'stopped' &&
    side.state !== 'error';
  useEffect(() => {
    if (sentAt === null) return;
    if (!awaiting) {
      setSentAt(null);
      return;
    }
    const t = setTimeout(() => setSentAt(null), 30_000);
    return () => clearTimeout(t);
  }, [sentAt, awaiting]);
  const working = side.state === 'running' || awaiting;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick) el.scrollTop = el.scrollHeight;
  }, [messages, side.tools, side.permissions, side.questions, working, stick]);

  // Sent while the agent works. A terminal's Claude queues them itself (its
  // queue arrives as `side.queue`); an ACP agent takes one prompt at a time,
  // so the chat holds them and sends the next when the turn is over.
  const [held, setHeld] = useState<Array<{ id: number; text: string; images: ChatAttachment[] }>>(
    [],
  );
  const heldId = useRef(0);
  // Keyed by item, so a removal leaves the others still (Claude's own queue
  // carries no ids - its items key by place).
  const queue = cli
    ? side.queue.map((text, i) => ({ key: `${i}:${text}`, text }))
    : held.map((h) => ({ key: String(h.id), text: h.text }));
  // Your earlier prompts, oldest first: ↑ / ↓ in the input, and where the
  // status bar's Inputs list jumps to.
  const prompts = useMemo(
    () =>
      messages
        .filter((m) => m.role === 'user')
        .map((m) => ({
          id: m.id,
          text: m.parts
            .map((p) => (p.type === 'text' ? p.content : ''))
            .join('')
            .trim(),
        }))
        .filter((p) => p.text),
    [messages],
  );
  const history = useMemo(() => prompts.map((p) => p.text), [prompts]);
  const promptsRef = useRef(prompts);
  promptsRef.current = prompts;

  // The Inputs list over this tab scrolls the chat, not the hidden terminal.
  const ptyId = cliPtyId(sessionId);
  useEffect(() => {
    if (!ptyId || hidden) return;
    return registerChatJump(ptyId, {
      prompts: () => promptsRef.current.map((p) => p.text),
      reveal: (index) => {
        const id = promptsRef.current[index]?.id;
        const row = id
          ? rootRef.current?.querySelector<HTMLElement>(`[data-user-message="${CSS.escape(id)}"]`)
          : null;
        if (!row) return;
        setStuck(false);
        revealRow(row, () => {
          row.setAttribute('data-flash', '');
          setTimeout(() => row.removeAttribute('data-flash'), 1600);
        });
      },
    });
  }, [ptyId, hidden]);

  async function deliver(text: string, images: ChatAttachment[]): Promise<boolean> {
    setSendError(null);
    setStuck(true);
    // Counted before the round trip: the user message may land before it ends.
    const before = countRef.current;
    const res = await chatActions.prompt(sessionId, text, images);
    if (res?.error) {
      setSendError(res.error);
      return false;
    }
    setSentAt(before);
    return true;
  }

  async function send(text: string, images: ChatAttachment[]): Promise<boolean> {
    if (!cli && (busy || side.state === 'starting' || held.length > 0)) {
      setHeld((h) => [...h, { id: ++heldId.current, text, images }]);
      // A queue paused on a failed send retries now the user sends again.
      if (!busy && side.state !== 'starting') draining.current = false;
      return true;
    }
    return deliver(text, images);
  }

  // One held prompt at a time: after a send the state stays 'ready' until the
  // turn's first chunk lands, so without this the effect sent the whole queue
  // at once and the agent refused all but the first. The gate opens again
  // when the turn shows (the state leaves 'ready' or a message lands) or the
  // send failed.
  const draining = useRef(false);
  const drainSeen = useRef({ state: side.state, count: messages.length });
  useEffect(() => {
    const seen = drainSeen.current;
    if (seen.state !== side.state || seen.count !== messages.length) {
      if (side.state !== 'ready' || seen.count !== messages.length) draining.current = false;
      drainSeen.current = { state: side.state, count: messages.length };
    }
    // Ready - or stopped / failed: a prompt starts the agent again, so the
    // queue must not wait for a 'ready' that never comes.
    const open = side.state === 'ready' || side.state === 'stopped' || side.state === 'error';
    if (cli || held.length === 0 || !open || draining.current) return;
    draining.current = true;
    const [next, ...rest] = held;
    setHeld(rest);
    void deliver(next.text, next.images).then((ok) => {
      // Not sent: it goes back to the head of the queue, not lost; the error
      // shows, and the queue waits for the next change.
      if (!ok) setHeld((h) => [next, ...h]);
    });
    // `deliver` is stable enough: it reads the session id and setters only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cli, held, side.state, messages.length]);

  return (
    <div ref={rootRef} className="flex size-full flex-col bg-background text-foreground">
      <ChatHeader sessionId={sessionId} side={side} onShowTerminal={onShowTerminal} />
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          className="size-full overflow-y-auto overflow-x-hidden"
          onWheel={(e) => {
            markUserScroll();
            // Up by any amount lets go now - before the scroll event, so a
            // render landing in between cannot snap the list back.
            if (e.deltaY < 0 && stickRef.current) setStuck(false);
          }}
          onKeyDown={(e) => {
            if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key))
              markUserScroll();
          }}
          onPointerDown={(e) => {
            // The scrollbar only: a click on the content (a card folding up)
            // is no scroll of the user's.
            if (e.target !== e.currentTarget) return;
            pointerHeld.current = true;
            const up = (): void => {
              pointerHeld.current = false;
              window.removeEventListener('pointerup', up, true);
            };
            window.addEventListener('pointerup', up, true);
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            followViewHeight(el);
            const top = el.scrollTop;
            const next = stickAfterScroll({
              stuck: stickRef.current,
              byUser: pointerHeld.current || performance.now() < userScrollUntil.current,
              movedUp: top < lastTopRef.current,
              distanceFromBottom: el.scrollHeight - top - el.clientHeight,
            });
            lastTopRef.current = top;
            if (next !== stickRef.current) setStuck(next);
          }}
        >
          <div
            ref={contentRef}
            className="mx-auto flex w-full min-w-0 max-w-[860px] flex-col gap-4 px-5 py-5"
          >
            {!view.loaded ? (
              <div className="flex items-center gap-2 text-xs text-foreground-muted">
                <Loader2 className="size-3.5 animate-spin" /> Loading conversation…
              </div>
            ) : messages.length === 0 && !working ? (
              <EmptyChat
                state={side.state}
                agentTitle={side.agent?.title ?? side.agent?.name}
                cli={cli}
                waiting={!!side.screenDialog}
              />
            ) : (
              <ChatMessages
                messages={messages}
                side={side}
                running={busy}
                working={working}
                baseline={baselineRef.current ?? undefined}
              />
            )}
            {side.error && (
              <div
                role="alert"
                className="whitespace-pre-wrap rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 font-mono text-[length:calc(12px*var(--ui-font-scale,1))] text-destructive"
              >
                {side.error}
              </div>
            )}
          </div>
        </div>
        {!stick && (
          <button
            type="button"
            aria-label="Scroll to the latest message"
            onClick={() => setStuck(true)}
            className="absolute bottom-3 left-1/2 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-surface-elevated text-foreground-muted shadow-sm transition-colors hover:text-foreground"
          >
            <ArrowDown className="size-4" />
          </button>
        )}
      </div>
      <div className="mx-auto flex w-full max-w-[860px] flex-col gap-2 px-5 pb-4">
        {cli && side.screenDialog && (
          <ScreenDialogCard
            className="chat-enter"
            dialog={side.screenDialog}
            who={side.agent?.title === 'Codex' ? 'Codex' : 'Claude'}
            onKey={async (keyId) => {
              const res = await chatActions.dialogKey(sessionId, keyId);
              return res.error ?? null;
            }}
            onShowTerminal={onShowTerminal}
            autoFocus={active}
          />
        )}
        {side.questions.map((q) => (
          <QuestionCard
            className="chat-enter"
            key={q.requestId}
            request={q}
            onAnswer={(answers) => void chatActions.answer(sessionId, q.requestId, answers)}
          />
        ))}
        {side.permissions.map((p) => (
          <PermissionCard
            className="chat-enter"
            key={p.requestId}
            request={p}
            tool={side.tools[p.toolCallId]}
            onAnswer={(optionId) =>
              chatActions.respondPermission(sessionId, p.requestId, optionId)?.then((ok) => {
                if (ok === false && optionId?.startsWith('plan-')) {
                  setSendError("Couldn't find Claude's plan dialog - answer it in the terminal.");
                }
                return ok;
              })
            }
          />
        ))}
        {side.plan.length > 0 && <PlanPanel entries={side.plan} />}
        {side.background.length > 0 && (
          <BackgroundPanel tasks={side.background} idle={side.state === 'ready'} />
        )}
        {queue.length > 0 && (
          <QueuedPrompts
            items={queue}
            onRemove={
              cli ? undefined : (key) => setHeld((h) => h.filter((x) => String(x.id) !== key))
            }
            // Back into the composer to edit: one held here, or - a terminal's
            // Claude holds its own - all of Claude's queue, as its ↑ does.
            onEdit={(key) => {
              if (!cli) {
                const item = held.find((x) => String(x.id) === key);
                if (!item) return;
                setHeld((h) => h.filter((x) => x !== item));
                setInsert((p) => ({
                  text: item.text,
                  images: item.images,
                  seq: (p?.seq ?? 0) + 1,
                }));
                return;
              }
              void chatActions.editQueue(sessionId).then((res) => {
                if (res.error || res.text === undefined) {
                  setSendError(res.error ?? "Couldn't take the queue back.");
                  return;
                }
                const text = res.text;
                setInsert((p) => ({ text, images: [], seq: (p?.seq ?? 0) + 1 }));
              });
            }}
            editsAll={cli}
          />
        )}
        {hostAway && (
          <p
            data-testid="chat-host-away"
            className="px-1 text-[length:calc(12px*var(--ui-font-scale,1))] text-warning"
          >
            {hostLabel} is unreachable - the agent keeps running there.
          </p>
        )}
        <ChatComposer
          active={active}
          // Starting counts as busy for the Stop button: a command that never
          // answers must not leave the chat stuck on "Starting the agent…".
          busy={busy || side.state === 'starting'}
          disabled={side.state === 'starting' || hostAway}
          error={sendError}
          commands={side.commands}
          // Unknown until the agent connects: allow, main refuses with a reason.
          acceptsImages={cli || (side.agent ? side.agent.images : true)}
          onSend={send}
          history={history}
          mentionFiles={mention.files}
          onMention={mention.want}
          insert={insert}
          onStop={() =>
            void (side.state === 'starting'
              ? chatActions.stop(sessionId)
              : chatActions.cancel(sessionId))
          }
        />
      </div>
    </div>
  );
}

function EmptyChat({
  state,
  agentTitle,
  cli,
  waiting = false,
}: {
  state: string;
  agentTitle?: string | null;
  cli: boolean;
  /** The terminal's CLI shows a dialog the chat cannot answer (the card below says which). */
  waiting?: boolean;
}) {
  if (cli) {
    // Main names the CLI the tab runs (Claude Code or Codex) as the agent.
    const who = agentTitle === 'Codex' ? 'Codex' : 'Claude';
    return (
      <div className="flex flex-col gap-1 py-10 text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground-muted">
        <span className="font-medium text-foreground">
          {waiting
            ? `${who} is waiting in the terminal`
            : state === 'stopped'
              ? `${who} is not running in this terminal`
              : `${who} is ready`}
        </span>
        <span>
          {waiting
            ? 'Answer its question there; the conversation shows up here once it is past it.'
            : state === 'stopped'
              ? 'Start it in the terminal; the conversation shows up here.'
              : `This is the ${who} running in the terminal. Prompts and approvals work from here too.`}
        </span>
      </div>
    );
  }
  if (state === 'starting') {
    return (
      <div className="flex items-center gap-2 py-10 text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground-muted">
        <Loader2 className="size-4 animate-spin" />
        Starting the agent… the first launch of an <span className="font-mono">npx</span> agent
        downloads it.
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1 py-10 text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground-muted">
      <span className="font-medium text-foreground">
        {agentTitle ? `${agentTitle} is ready` : 'Ready when you are'}
      </span>
      <span>Describe the task below. Questions and approvals show up right here.</span>
    </div>
  );
}

/** Prompts waiting their turn, above the input. */
function QueuedPrompts({
  items,
  onRemove,
  onEdit,
  editsAll = false,
}: {
  items: Array<{ key: string; text: string }>;
  /** Absent: the agent holds the queue (a terminal's Claude - edit it there). */
  onRemove?: (key: string) => void;
  /** Take a queued message back into the composer. */
  onEdit?: (key: string) => void;
  /** Editing takes the whole queue back (a terminal's Claude hands back all of it). */
  editsAll?: boolean;
}) {
  return (
    <div aria-label="Queued messages" className="flex flex-col gap-1">
      {items.map(({ key, text }, i) => (
        <div
          key={key}
          data-hover-scroll-root
          className="chat-enter group flex items-center gap-2 rounded-md border border-dashed border-border px-2.5 py-1 text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-muted"
        >
          <span className="shrink-0 font-medium uppercase tracking-wide text-[length:calc(10px*var(--ui-font-scale,1))]">
            Queued
          </span>
          {onEdit ? (
            <button
              type="button"
              aria-label={`Edit queued message ${i + 1}`}
              title={editsAll ? 'Edit the queued messages' : 'Edit this message'}
              onClick={() => onEdit(key)}
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left text-foreground hover:text-foreground"
            >
              {/* One line: hovering the row slides the rest of a long message into view. */}
              <HoverScrollText title={text} className="min-w-0 flex-1">
                {text.replace(/\s*\n\s*/g, ' ↵ ')}
              </HoverScrollText>
              <Pencil className="size-3 shrink-0 text-foreground-subtle opacity-0 transition-opacity group-hover:opacity-100" />
            </button>
          ) : (
            <HoverScrollText title={text} className="min-w-0 flex-1 text-foreground">
              {text.replace(/\s*\n\s*/g, ' ↵ ')}
            </HoverScrollText>
          )}
          {onRemove && (
            <button
              type="button"
              aria-label={`Remove queued message ${i + 1}`}
              onClick={() => onRemove(key)}
              className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * Bring a message row to the middle of the chat at once and keep it there
 * while the rows around it lay out. Rows off screen skip layout
 * (`content-visibility: auto`, chat-messages.tsx) and count as 160 px until
 * drawn, so a smooth scroll aimed at an old prompt chased a target that
 * moved with every row it passed: it landed elsewhere and the re-layout made
 * every pick in a long chat crawl (2026-12-04). Instant steps, re-aimed each
 * frame until the row holds still (a few frames at most), then `done`.
 */
function revealRow(row: HTMLElement, done: () => void): void {
  let last = Number.NaN;
  let frames = 0;
  const step = (): void => {
    if (!row.isConnected) return;
    row.scrollIntoView?.({ block: 'center', behavior: 'instant' });
    const top = row.getBoundingClientRect().top;
    if (Math.abs(top - last) < 1 || ++frames >= 10) {
      done();
      return;
    }
    last = top;
    requestAnimationFrame(step);
  };
  step();
}
