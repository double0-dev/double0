import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Square, X } from 'lucide-react';
import type { ChatAttachment } from './chat-store';
import { cn } from '@renderer/lib/utils';
import type { ChatCommand } from '../../main/agent-chat/chat-state';
import { historyMatches, insertMention, mentionAt, mentionMatches } from './composer-menus';

const MAX_IMAGES = 8;
/** Base64 caps, per image and per prompt - main refuses more (chat-ipc.ts › parseImages). */
const MAX_IMAGE_B64 = 5_000_000;
const MAX_IMAGES_B64 = 6_000_000;
/** What agents (and main) accept - a TIFF from Preview or an SVG is not among them. */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** A pasted image file as an attachment (base64 without the data-URL prefix). */
function readImage(file: File): Promise<ChatAttachment | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result ?? '');
      const comma = url.indexOf(',');
      const data = comma >= 0 ? url.slice(comma + 1) : '';
      resolve(data && data.length <= MAX_IMAGE_B64 ? { mimeType: file.type, data } : null);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

/** A row of the menu over the box: a slash command, a file to mention, an earlier prompt. */
type MenuItem = { key: string; label: string; detail?: string; mono: boolean; apply: () => void };

/**
 * The prompt box: Enter sends, Shift+Enter is a newline, Esc (or the button)
 * stops a running turn. Typing `/` offers the agent's slash commands, `@` the
 * conversation's files (`mentionFiles`), Ctrl+R searches the earlier prompts;
 * pasting an image attaches it when the agent accepts images.
 */
export function ChatComposer({
  active,
  busy,
  disabled,
  error,
  commands,
  acceptsImages,
  onSend,
  onStop,
  history = [],
  mentionFiles = null,
  onMention,
  insert = null,
}: {
  /** The chat is the focused tab - take keyboard focus. */
  active: boolean;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  commands: ChatCommand[];
  /** The agent accepts images (ACP `promptCapabilities.image`) - paste attaches them. */
  acceptsImages: boolean;
  onSend: (text: string, images: ChatAttachment[]) => Promise<boolean>;
  onStop: () => void;
  /** Earlier prompts, oldest first: ↑ / ↓ step through them, as in a shell. */
  history?: string[];
  /** The files `@` offers, relative to the conversation's folder (null = none known). */
  mentionFiles?: string[] | null;
  /** An `@` was typed: the files are wanted (loaded on first use). */
  onMention?: () => void;
  /** Text (and images) to put in the box - a queued message taken back to edit; `seq` tells each apart. */
  insert?: { text: string; images: ChatAttachment[]; seq: number } | null;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [pick, setPick] = useState(0);
  const [images, setImages] = useState<ChatAttachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  /** Where ↑ / ↓ stand in `history` (null = the draft), and the draft they left. */
  const [recall, setRecall] = useState<{ index: number; draft: string } | null>(null);
  /** Where the caret stands (an `@` mention is the token it ends). */
  const [caret, setCaret] = useState(0);
  /** Ctrl+R: the box's text searches the earlier prompts; the draft it left comes back on Esc. */
  const [historySearch, setHistorySearch] = useState<{ draft: string } | null>(null);

  /** Step through earlier prompts; false when there is nowhere to go. */
  function step(dir: -1 | 1): boolean {
    if (history.length === 0) return false;
    const index = (recall?.index ?? history.length) + dir;
    if (index < 0 || (dir === 1 && !recall)) return false;
    if (index >= history.length) {
      setText(recall?.draft ?? '');
      setRecall(null);
      return true;
    }
    setRecall({ index, draft: recall?.draft ?? text });
    setText(history[index]);
    return true;
  }

  useEffect(() => {
    if (active) ref.current?.focus();
  }, [active]);

  // A queued message back to edit: before what is typed already, the caret at its end.
  const insertSeq = insert?.seq ?? 0;
  useEffect(() => {
    if (!insert) return;
    setText((cur) => (cur.trim() ? `${insert.text}\n${cur}` : insert.text));
    if (insert.images.length > 0) setImages((cur) => [...insert.images, ...cur]);
    setRecall(null);
    setHistorySearch(null);
    const at = insert.text.length;
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(at, at);
    });
    setCaret(at);
    // Once per insert (its seq), never on a re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertSeq]);

  // Grow with the text, up to a cap.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
    // A scrollbar only once the text outgrows the cap - a one-line box showed
    // a stray thumb beside the buttons.
    el.style.overflowY = el.scrollHeight > 240 ? 'auto' : 'hidden';
  }, [text]);

  // Not over a recalled prompt: ↑ / ↓ keep walking the history.
  const slash =
    historySearch || (recall && text === history[recall.index]) ? null : /^\/(\S*)$/.exec(text);
  const matches = useMemo(
    () =>
      slash
        ? commands
            .filter((c) => c.name.toLowerCase().startsWith(slash[1].toLowerCase()))
            .slice(0, 8)
        : [],
    [commands, slash],
  );
  const mention = historySearch || slash ? null : mentionAt(text, caret);
  const wantsFiles = mention !== null;
  useEffect(() => {
    if (wantsFiles) onMention?.();
  }, [wantsFiles, onMention]);
  const mentionQuery = mention?.query ?? null;
  const mentionList = useMemo(
    () => (mentionQuery !== null && mentionFiles ? mentionMatches(mentionQuery, mentionFiles) : []),
    [mentionQuery, mentionFiles],
  );
  const historyList = useMemo(
    () => (historySearch ? historyMatches(text, history) : []),
    [historySearch, text, history],
  );

  function placeCaret(at: number): void {
    setCaret(at);
    requestAnimationFrame(() => ref.current?.setSelectionRange(at, at));
  }

  const items: MenuItem[] = historySearch
    ? historyList.map((h) => ({
        key: h,
        label: h,
        mono: false,
        apply: () => {
          setText(h);
          setHistorySearch(null);
          placeCaret(h.length);
        },
      }))
    : matches.length > 0
      ? matches.map((c) => ({
          key: c.name,
          label: `/${c.name}`,
          detail: c.description,
          mono: true,
          apply: () => setText(`/${c.name} `),
        }))
      : mention
        ? mentionList.map((path) => ({
            key: path,
            label: `@${path}`,
            mono: true,
            apply: () => {
              const next = insertMention(text, mention.start, caret, path);
              setText(next.text);
              placeCaret(next.caret);
            },
          }))
        : [];
  const picked = items.length > 0 ? Math.min(pick, items.length - 1) : -1;

  async function submit() {
    const value = text.trim();
    // While the agent works the message queues (the view decides how).
    if ((!value && images.length === 0) || sending || disabled) return;
    setSending(true);
    const sent = images;
    const ok = await onSend(value, sent);
    setSending(false);
    if (ok) {
      // Only what was sent goes: text typed or images added while the send
      // was in flight stay (review, 2026-10-06).
      setText((cur) => (cur.trim() === value ? '' : cur));
      setRecall(null);
      setImages((cur) => cur.filter((i) => !sent.includes(i)));
      setAttachError(null);
    }
  }

  return (
    <div className="relative">
      {(items.length > 0 || historySearch) && (
        <ul
          role="listbox"
          aria-label={historySearch ? 'Earlier prompts' : matches.length > 0 ? 'Commands' : 'Files'}
          className="absolute bottom-full left-0 mb-1 w-full overflow-hidden rounded-md border border-border bg-surface-elevated py-1 text-[length:calc(12px*var(--ui-font-scale,1))] shadow-md"
        >
          {historySearch && items.length === 0 && (
            <li className="px-3 py-1 text-foreground-muted">No earlier prompt matches</li>
          )}
          {items.map((item, i) => (
            <li
              key={item.key}
              role="option"
              aria-selected={i === picked}
              onMouseDown={(e) => {
                e.preventDefault();
                item.apply();
              }}
              className={cn(
                'flex cursor-pointer gap-2 px-3 py-1',
                i === picked ? 'bg-accent text-accent-foreground' : 'text-foreground',
              )}
            >
              <span className={cn('truncate', item.mono && 'font-mono')}>{item.label}</span>
              {item.detail && <span className="truncate text-foreground-muted">{item.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {images.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {images.map((img, i) => (
            <div key={i} className="group relative">
              <img
                src={`data:${img.mimeType};base64,${img.data}`}
                alt={`Attachment ${i + 1}`}
                className="size-14 rounded border border-border object-cover"
              />
              <button
                type="button"
                aria-label={`Remove attachment ${i + 1}`}
                onClick={() => setImages((list) => list.filter((_, k) => k !== i))}
                className="absolute -right-1.5 -top-1.5 flex size-4 items-center justify-center rounded-full border border-border bg-surface-elevated text-foreground-muted hover:text-foreground"
              >
                <X className="size-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      <div
        className={cn(
          'flex items-end gap-2 rounded-lg border bg-surface px-3 py-2 transition-colors focus-within:border-border-strong',
          error ? 'border-destructive/60' : 'border-border',
        )}
      >
        <textarea
          ref={ref}
          rows={1}
          value={text}
          disabled={disabled}
          aria-label="Message the agent"
          placeholder={
            disabled
              ? 'Starting the agent…'
              : historySearch
                ? 'Search earlier prompts - Esc to go back'
                : busy
                  ? 'Queue a message - Esc to stop'
                  : 'Ask the agent…'
          }
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart);
            setPick(0);
            // Editing a recalled prompt keeps the draft it left: ↓ past the
            // newest still brings that back.
          }}
          onPaste={(e) => {
            const pasted = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
            if (pasted.length === 0 || !acceptsImages) return;
            e.preventDefault();
            const files = pasted.filter((f) => IMAGE_TYPES.has(f.type));
            setAttachError(
              files.length < pasted.length
                ? 'Only PNG, JPEG, GIF and WebP images can be attached.'
                : null,
            );
            void Promise.all(files.map(readImage)).then((read) =>
              setImages((list) => {
                const next = [...list];
                let total = next.reduce((n, img) => n + img.data.length, 0);
                let refused = read.some((r) => r === null);
                for (const img of read) {
                  if (!img) continue;
                  if (next.length >= MAX_IMAGES || total + img.data.length > MAX_IMAGES_B64) {
                    refused = true;
                    continue;
                  }
                  next.push(img);
                  total += img.data.length;
                }
                if (refused)
                  setAttachError('Images are limited to about 4 MB in total per message.');
                return next;
              }),
            );
          }}
          onKeyDown={(e) => {
            // Ctrl+R: search the earlier prompts (again: back to the draft).
            if (e.key === 'r' && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
              e.preventDefault();
              if (historySearch) {
                setText(historySearch.draft);
                setHistorySearch(null);
              } else if (history.length > 0) {
                setHistorySearch({ draft: text });
                setText('');
                setRecall(null);
              }
              setPick(0);
              return;
            }
            if (historySearch && e.key === 'Escape') {
              e.preventDefault();
              setText(historySearch.draft);
              setHistorySearch(null);
              return;
            }
            if (items.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault();
              setPick((p) => (p + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
              return;
            }
            if (items.length > 0 && e.key === 'Tab') {
              e.preventDefault();
              items[picked].apply();
              return;
            }
            // A file or an earlier prompt is taken on Enter; the next Enter sends.
            if (
              items.length > 0 &&
              matches.length === 0 &&
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              items[picked].apply();
              return;
            }
            // Enter on a partly typed command takes the highlighted one
            // first - `/comp` must not go to the agent as is (review,
            // 2026-10-06); the next Enter sends it.
            if (
              matches.length > 0 &&
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              slash &&
              matches[picked].name !== slash[1]
            ) {
              e.preventDefault();
              items[picked].apply();
              return;
            }
            // ↑ at the top line / ↓ at the bottom line walk the history.
            if (
              (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
              !e.shiftKey &&
              !e.altKey &&
              !e.metaKey &&
              !e.ctrlKey
            ) {
              const el = e.currentTarget;
              const atTop = !el.value.slice(0, el.selectionStart).includes('\n');
              const atBottom = !el.value.slice(el.selectionEnd).includes('\n');
              if (
                el.selectionStart === el.selectionEnd &&
                ((e.key === 'ArrowUp' && atTop) || (e.key === 'ArrowDown' && atBottom)) &&
                step(e.key === 'ArrowUp' ? -1 : 1)
              ) {
                e.preventDefault();
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            } else if (e.key === 'Escape' && busy) {
              e.preventDefault();
              onStop();
            }
          }}
          // As tall as the buttons, the line centred in it: one line of text sits
          // level with them, more lines grow upward (the row aligns at the bottom).
          className="max-h-60 min-h-7 flex-1 resize-none overflow-hidden bg-transparent py-[3px] text-[length:calc(13px*var(--ui-font-scale,1))] leading-relaxed text-foreground outline-none placeholder:text-foreground-subtle disabled:opacity-60"
        />
        {busy && (text.trim() || images.length > 0) && (
          <button
            type="button"
            aria-label="Queue"
            title="Queue (Enter) - sent when the agent is ready"
            disabled={sending || disabled}
            onClick={() => void submit()}
            className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border text-foreground transition-opacity hover:bg-muted disabled:opacity-40"
          >
            <ArrowUp className="size-4" />
          </button>
        )}
        {busy ? (
          <button
            type="button"
            aria-label="Stop"
            title="Stop (Esc)"
            onClick={onStop}
            className="flex size-7 shrink-0 items-center justify-center rounded-md bg-foreground text-background transition-opacity hover:opacity-90"
          >
            <Square className="size-3 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            aria-label="Send"
            title="Send (Enter)"
            disabled={(!text.trim() && images.length === 0) || sending || disabled}
            onClick={() => void submit()}
            className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            <ArrowUp className="size-4" />
          </button>
        )}
      </div>
      {(error || attachError) && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {error ?? attachError}
        </p>
      )}
    </div>
  );
}
