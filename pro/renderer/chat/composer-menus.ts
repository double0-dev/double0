import fuzzysort from 'fuzzysort';
import { isWithin, relativeTo } from '@renderer/lib/path-within';

/**
 * The composer's two menus besides `/` (chat-composer.tsx): `@` mentions of
 * the conversation's files - the agent reads `@path` as the terminal's
 * prompt does - and Ctrl+R, a search over the earlier prompts. Pure, for
 * tests.
 */

/** The `@token` the caret stands at the end of: where it starts and what is typed after the `@`. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length - 1, query: m[2] };
}

/** `text` with the mention at `start` (up to `caret`) replaced by `@path `; the caret after it. */
export function insertMention(
  text: string,
  start: number,
  caret: number,
  path: string,
): { text: string; caret: number } {
  // A path with a space would end the mention there: quoted, as the CLI takes it.
  const token = /\s/.test(path) ? `@"${path}" ` : `@${path} `;
  return { text: text.slice(0, start) + token + text.slice(caret), caret: start + token.length };
}

/**
 * The folder a conversation's paths are relative to, as the file index knows
 * it: the folder itself, or - for a session in its own worktree
 * (`<repo>/.worktree/<name>`, which the index skips) - the repository it was
 * made from, whose files the worktree holds too.
 */
export function mentionIndexRoot(cwd: string): string {
  const at = cwd.replace(/\\/g, '/').indexOf('/.worktree/');
  return at === -1 ? cwd : cwd.slice(0, at);
}

/** The indexed files a conversation in `cwd` can mention, relative to it. */
export function mentionableFiles(cwd: string, paths: readonly string[]): string[] {
  const index = mentionIndexRoot(cwd);
  const out: string[] = [];
  for (const p of paths) {
    if (!isWithin(p, index) || p === index) continue;
    out.push(relativeTo(p, index).replace(/\\/g, '/'));
  }
  return out;
}

/** The best matches for `query` among `files` (the shortest paths first while nothing is typed). */
export function mentionMatches(query: string, files: readonly string[], limit = 8): string[] {
  if (!query) return [...files].sort((a, b) => a.length - b.length).slice(0, limit);
  // threshold 0: every match, ranked (fuzzysort 4's default drops scores under .5).
  return fuzzysort.go(query, files, { limit, threshold: 0 }).map((r) => r.target);
}

/** Earlier prompts holding `query`, newest first, each once. */
export function historyMatches(query: string, history: readonly string[], limit = 8): string[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = history.length - 1; i >= 0 && out.length < limit; i--) {
    const h = history[i];
    if (seen.has(h) || (q && !h.toLowerCase().includes(q))) continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}
