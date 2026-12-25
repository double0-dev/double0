import { useEffect, useSyncExternalStore } from 'react';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';

/**
 * The session's shells whose agent a draft borrows the Claude login of,
 * conversation tabs first (where the session's own agent runs).
 */
export function draftPtyIds(layout: WorkspaceLayout | null): string[] {
  if (!layout) return [];
  const tabs = Object.values(layout.tabs);
  const shells = (kind: string): string[] =>
    tabs.flatMap((t) => (t.kind === kind && t.ptyId ? [t.ptyId] : []));
  return [...shells('conversation'), ...shells('terminal')].slice(0, 32);
}

/**
 * Commit message drafts per checkout:
 * one draft at a time per repository, kept here rather than in the commit
 * panel so a draft in flight survives the panel closing with the Changes
 * tool - its answer waits as `ready` until the panel takes it. Window memory
 * only. A locked reply is a refusal: nothing is shown and nothing kept.
 */

export type CommitDraftText = { summary: string; description: string };

export type DraftState =
  | { status: 'idle' }
  | { status: 'running'; model: string }
  | { status: 'ready'; draft: CommitDraftText; model: string }
  | { status: 'error'; error: string };

const IDLE: DraftState = { status: 'idle' };
const states = new Map<string, DraftState>();
const listeners = new Set<() => void>();
/** Each start gets a number: the answer of a draft that was cancelled or replaced never lands. */
const runs = new Map<string, number>();
let runSeq = 0;

/**
 * A draft of the staged changes (the commit panel) and one of every change
 * (the session drawer, `all`) are two drafts of the same checkout.
 */
const keyOf = (root: string, all = false): string => (all ? `${root}\nall` : root);

function set(key: string, state: DraftState): void {
  if (state.status === 'idle') states.delete(key);
  else states.set(key, state);
  for (const l of listeners) l();
}

export function draftState(root: string | null, all = false): DraftState {
  return (root && states.get(keyOf(root, all))) || IDLE;
}

export type StartDraft = {
  root: string;
  amend: boolean;
  /** Every uncommitted change, untracked files included, rather than the index. */
  all?: boolean;
  ptyIds: string[];
  /** '' = the default model. */
  model: string;
  /** false = a summary line only. */
  description?: boolean;
};

/** The label of the default model in the UI. */
export const DEFAULT_MODEL_LABEL = 'haiku';

export async function startCommitDraft(args: StartDraft): Promise<void> {
  const { root } = args;
  const key = keyOf(root, args.all);
  if (draftState(root, args.all).status === 'running') return;
  const run = ++runSeq;
  runs.set(key, run);
  const model = args.model || DEFAULT_MODEL_LABEL;
  set(key, { status: 'running', model });
  let reply: unknown;
  try {
    reply = await window.api.ship.draftCommit({
      root,
      amend: args.amend,
      ...(args.all ? { all: true } : {}),
      ...(args.description === false ? { body: false } : {}),
      ptyIds: args.ptyIds,
      model: args.model || undefined,
    });
  } catch (err) {
    reply = { error: err instanceof Error ? err.message : String(err) };
  }
  if (runs.get(key) !== run) return;
  runs.delete(key);
  const r = reply as {
    summary?: unknown;
    description?: unknown;
    model?: unknown;
    error?: unknown;
    code?: unknown;
  } | null;
  if (r && typeof r.error === 'string') {
    return set(key, r.code === 'ECANCELED' ? IDLE : { status: 'error', error: r.error });
  }
  if (r && typeof r.summary === 'string' && typeof r.description === 'string') {
    return set(key, {
      status: 'ready',
      draft: { summary: r.summary, description: r.description },
      model: typeof r.model === 'string' ? r.model : model,
    });
  }
  set(key, { status: 'error', error: 'The draft came back empty.' });
}

export function cancelCommitDraft(root: string, all = false): void {
  if (draftState(root, all).status !== 'running') return;
  runs.delete(keyOf(root, all));
  set(keyOf(root, all), IDLE);
  void window.api.ship.draftCancel(root);
}

/** Hand the ready draft over (and forget it). */
export function takeCommitDraft(root: string, all = false): CommitDraftText | null {
  const s = draftState(root, all);
  if (s.status !== 'ready') return null;
  set(keyOf(root, all), IDLE);
  return s.draft;
}

/** Drop a ready draft or an error line. */
export function dismissCommitDraft(root: string, all = false): void {
  const s = draftState(root, all);
  if (s.status === 'ready' || s.status === 'error') set(keyOf(root, all), IDLE);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCommitDraft(root: string | null, all = false): DraftState {
  return useSyncExternalStore(subscribe, () => draftState(root, all));
}

/** One message box split the way git reads a message. */
export function splitCommitMessage(message: string): { summary: string; description: string } {
  const [first = '', ...rest] = message.replace(/\r\n?/g, '\n').split('\n');
  return { summary: first.trim(), description: rest.join('\n').trim() };
}

/**
 * Whether drafts can run where a repository lives (Claude Code installed
 * there), asked when a Draft button mounts and again when the window regains
 * focus - an install in a terminal shows up without a restart. `unknown`
 * (not asked yet, or a locked reply) leaves the button as it is.
 */
export type DraftAvailability = 'unknown' | 'available' | 'not-installed' | 'host-down';

const availability = new Map<string, DraftAvailability>();
const asking = new Set<string>();

/** '' = this computer (Settings). */
async function checkAvailability(root: string): Promise<void> {
  if (asking.has(root)) return;
  asking.add(root);
  try {
    const reply: unknown = await window.api.ship.draftStatus(root || undefined);
    const r = reply as { available?: unknown; reason?: unknown } | null;
    const next: DraftAvailability =
      r?.available === true
        ? 'available'
        : r?.available === false && (r.reason === 'not-installed' || r.reason === 'host-down')
          ? r.reason
          : 'unknown';
    if (availability.get(root) !== next) {
      availability.set(root, next);
      for (const l of listeners) l();
    }
  } catch {
    // Unanswered - stays as it was.
  } finally {
    asking.delete(root);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => {
    for (const root of availability.keys()) void checkAvailability(root);
  });
}

/** Availability for `root`'s machine; null = this computer. */
export function useDraftAvailability(root: string | null): DraftAvailability {
  const key = root ?? '';
  const value = useSyncExternalStore(subscribe, () => availability.get(key) ?? 'unknown');
  useEffect(() => {
    if (!availability.has(key)) availability.set(key, 'unknown');
    void checkAvailability(key);
  }, [key]);
  return value;
}

/** Why drafts cannot run, in one sentence; null when they can (or it is not known yet). */
export function draftUnavailableReason(a: DraftAvailability): string | null {
  if (a === 'not-installed') {
    return 'Drafts need Claude Code, which is not installed where this repository lives. Install it and sign in, then try again.';
  }
  if (a === 'host-down') return 'The server this repository lives on is not connected.';
  return null;
}

/** Show `message` as the draft's error line (a press on an unavailable Draft button). */
export function showDraftError(root: string, all: boolean, message: string): void {
  set(keyOf(root, all), { status: 'error', error: message });
}

/** Tests only. */
export function resetCommitDraftsForTests(): void {
  states.clear();
  runs.clear();
  availability.clear();
  asking.clear();
}
