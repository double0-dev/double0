import { describe, expect, it } from 'vitest';
import {
  githubCreateRequest,
  gitlabCreateRequest,
  isBranchName,
  parseCreateInput,
  readCreateError,
  readCreated,
} from './create';

const INPUT = {
  head: 'export-dialog',
  base: 'main',
  title: 'Add the export dialog',
  description: 'Exports go to one file.',
  draft: false,
};

describe('isBranchName', () => {
  it('takes ordinary branch names', () => {
    for (const name of ['main', 'feat/export-dialog', 'release-1.4', 'emmaw/fix_auth']) {
      expect(isBranchName(name), name).toBe(true);
    }
  });

  it('refuses what git or a command line would read as something else', () => {
    for (const name of [
      '',
      '-f',
      '--upload-pack=x',
      'a..b',
      'a b',
      'a~1',
      'a^',
      'a:b',
      'a?',
      'a*',
      'a[1',
      'a\\b',
      'a@{1}',
      'a//b',
      'a/.b',
      'a/',
      '/a',
      'a.',
      'a.lock',
      '@',
      'a\nb',
      42,
    ]) {
      expect(isBranchName(name), String(name)).toBe(false);
    }
  });
});

describe('parseCreateInput', () => {
  it('trims the title and defaults the description and draft', () => {
    expect(parseCreateInput({ head: 'a', base: 'main', title: '  Add it  ' })).toEqual({
      head: 'a',
      base: 'main',
      title: 'Add it',
      description: '',
      draft: false,
    });
  });

  it('names the field it refuses', () => {
    expect(parseCreateInput({ ...INPUT, head: '-x' })).toEqual({ error: 'Invalid source branch.' });
    expect(parseCreateInput({ ...INPUT, base: 'a..b' })).toEqual({
      error: 'Invalid target branch.',
    });
    expect(parseCreateInput({ ...INPUT, base: 'export-dialog' })).toMatchObject({
      error: expect.stringContaining('same'),
    });
    expect(parseCreateInput({ ...INPUT, title: '   ' })).toEqual({ error: 'The title is empty.' });
    expect(parseCreateInput({ ...INPUT, title: 'two\nlines' })).toMatchObject({
      error: expect.stringContaining('one line'),
    });
    expect(parseCreateInput({ ...INPUT, title: 'x'.repeat(256) })).toMatchObject({
      error: expect.any(String),
    });
    expect(parseCreateInput({ ...INPUT, description: 'x'.repeat(64 * 1024 + 1) })).toEqual({
      error: 'The description is too long.',
    });
    expect(parseCreateInput({ ...INPUT, draft: 'yes' })).toEqual({ error: 'Invalid request.' });
    expect(parseCreateInput(null)).toEqual({ error: 'Invalid source branch.' });
  });
});

describe('the provider requests', () => {
  it('builds GitHub `POST /repos/{owner}/{repo}/pulls`', () => {
    expect(
      githubCreateRequest('https://api.github.com', 'acme/web-dashboard', {
        ...INPUT,
        draft: true,
      }),
    ).toEqual({
      url: 'https://api.github.com/repos/acme/web-dashboard/pulls',
      body: {
        title: 'Add the export dialog',
        head: 'export-dialog',
        base: 'main',
        body: 'Exports go to one file.',
        draft: true,
      },
    });
    // A path that is not owner/repo is never sent anywhere.
    expect(githubCreateRequest('https://api.github.com', 'acme/sub/web', INPUT)).toBeNull();
  });

  it('builds GitLab `POST /projects/:path/merge_requests` with a Draft: prefix', () => {
    const req = gitlabCreateRequest('https://gitlab.com', 'acme/tools/production-pipeline', {
      ...INPUT,
      draft: true,
    });
    expect(req.url).toBe(
      'https://gitlab.com/api/v4/projects/acme%2Ftools%2Fproduction-pipeline/merge_requests',
    );
    expect(req.body).toEqual({
      source_branch: 'export-dialog',
      target_branch: 'main',
      title: 'Draft: Add the export dialog',
      description: 'Exports go to one file.',
    });
    // Already marked: not twice.
    expect(
      gitlabCreateRequest('https://gitlab.com', 'acme/x', {
        ...INPUT,
        title: 'WIP: x',
        draft: true,
      }).body.title,
    ).toBe('WIP: x');
  });
});

describe('readCreated', () => {
  it('reads the number and page of either provider', () => {
    expect(
      readCreated('github', { number: 12, html_url: 'https://github.com/acme/w/pull/12' }),
    ).toEqual({ number: 12, url: 'https://github.com/acme/w/pull/12' });
    expect(
      readCreated('gitlab', {
        iid: 7,
        id: 99,
        web_url: 'https://gitlab.com/acme/p/-/merge_requests/7',
      }),
    ).toEqual({ number: 7, url: 'https://gitlab.com/acme/p/-/merge_requests/7' });
  });

  it('refuses an answer without a usable number or page', () => {
    expect(readCreated('github', { number: 0, html_url: 'https://x' })).toBeNull();
    expect(readCreated('gitlab', { id: 99, web_url: 'https://x' })).toBeNull();
    expect(readCreated('github', { number: 3, html_url: 'javascript:alert(1)' })).toBeNull();
    expect(readCreated('github', null)).toBeNull();
  });
});

describe('readCreateError', () => {
  it("says GitHub's 422 reason", () => {
    expect(
      readCreateError('github', 422, {
        message: 'Validation Failed',
        errors: [
          {
            resource: 'PullRequest',
            message: 'A pull request already exists for acme:export-dialog.',
          },
        ],
      }),
    ).toBe('A pull request already exists for acme:export-dialog.');
  });

  it("says GitLab's 409 and field reasons", () => {
    expect(
      readCreateError('gitlab', 409, {
        message: ['Another open merge request already exists for this source branch: !12'],
      }),
    ).toBe('Another open merge request already exists for this source branch: !12');
    expect(readCreateError('gitlab', 422, { message: { target_branch: ['is invalid'] } })).toBe(
      'target_branch is invalid',
    );
  });

  it('explains a bare 404 and falls back to the status', () => {
    expect(readCreateError('github', 404, { message: 'Not Found' })).toContain('connected account');
    expect(readCreateError('gitlab', 500, null)).toBe(
      'The provider refused the request (HTTP 500).',
    );
  });
});
