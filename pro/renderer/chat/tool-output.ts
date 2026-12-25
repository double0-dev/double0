import { parseUnifiedDiff, type DiffHunk } from '@renderer/lib/git/diff';
import {
  highlightCodeLines,
  languageForPath,
  type CodeRun,
} from '@renderer/lib/markdown/highlight';

/**
 * How a chat tool card shows a tool's output:
 * a unified diff (`git diff`, `git show`, `diff -u`) as a colored diff per
 * file, a file's text (a Read, a `cat` / `sed -n` / `head` of one file) as
 * highlighted code with its line numbers, anything else as plain text.
 * Pure, for tests.
 */
export type CodeLine = { no: number | null; text: string };

export type PatchFile = { path: string | null; hunks: DiffHunk[]; adds: number; dels: number };

export type ToolOutputView =
  | { kind: 'plain'; text: string }
  | { kind: 'code'; lang: string; lines: CodeLine[] }
  | { kind: 'diff'; preamble: string; files: PatchFile[] };

/** Programs whose output is a file's own text. */
const FILE_PRINTERS = new Set(['cat', 'sed', 'head', 'tail', 'nl', 'bat', 'less', 'more']);

export function toolOutputView(
  output: string,
  ctx: { kind?: string; command?: string | null; paths?: string[] },
): ToolOutputView {
  const patch = parsePatch(output);
  if (patch) return patch;
  const lang =
    ctx.kind === 'read'
      ? sameLanguage(ctx.paths ?? [])
      : ctx.command
        ? printedFileLanguage(ctx.command)
        : null;
  if (!lang) return { kind: 'plain', text: output };
  return { kind: 'code', lang, lines: numberedLines(output) };
}

/** The one language every path shares; null for none or a mix. */
function sameLanguage(paths: string[]): string | null {
  const langs = new Set(paths.map(languageForPath));
  if (langs.size !== 1) return null;
  return [...langs][0];
}

/**
 * The language of the file a shell command prints: the command runs a file
 * printer (`cat`, `sed`, `head`…) and every path in it with a known language
 * shares one. A test run naming `foo.test.ts` prints a report, not the file,
 * so a command without a printer stays plain.
 */
export function printedFileLanguage(command: string): string | null {
  const words = command.split(/[\s;|&()]+/).filter(Boolean);
  if (!words.some((w) => FILE_PRINTERS.has(w))) return null;
  const paths = words
    .map((w) => w.replace(/^[A-Za-z_][A-Za-z0-9_]*=/, '').replace(/^['"]|['"]$/g, ''))
    .filter((w) => /[\w-]\.[A-Za-z0-9]+$/.test(w) || /(^|\/)(Dockerfile|\.env[\w.-]*)$/.test(w))
    .filter((w) => languageForPath(w) !== null);
  return sameLanguage(paths);
}

/**
 * The output's lines with the line numbers a Read or `cat -n` puts in front
 * (`     1→text`, `1\ttext`) split off - only when every non-empty line has
 * one, so a number at the start of real text is never eaten.
 */
export function numberedLines(output: string): CodeLine[] {
  const raw = output.endsWith('\n') ? output.slice(0, -1) : output;
  const lines = raw.split('\n');
  const re = /^ *(\d+)(?:→|\t)(.*)$/;
  const numbered = lines.some((l) => l !== '') && lines.every((l) => l === '' || re.test(l));
  if (!numbered) return lines.map((text) => ({ no: null, text }));
  return lines.map((l) => {
    const m = re.exec(l);
    return m ? { no: Number(m[1]), text: m[2] } : { no: null, text: l };
  });
}

const HUNK = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * A unified diff in the output, split per file: text before the first file
 * (a commit header of `git show`) is the preamble. Null when the output holds
 * no file header followed by a hunk.
 */
export function parsePatch(output: string): ToolOutputView | null {
  const lines = output.split('\n');
  // A file starts at `diff --git`, or at a `---` / `+++` pair outside one.
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('diff --git ')) starts.push(i);
    else if (
      lines[i].startsWith('--- ') &&
      lines[i + 1]?.startsWith('+++ ') &&
      HUNK.test(lines[i + 2] ?? '') &&
      !insideGitBlock(lines, i, starts)
    ) {
      starts.push(i);
    }
  }
  if (starts.length === 0) return null;
  const files: PatchFile[] = [];
  for (let k = 0; k < starts.length; k++) {
    const block = lines.slice(starts[k], starts[k + 1] ?? lines.length);
    const parsed = parseUnifiedDiff(block.join('\n'));
    files.push({
      path: patchPath(block),
      hunks: parsed.hunks,
      adds: parsed.adds,
      dels: parsed.dels,
    });
  }
  if (!files.some((f) => f.hunks.length > 0)) return null;
  return { kind: 'diff', preamble: lines.slice(0, starts[0]).join('\n').trimEnd(), files };
}

/** A `---` line belonging to the `diff --git` block opened just before it. */
function insideGitBlock(lines: string[], i: number, starts: number[]): boolean {
  const last = starts[starts.length - 1];
  if (last === undefined || !lines[last].startsWith('diff --git ')) return false;
  for (let k = last + 1; k < i; k++) if (HUNK.test(lines[k])) return false;
  return true;
}

function patchPath(block: string[]): string | null {
  const strip = (p: string) => p.replace(/\t.*$/, '').replace(/^[ab]\//, '');
  const plus = block.find((l) => l.startsWith('+++ '))?.slice(4);
  if (plus && plus !== '/dev/null') return strip(plus);
  const minus = block.find((l) => l.startsWith('--- '))?.slice(4);
  if (minus && minus !== '/dev/null') return strip(minus);
  const git = /^diff --git a\/(.*) b\/(.*)$/.exec(block[0] ?? '');
  return git ? git[2] : null;
}

/**
 * Syntax colors for a hunk's rows, aligned with `lines`: each side (context +
 * removed, context + added) is colored as one text so constructs spanning
 * rows color right. Null for an unknown language.
 */
export function hunkRuns(
  lines: Array<{ kind: 'context' | 'add' | 'del'; text: string }>,
  lang: string | null,
): Array<CodeRun[] | undefined> | null {
  if (!lang) return null;
  const oldSide = lines.filter((l) => l.kind !== 'add');
  const newSide = lines.filter((l) => l.kind !== 'del');
  const old = highlightCodeLines(oldSide.map((l) => l.text).join('\n'), lang);
  const next = highlightCodeLines(newSide.map((l) => l.text).join('\n'), lang);
  if (!old || !next) return null;
  let o = 0;
  let n = 0;
  return lines.map((l) => {
    if (l.kind === 'del') return old[o++];
    if (l.kind === 'add') return next[n++];
    o++;
    return next[n++];
  });
}
