/**
 * The background work a terminal chat's agent has running (chat-state.ts ›
 * `ChatBackgroundTask`): started by a tool call that returned while its work
 * went on - a background agent, a command run or moved to the background, a
 * monitor - and over when the agent hears it ended. The translators
 * (claude-transcript.ts, codex-rollout.ts) feed it what their log says and
 * emit `double0.background` with the whole list whenever it changed.
 *
 * Pure: no I/O.
 */
import type { ChatBackgroundKind, ChatBackgroundTask } from './chat-state';

/** Tasks listed at once: a runaway loop of background starts must not grow the view forever. */
export const MAX_BACKGROUND_TASKS = 50;
const TITLE_MAX = 160;

export class BackgroundTasks {
  private readonly running = new Map<string, ChatBackgroundTask>();
  /** The list as last emitted, to tell a change from a repeat. */
  private emitted = '[]';

  start(id: string, kind: ChatBackgroundKind, title: string): void {
    if (!id) return;
    const clean = title.replace(/\s+/g, ' ').trim();
    this.running.set(id, {
      id,
      kind,
      title: clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX)}…` : clean || id,
    });
    while (this.running.size > MAX_BACKGROUND_TASKS) {
      this.running.delete(this.running.keys().next().value as string);
    }
  }

  end(id: string): void {
    this.running.delete(id);
  }

  has(id: string): boolean {
    return this.running.has(id);
  }

  /** Everything ended at once (the agent's process went, and its background work with it). */
  clear(): void {
    this.running.clear();
  }

  list(): ChatBackgroundTask[] {
    return [...this.running.values()];
  }

  /** The list, when it differs from the one last returned here; null otherwise. */
  changed(): ChatBackgroundTask[] | null {
    const list = this.list();
    const key = JSON.stringify(list);
    if (key === this.emitted) return null;
    this.emitted = key;
    return list;
  }
}
