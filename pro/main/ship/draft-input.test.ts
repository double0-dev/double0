import { describe, expect, it } from 'vitest';
import { commitDraftInput, isGeneratedPath, splitPatch, trimPatch } from './draft-input';

/** A one-file patch whose single hunk carries `lines` added lines. */
function filePatch(path: string, lines: number, hunks = 1): string {
  const out = [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
  ];
  for (let h = 0; h < hunks; h++) {
    out.push(`@@ -${h * 10 + 1},0 +${h * 10 + 1},${lines} @@`);
    for (let i = 0; i < lines; i++) out.push(`+line ${h}-${i} of ${path}`);
  }
  return out.join('\n');
}

describe('splitPatch', () => {
  it('splits a patch per file and per hunk, keeping each header', () => {
    const files = splitPatch(`${filePatch('src/a.ts', 2, 2)}\n${filePatch('src/b.ts', 1)}\n`);
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(files[0].hunks).toHaveLength(2);
    expect(files[0].header).toContain('+++ b/src/a.ts');
    expect(files[1].hunks[0].endsWith('+line 0-0 of src/b.ts')).toBe(true);
  });

  it('marks a binary file', () => {
    const patch = [
      'diff --git a/logo.png b/logo.png',
      'index 1111111..2222222 100644',
      'Binary files a/logo.png and b/logo.png differ',
    ].join('\n');
    expect(splitPatch(patch)).toEqual([
      expect.objectContaining({ path: 'logo.png', binary: true, hunks: [] }),
    ]);
  });

  it('takes a path with spaces from the +++ line', () => {
    const files = splitPatch(filePatch('docs/release notes.md', 1));
    expect(files[0].path).toBe('docs/release notes.md');
  });
});

describe('isGeneratedPath', () => {
  it('names lockfiles and build output, not source', () => {
    for (const p of [
      'pnpm-lock.yaml',
      'web/package-lock.json',
      'dist/app.js',
      'a.min.js',
      'x/__snapshots__/y.snap',
    ]) {
      expect(isGeneratedPath(p), p).toBe(true);
    }
    for (const p of ['src/lock.ts', 'distance.ts', 'README.md']) {
      expect(isGeneratedPath(p), p).toBe(false);
    }
  });
});

describe('trimPatch', () => {
  it('keeps everything that fits and says nothing is missing', () => {
    const t = trimPatch(filePatch('src/a.ts', 3), 10_000);
    expect(t.text).toContain('+line 0-2 of src/a.ts');
    expect(t).toMatchObject({ omitted: [], truncated: false });
  });

  it('names generated and binary files without reading them', () => {
    const patch = `${filePatch('pnpm-lock.yaml', 50)}\n${filePatch('src/a.ts', 1)}`;
    const t = trimPatch(patch, 10_000);
    expect(t.omitted).toEqual(['pnpm-lock.yaml']);
    expect(t.text).not.toContain('pnpm-lock.yaml');
    expect(t.truncated).toBe(true);
  });

  it('fills the budget smallest file first, keeping the original order', () => {
    const big = filePatch('src/big.ts', 200);
    const small = filePatch('src/small.ts', 2);
    const t = trimPatch(`${big}\n${small}`, small.length + 50);
    expect(t.text).toContain('src/small.ts');
    expect(t.omitted).toEqual(['src/big.ts']);
  });

  it('cuts a file that does not fit at a hunk boundary and says how many hunks are left', () => {
    const patch = filePatch('src/a.ts', 20, 3);
    const oneHunk = splitPatch(patch)[0];
    const budget = oneHunk.header.length + oneHunk.hunks[0].length + 10;
    const t = trimPatch(patch, budget);
    expect(t.text).toContain('+line 0-19 of src/a.ts');
    expect(t.text).not.toContain('+line 1-0');
    expect(t.text).toContain('2 more hunks in src/a.ts not shown');
    expect(t.truncated).toBe(true);
    // The kept hunk is whole: its first and last lines are both there.
    expect(t.text).toContain('+line 0-0 of src/a.ts');
  });
});

describe('commitDraftInput', () => {
  it('carries the branch, the style sample, the stat and the patch', () => {
    const text = commitDraftInput({
      branch: 'add-export',
      subjects: ['Add the export dialog', 'Fix the import of old files', ''],
      stat: ' src/a.ts | 2 ++\n 1 file changed\n',
      patch: filePatch('src/a.ts', 2),
    });
    expect(text).toContain('Branch: add-export');
    expect(text).toContain('Add the export dialog\nFix the import of old files');
    expect(text).toContain('Staged files:\n src/a.ts | 2 ++');
    expect(text).toContain('+line 0-1 of src/a.ts');
    expect(text).not.toContain('incomplete');
  });

  it('caps the style sample at 20 subjects', () => {
    const subjects = Array.from({ length: 30 }, (_, i) => `Subject ${i}`);
    const text = commitDraftInput({ branch: null, subjects, stat: '', patch: filePatch('a', 1) });
    expect(text).toContain('Subject 19');
    expect(text).not.toContain('Subject 20');
  });

  it('includes the amended commit and its changes when amending', () => {
    const text = commitDraftInput({
      branch: 'main',
      subjects: [],
      stat: '',
      patch: '',
      amend: { message: 'Add the export dialog\n', patch: filePatch('src/export.ts', 2) },
    });
    expect(text).toContain(
      'The commit being amended - its current message:\nAdd the export dialog',
    );
    expect(text).toContain('+line 0-1 of src/export.ts');
    // Nothing staged on top: no empty "staged" section.
    expect(text).not.toContain('Changes staged on top of it');
  });

  it('says when the changes it shows are incomplete', () => {
    const text = commitDraftInput(
      { branch: null, subjects: [], stat: '', patch: filePatch('src/a.ts', 500) },
      200,
    );
    expect(text).toContain('Not shown (generated, binary or past the size limit): src/a.ts');
    expect(text).toContain('(The changes above are incomplete.)');
  });
});
