import { useEffect, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { getPooledTerminal } from '@renderer/lib/terminal/pool';
import { isScrolledUp } from './terminal-scroll';

/**
 * The "latest" arrow over a command's terminal, as in the device logs: shown
 * while the user has scrolled the output up, a click goes back to the end.
 * Read on every parsed write and every scroll gesture - the Ghostty engine
 * has no scroll event of its own, so wheel and keys over the terminal ask
 * again on the next frame.
 */
export function TerminalScrollToLatest({ ptyId }: { ptyId: string }) {
  const [up, setUp] = useState(false);
  // The view beside this button may create its terminal a frame or two later.
  const [attempt, setAttempt] = useState(0);
  const hostRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const pooled = getPooledTerminal(ptyId);
    if (!pooled) {
      if (attempt >= 50) return;
      const t = setTimeout(() => setAttempt((n) => n + 1), 100);
      return () => clearTimeout(t);
    }
    const { term } = pooled;
    let frame = 0;
    const check = (): void => setUp(isScrolledUp(term.buffer.active));
    const later = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(check);
    };
    check();
    const subs = [term.onWriteParsed(later)];
    // xterm.js reports its own scrolls; the adapter may not.
    const onScroll = (term as { onScroll?: typeof term.onScroll }).onScroll;
    if (typeof onScroll === 'function') subs.push(onScroll.call(term, later));
    const area = hostRef.current?.parentElement;
    area?.addEventListener('wheel', later, { passive: true, capture: true });
    area?.addEventListener('keydown', later, true);
    return () => {
      cancelAnimationFrame(frame);
      for (const s of subs) s.dispose();
      area?.removeEventListener('wheel', later, true);
      area?.removeEventListener('keydown', later, true);
    };
  }, [ptyId, attempt]);
  return (
    <button
      ref={hostRef}
      type="button"
      aria-label="Scroll to the latest line"
      title="Scroll to the latest line"
      onClick={() => {
        const term = getPooledTerminal(ptyId)?.term;
        term?.scrollToBottom();
        setUp(false);
        term?.focus();
      }}
      className={
        up
          ? 'absolute right-4 bottom-3 z-10 flex size-7 items-center justify-center rounded-full border border-border bg-surface-elevated text-foreground-muted shadow-md transition-colors hover:text-foreground'
          : 'hidden'
      }
    >
      <ArrowDown className="size-3.5" />
    </button>
  );
}
