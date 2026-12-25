import { describe, expect, it } from 'vitest';
import {
  hunkRuns,
  numberedLines,
  parsePatch,
  printedFileLanguage,
  toolOutputView,
} from './tool-output';

const GIT_SHOW = [
  'commit 1234abcd',
  'Author: Emma Wilson <emmaw@example.com>',
  '',
  '    Fix the math',
  '',
  'diff --git a/src/math.ts b/src/math.ts',
  'index 1111111..2222222 100644',
  '--- a/src/math.ts',
  '+++ b/src/math.ts',
  '@@ -1,3 +1,3 @@',
  ' export const a = 1;',
  '-export const b = 2;',
  '+export const b = 3;',
  ' export const c = 4;',
  'diff --git a/README.md b/README.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/README.md',
  '@@ -0,0 +1 @@',
  '+# acme',
  '',
].join('\n');

describe('parsePatch', () => {
  it('splits a git show into its commit header and one diff per file', () => {
    const view = parsePatch(GIT_SHOW);
    expect(view?.kind).toBe('diff');
    if (view?.kind !== 'diff') return;
    expect(view.preamble).toBe(
      'commit 1234abcd\nAuthor: Emma Wilson <emmaw@example.com>\n\n    Fix the math',
    );
    expect(view.files.map((f) => [f.path, f.adds, f.dels])).toEqual([
      ['src/math.ts', 1, 1],
      ['README.md', 1, 0],
    ]);
    // The file header's `--- a/…` is not read as a removed line.
    expect(view.files[0].hunks[0].lines.map((l) => l.kind)).toEqual([
      'context',
      'del',
      'add',
      'context',
    ]);
  });

  it('reads a plain diff -u with no git header, the deleted file by its old path', () => {
    const view = parsePatch('--- old/a.py\t2026-11-08\n+++ /dev/null\n@@ -1 +0,0 @@\n-print(1)\n');
    expect(view?.kind === 'diff' && view.files.map((f) => f.path)).toEqual(['old/a.py']);
  });

  it('leaves output that only mentions a diff alone', () => {
    expect(parsePatch('--- run summary ---\n+++ 3 passed\n')).toBeNull();
    expect(parsePatch('diff --git a/x b/x\nBinary files differ\n')).toBeNull();
  });
});

describe('printedFileLanguage', () => {
  it('colors what a file printer shows, the path in a variable too', () => {
    expect(printedFileLanguage('sed -n 835,958p src/main/claude-status-hooks.test.ts')).toBe('ts');
    expect(
      printedFileLanguage(
        'f=src/main/claude-status-hooks.test.ts; sed -n 1,40p $f; grep -n "describe" $f | sed -n 1,80p',
      ),
    ).toBe('ts');
    expect(printedFileLanguage('cat "pro/renderer/chat/chat.css"')).toBe('css');
  });

  it('stays plain for a command that only names a file, or files of two languages', () => {
    // A test run prints a report, not the file.
    expect(printedFileLanguage('npx vitest run src/a.test.ts')).toBeNull();
    expect(printedFileLanguage('cat a.ts b.py')).toBeNull();
    expect(printedFileLanguage('tail -n 20 build.log')).toBeNull();
  });
});

describe('numberedLines', () => {
  it("splits off a Read's line numbers, either format", () => {
    expect(numberedLines('1\tconst a = 1;\n2\t\n3\tconst b = 2;\n')).toEqual([
      { no: 1, text: 'const a = 1;' },
      { no: 2, text: '' },
      { no: 3, text: 'const b = 2;' },
    ]);
    expect(numberedLines('    9→x\n   10→y')).toEqual([
      { no: 9, text: 'x' },
      { no: 10, text: 'y' },
    ]);
  });

  it("keeps a number that is only some lines' own text", () => {
    expect(numberedLines('1\tstep one\nthen more')).toEqual([
      { no: null, text: '1\tstep one' },
      { no: null, text: 'then more' },
    ]);
  });
});

describe('toolOutputView', () => {
  it("colors a Read by its file's language", () => {
    const view = toolOutputView('1\tconst a = 1;\n', { kind: 'read', paths: ['/repo/a.ts'] });
    expect(view).toEqual({ kind: 'code', lang: 'ts', lines: [{ no: 1, text: 'const a = 1;' }] });
  });

  it('shows a diff whatever command printed it, and anything else plain', () => {
    expect(toolOutputView(GIT_SHOW, { kind: 'execute', command: 'git show HEAD' }).kind).toBe(
      'diff',
    );
    expect(toolOutputView('3 passed', { kind: 'execute', command: 'pnpm test' })).toEqual({
      kind: 'plain',
      text: '3 passed',
    });
    expect(toolOutputView('hello', { kind: 'read', paths: ['/repo/notes.unknown'] }).kind).toBe(
      'plain',
    );
  });
});

describe('hunkRuns', () => {
  it('colors each side as one text and aligns the runs with the rows', () => {
    const runs = hunkRuns(
      [
        { kind: 'context', text: 'const s = `a' },
        { kind: 'del', text: 'old`;' },
        { kind: 'add', text: 'new`;' },
      ],
      'ts',
    );
    expect(runs).toHaveLength(3);
    // The template string opened on the context row carries into both sides.
    const cls = (i: number) => runs?.[i]?.[0]?.className ?? '';
    expect(cls(1)).toBe(cls(2));
    expect(cls(1)).toContain('th-');
    expect(runs?.[2]?.map((r) => r.text).join('')).toBe('new`;');
  });

  it('is null for an unknown language', () => {
    expect(hunkRuns([{ kind: 'add', text: 'x' }], null)).toBeNull();
  });
});
