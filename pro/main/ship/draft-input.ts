/**
 * What a commit message draft's model reads:
 * the branch, the repository's recent subjects as a style sample,
 * the staged files' stat and as much of the staged patch as fits. Pure - the
 * git reads are the IPC module's.
 *
 * A patch is trimmed, never cut mid-hunk: a generated or binary file is named
 * with its stat only, then whole files go in smallest first while they fit
 * the budget, the next file contributes the hunks that still fit, and the
 * rest are named. The text always says what it left out, so the model never
 * describes a change it did not see as the whole of it.
 */

/** Total characters of patch text a draft reads. */
export const PATCH_BUDGET = 40_000;
/** Recent subjects shown as the style sample. */
export const SUBJECT_SAMPLE = 20;

/** Lockfiles and build output: read by name, never by content. */
const GENERATED_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'Cargo.lock',
  'Gemfile.lock',
  'composer.lock',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'go.sum',
  'Podfile.lock',
  'pubspec.lock',
  'flake.lock',
]);
const GENERATED_PATTERNS = [
  /\.min\.(js|css|mjs)$/i,
  /\.snap$/i,
  /\.map$/i,
  /(^|\/)(dist|build|out|vendor|node_modules|\.next|coverage)\//,
  /\.gen\.[a-z]+$/i,
];

/** Whether a path is generated output a draft names but does not read. */
export function isGeneratedPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return GENERATED_NAMES.has(name) || GENERATED_PATTERNS.some((re) => re.test(path));
}

export type PatchFile = {
  /** The file's path after the change (`b/` side; the `a/` side for a delete). */
  path: string;
  /** The `diff --git` header lines up to the first hunk. */
  header: string;
  hunks: string[];
  binary: boolean;
};

/** A `git diff` patch split per file and per hunk. Text before the first file is dropped. */
export function splitPatch(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  const lines = patch.split('\n');
  let current: PatchFile | null = null;
  let hunk: string[] | null = null;
  let header: string[] = [];
  const close = (): void => {
    if (!current) return;
    if (hunk) current.hunks.push(hunk.join('\n'));
    if (!current.header) current.header = header.join('\n');
    files.push(current);
    current = null;
    hunk = null;
    header = [];
  };
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      close();
      current = { path: pathOfHeader(line), header: '', hunks: [], binary: false };
      header = [line];
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      if (hunk) current.hunks.push(hunk.join('\n'));
      else current.header = header.join('\n');
      hunk = [line];
      continue;
    }
    if (hunk) {
      hunk.push(line);
      continue;
    }
    if (line.startsWith('+++ b/')) current.path = line.slice(6);
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') current.binary = true;
    header.push(line);
  }
  close();
  // A trailing newline leaves an empty last line in the last hunk.
  for (const f of files) {
    const last = f.hunks.length - 1;
    if (last >= 0) f.hunks[last] = f.hunks[last].replace(/\n+$/, '');
  }
  return files;
}

function pathOfHeader(line: string): string {
  // `diff --git a/x b/x` - the `+++ b/` line corrects a path with spaces.
  const m = / b\/(.*)$/.exec(line);
  return m ? m[1] : line.slice('diff --git '.length);
}

const fileText = (f: PatchFile): string => [f.header, ...f.hunks].join('\n');

export type TrimmedPatch = {
  text: string;
  /** Files named without their content (generated, binary, past the budget). */
  omitted: string[];
  /** Whether anything of a file that was read was left out. */
  truncated: boolean;
};

/** The patch fitted into `budget` characters at file and hunk boundaries. */
export function trimPatch(patch: string, budget = PATCH_BUDGET): TrimmedPatch {
  const files = splitPatch(patch);
  const omitted: string[] = [];
  const readable: PatchFile[] = [];
  for (const f of files) {
    if (f.binary || isGeneratedPath(f.path)) omitted.push(f.path);
    else readable.push(f);
  }
  const kept = new Map<PatchFile, string>();
  let left = budget;
  let truncated = false;
  const bySize = [...readable].sort((a, b) => fileText(a).length - fileText(b).length);
  for (const f of bySize) {
    const whole = fileText(f);
    if (whole.length + 1 <= left) {
      kept.set(f, whole);
      left -= whole.length + 1;
      continue;
    }
    // The first file that does not fit gives the hunks that still do; a
    // header alone tells the model nothing, so a file with none is named.
    const parts = [f.header];
    let size = f.header.length + 1;
    let any = false;
    for (const h of f.hunks) {
      if (size + h.length + 1 > left) break;
      parts.push(h);
      size += h.length + 1;
      any = true;
    }
    truncated = true;
    if (any) {
      parts.push(`… (${f.hunks.length - (parts.length - 1)} more hunks in ${f.path} not shown)`);
      const text = parts.join('\n');
      kept.set(f, text);
      left -= text.length + 1;
    } else {
      omitted.push(f.path);
    }
  }
  const text = readable
    .filter((f) => kept.has(f))
    .map((f) => kept.get(f))
    .join('\n');
  return { text, omitted, truncated: truncated || omitted.length > 0 };
}

export type CommitDraftSource = {
  branch: string | null;
  /** Recent commit subjects, newest first (`git log --format=%s`). */
  subjects: string[];
  /** `git diff --cached --stat` output. */
  stat: string;
  /** `git diff --cached` output. */
  patch: string;
  /** Amending: the amended commit's own message and patch join the input. */
  amend?: { message: string; patch: string } | null;
  /** `all`: every uncommitted change (the session drawer commits them all), not the index. */
  scope?: 'staged' | 'all';
};

/** The data block a commit draft reads, with the budget applied across both patches. */
export function commitDraftInput(src: CommitDraftSource, budget = PATCH_BUDGET): string {
  const parts: string[] = [];
  if (src.branch) parts.push(`Branch: ${src.branch}`);
  const sample = src.subjects
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, SUBJECT_SAMPLE);
  if (sample.length) {
    parts.push(`Recent commit subjects in this repository (newest first):\n${sample.join('\n')}`);
  }
  // The amended commit's own change is half of what the new message describes.
  const staged = src.amend ? Math.floor(budget / 2) : budget;
  if (src.amend) {
    const amended = trimPatch(src.amend.patch, budget - staged);
    parts.push(`The commit being amended - its current message:\n${src.amend.message.trim()}`);
    parts.push(section('Its changes', amended));
  }
  const all = src.scope === 'all';
  if (src.stat.trim()) parts.push(`${all ? 'Changed' : 'Staged'} files:\n${src.stat.trimEnd()}`);
  if (src.patch.trim() || !src.amend) {
    const title = src.amend ? 'Changes staged on top of it' : all ? 'Changes' : 'Staged changes';
    parts.push(section(title, trimPatch(src.patch, staged)));
  }
  return parts.join('\n\n');
}

function section(title: string, t: TrimmedPatch): string {
  const lines = [`${title}:`, t.text || '(no readable content)'];
  if (t.omitted.length) {
    const shown = t.omitted.slice(0, 30);
    const more = t.omitted.length - shown.length;
    lines.push(
      `Not shown (generated, binary or past the size limit): ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`,
    );
  }
  if (t.truncated) lines.push('(The changes above are incomplete.)');
  return lines.join('\n');
}

export type RequestDraftSource = {
  head: string;
  base: string;
  /** `git log base..head` entries, newest first: subject, blank line, body. */
  commits: string[];
  /** `git diff --stat base...head`. */
  stat: string;
  /** `git diff base...head`. */
  patch: string;
  /** The repository's request template, if it has one. */
  template?: string | null;
};

/** Commits a request draft reads, at most. */
export const COMMIT_SAMPLE = 50;
const TEMPLATE_MAX = 8 * 1024;

/** The data block a pull / merge request draft reads. */
export function requestDraftInput(src: RequestDraftSource, budget = PATCH_BUDGET): string {
  const parts = [`Source branch: ${src.head}`, `Target branch: ${src.base}`];
  const commits = src.commits.map((c) => c.trim()).filter(Boolean);
  if (commits.length) {
    const shown = commits.slice(0, COMMIT_SAMPLE);
    const more = commits.length - shown.length;
    parts.push(
      `Commits on the branch (newest first):\n${shown.join('\n---\n')}${more > 0 ? `\n… and ${more} older commits` : ''}`,
    );
  }
  if (src.template?.trim()) {
    parts.push(`The repository's request template:\n${src.template.trim().slice(0, TEMPLATE_MAX)}`);
  }
  if (src.stat.trim()) parts.push(`Changed files:\n${src.stat.trimEnd()}`);
  parts.push(section('Changes', trimPatch(src.patch, budget)));
  return parts.join('\n\n');
}
