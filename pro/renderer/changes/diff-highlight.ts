import { isMonacoLoaded } from '@renderer/lib/monaco/monaco-loaded';
import type { DiffHunk, DiffLine } from '@renderer/lib/git/diff';

/**
 * Syntax highlighting for the Changes code surfaces (the diff view, the
 * session changes drawer and the merge view), colored by Monaco itself so they
 * and the editor share one look. Each hunk side (old = context+deletions,
 * new = context+additions) - or, for the merge view, each side's whole
 * document - is colorized as one block, so multi-line constructs (block
 * comments, template strings) color correctly. `monaco.editor.colorize` yields
 * `mtk*` token spans styled by the global Monaco theme stylesheet; rows carry
 * those class names instead of inline colors, so a theme change restyles past
 * diffs for free.
 *
 * Highlighting is best-effort and async (the Monaco chunk lazy-loads): callers
 * render plain text until the tokens resolve, and keep plain text when the
 * language is unknown, a side is pathologically large, or Monaco isn't loaded
 * yet and the diff view is the first surface up.
 */

/** One rendered run of a diff line: its text plus the Monaco token class. */
export type HlToken = { text: string; className?: string };

// Skip highlighting a side larger than this (chars) - pathological blobs
// (minified bundles, generated files) aren't worth the tokenize cost.
const MAX_SIDE_CHARS = 200_000;

const sideChars = (texts: string[]): number => texts.reduce((n, t) => n + t.length + 1, 0);

/** Parse `monaco.editor.colorize` HTML into per-line token runs. */
function parseColorized(html: string): HlToken[][] {
  const host = document.createElement('div');
  host.innerHTML = html;
  const lines: HlToken[][] = [[]];
  const walk = (node: Node, className?: string): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      if (text) lines[lines.length - 1].push({ text, className });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.tagName === 'BR') {
      lines.push([]);
      return;
    }
    const cls = el.tagName === 'SPAN' && el.className ? el.className : className;
    for (const child of el.childNodes) walk(child, cls);
  };
  for (const child of host.childNodes) walk(child);
  // colorize emits a trailing <br/>; drop the empty last line it creates.
  if (lines.length > 1 && lines[lines.length - 1].length === 0) lines.pop();
  return lines;
}

// Colorized sides by `languageId \0 text`, most recently used last. Reopening
// a file (or a refresh that leaves most hunks alone) then colors synchronously
// on the first render instead of flashing plain text before the async
// colorize lands.
const SIDE_CACHE_MAX = 400;
const sideCache = new Map<string, HlToken[][]>();

const sideKey = (texts: string[], languageId: string): string =>
  `${languageId}\0${texts.join('\n')}`;

function peekSide(texts: string[], languageId: string): HlToken[][] | undefined {
  const key = sideKey(texts, languageId);
  const hit = sideCache.get(key);
  if (hit) {
    sideCache.delete(key);
    sideCache.set(key, hit);
  }
  return hit;
}

async function highlightSide(texts: string[], languageId: string): Promise<HlToken[][]> {
  const cached = peekSide(texts, languageId);
  if (cached) return cached;
  const { colorizeText } = await import('@renderer/lib/monaco/monaco');
  const tokens = parseColorized(await colorizeText(texts.join('\n'), languageId));
  sideCache.set(sideKey(texts, languageId), tokens);
  if (sideCache.size > SIDE_CACHE_MAX) sideCache.delete(sideCache.keys().next().value!);
  return tokens;
}

// Path -> resolved language (null = plain). Only filled once Monaco is up, so
// an early "unknown" never sticks.
const languageCache = new Map<string, string | null>();

/** The cached language for `path`: a language id, null when it is known to be
 * plain text, undefined when it hasn't been resolved yet. */
export function cachedDiffLanguage(path: string): string | null | undefined {
  return languageCache.get(path);
}

/** The Monaco language id for a diff target's path, or undefined when the
 * language is unknown OR the Monaco stack isn't up yet (don't force the
 * multi-megabyte chunk in just for diff colors - the editor warmup loads it). */
export async function diffLanguageForPath(path: string): Promise<string | undefined> {
  if (!isMonacoLoaded()) return undefined;
  const cached = languageCache.get(path);
  if (cached !== undefined) return cached ?? undefined;
  const { languageIdForPath } = await import('@renderer/lib/monaco/monaco');
  const id = await languageIdForPath(path);
  languageCache.set(path, id ?? null);
  return id;
}

/**
 * Map every line in a hunk to its highlighted tokens. Additions and context
 * are colored from the new side, deletions from the old side. Resolves to an
 * empty map if a side is too large or colorizing throws - callers fall back
 * to rendering the raw line text.
 */
export async function highlightHunk(
  hunk: DiffHunk,
  languageId: string,
): Promise<Map<DiffLine, HlToken[]>> {
  const sides = hunkSides(hunk);
  if (!sides) return new Map();
  try {
    const newTokens = await highlightSide(sides.newTexts, languageId);
    // Deletions have no new-side counterpart; colorize the old side for them.
    const oldTokens = sides.hasDel ? await highlightSide(sides.oldTexts, languageId) : null;
    return hunkMap(sides, newTokens, oldTokens);
  } catch {
    return new Map();
  }
}

/** `highlightHunk`, synchronously from the cache: the hunk's token map when
 * its sides were colorized before (or it is too large to color - an empty
 * map), else null. */
export function peekHunk(hunk: DiffHunk, languageId: string): Map<DiffLine, HlToken[]> | null {
  const sides = hunkSides(hunk);
  if (!sides) return new Map();
  const newTokens = peekSide(sides.newTexts, languageId);
  if (!newTokens) return null;
  const oldTokens = sides.hasDel ? peekSide(sides.oldTexts, languageId) : null;
  if (sides.hasDel && !oldTokens) return null;
  return hunkMap(sides, newTokens, oldTokens ?? null);
}

type HunkSides = {
  newLines: DiffLine[];
  oldLines: DiffLine[];
  newTexts: string[];
  oldTexts: string[];
  hasDel: boolean;
};

/** The hunk split into its two sides, or null when a side is too large. */
function hunkSides(hunk: DiffHunk): HunkSides | null {
  const newLines = hunk.lines.filter((l) => l.kind !== 'del');
  const oldLines = hunk.lines.filter((l) => l.kind !== 'add');
  const newTexts = newLines.map((l) => l.text);
  const oldTexts = oldLines.map((l) => l.text);
  if (Math.max(sideChars(newTexts), sideChars(oldTexts)) > MAX_SIDE_CHARS) return null;
  return { newLines, oldLines, newTexts, oldTexts, hasDel: oldLines.some((l) => l.kind === 'del') };
}

function hunkMap(
  sides: HunkSides,
  newTokens: HlToken[][],
  oldTokens: HlToken[][] | null,
): Map<DiffLine, HlToken[]> {
  const map = new Map<DiffLine, HlToken[]>();
  sides.newLines.forEach((line, i) => map.set(line, newTokens[i] ?? [{ text: line.text }]));
  sides.oldLines.forEach((line, i) => {
    if (line.kind === 'del') map.set(line, oldTokens?.[i] ?? [{ text: line.text }]);
  });
  return map;
}

/**
 * Tokens for every line of a whole document (the merge view colors each side
 * - ours, theirs - this way, and its output reuses the side tokens by source
 * line). Index `i` holds line `i`'s runs, always at least the raw text, so a
 * caller can `tokens[i]` straight into a row. Resolves to null when the
 * document is too large or colorizing throws - render plain text then.
 */
export async function highlightLines(
  lines: string[],
  languageId: string,
): Promise<HlToken[][] | null> {
  if (sideChars(lines) > MAX_SIDE_CHARS) return null;
  try {
    const tokens = await highlightSide(lines, languageId);
    return lines.map((text, i) => (tokens[i]?.length ? tokens[i] : [{ text }]));
  } catch {
    return null;
  }
}
