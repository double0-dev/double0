import { describe, expect, it } from 'vitest';
import {
  historyMatches,
  insertMention,
  mentionAt,
  mentionableFiles,
  mentionIndexRoot,
} from './composer-menus';

describe('composer menus', () => {
  it('reads the @token the caret ends, never an email address', () => {
    expect(mentionAt('Look at @src/pi', 15)).toEqual({ start: 8, query: 'src/pi' });
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionAt('mail emmaw@example.com', 22)).toBeNull();
    expect(mentionAt('Look at @src now', 16)).toBeNull();
  });

  it('inserts a path, quoting one with a space', () => {
    expect(insertMention('see @re', 4, 7, 'README.md')).toEqual({
      text: 'see @README.md ',
      caret: 15,
    });
    expect(insertMention('@x', 0, 2, 'docs/release notes.md').text).toBe(
      '@"docs/release notes.md" ',
    );
  });

  it("lists a worktree session's files from the repository it was made from", () => {
    // The index skips `.worktree/`: the repo's files are the worktree's too.
    expect(mentionIndexRoot('/work/acme/.worktree/rename-job')).toBe('/work/acme');
    expect(
      mentionableFiles('/work/acme/.worktree/rename-job', [
        '/work/acme/src/deploy.ts',
        '/work/other/src/x.ts',
      ]),
    ).toEqual(['src/deploy.ts']);
    expect(mentionableFiles('/work/acme', ['/work/acme/README.md', '/work/acme'])).toEqual([
      'README.md',
    ]);
  });

  it('finds earlier prompts newest first, each once', () => {
    expect(historyMatches('re', ['Rename a', 'deploy', 'Rename a', 'rebase'])).toEqual([
      'rebase',
      'Rename a',
    ]);
  });
});
