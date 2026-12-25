import { describe, expect, it } from 'vitest';
import {
  effectiveCapabilities,
  matchProjectPath,
  matchRepo,
  remoteLabel,
  repoScopeKey,
  type ProjectPathEntry,
} from './project-scopes';

const PROD = 'p-production-pipeline';
const WEB = 'p-web-dashboard';

const entries: ProjectPathEntry[] = [
  { projectId: PROD, path: '/Users/emmaw/code/production-pipeline' },
  { projectId: WEB, path: '/Users/emmaw/code/web-dashboard' },
  // A session worktree - usually a sibling of the project, not a child of it,
  // which is exactly why worktrees get their own entries.
  { projectId: PROD, path: '/Users/emmaw/worktrees/fix-auth-tokens' },
];

describe('matchProjectPath - which project a working directory belongs to', () => {
  it('matches the project folder itself', () => {
    expect(matchProjectPath('/Users/emmaw/code/production-pipeline', entries)).toBe(PROD);
  });

  it('matches a folder inside the project', () => {
    expect(matchProjectPath('/Users/emmaw/code/production-pipeline/src/api', entries)).toBe(PROD);
  });

  it('matches a session worktree outside the project folder', () => {
    // Without this, git run in a worktree would fall back to the account
    // defaults and ignore the project's ticks entirely.
    expect(matchProjectPath('/Users/emmaw/worktrees/fix-auth-tokens/src', entries)).toBe(PROD);
  });

  it('ignores a trailing slash on either side', () => {
    expect(matchProjectPath('/Users/emmaw/code/web-dashboard/', entries)).toBe(WEB);
    expect(matchProjectPath('/a/b', [{ projectId: 'x', path: '/a/b/' }])).toBe('x');
  });

  it('only matches on a path boundary', () => {
    // /code/web-dashboard must not swallow /code/web-dashboard-legacy - that
    // would silently apply another project's ticks.
    expect(matchProjectPath('/Users/emmaw/code/web-dashboard-legacy', entries)).toBeNull();
  });

  it('prefers the deepest match when projects nest', () => {
    const nested: ProjectPathEntry[] = [
      { projectId: 'outer', path: '/Users/emmaw/code' },
      { projectId: 'inner', path: '/Users/emmaw/code/production-pipeline' },
    ];
    expect(matchProjectPath('/Users/emmaw/code/production-pipeline/src', nested)).toBe('inner');
    expect(matchProjectPath('/Users/emmaw/code/elsewhere', nested)).toBe('outer');
  });

  it('returns null for a folder outside every project', () => {
    expect(matchProjectPath('/tmp/scratch', entries)).toBeNull();
  });

  it('returns null for no path, and for an empty registry', () => {
    // Both happen for real: a spawn with no cwd, and every spawn before the
    // first DB read completes. Callers read null as "unscoped".
    expect(matchProjectPath(null, entries)).toBeNull();
    expect(matchProjectPath(undefined, entries)).toBeNull();
    expect(matchProjectPath('/Users/emmaw/code/production-pipeline', [])).toBeNull();
  });

  it('skips entries with an empty path', () => {
    // projects.path is nullable; a project added without a folder must not
    // become a catch-all for every directory.
    expect(matchProjectPath('/anywhere', [{ projectId: 'x', path: '' }])).toBeNull();
  });
});

describe('effectiveCapabilities - a project tick over the account fallback', () => {
  const defaults = { git: true, pipelines: true };

  it('uses the account defaults when the project never chose', () => {
    expect(effectiveCapabilities(defaults, undefined)).toEqual(defaults);
  });

  it('lets a project turn one capability off without touching the other', () => {
    expect(effectiveCapabilities(defaults, { pipelines: false })).toEqual({
      git: true,
      pipelines: false,
    });
  });

  it('lets a project turn a capability back on over an account-wide off', () => {
    // Pre-scoping stores carry account-wide ticks; they are only a fallback now.
    expect(effectiveCapabilities({ git: true, pipelines: false }, { pipelines: true })).toEqual({
      git: true,
      pipelines: true,
    });
  });

  it('inherits an account-wide off for projects that never chose', () => {
    expect(effectiveCapabilities({ git: false, pipelines: true }, {})).toEqual({
      git: false,
      pipelines: true,
    });
  });
});

describe('remoteLabel', () => {
  it('drops the repo name, keeping host + namespace', () => {
    // The row already shows the project name; repeating the repo would be noise.
    expect(remoteLabel('gitlab.com', 'acme/production-pipeline')).toBe('gitlab.com/acme');
  });

  it('keeps nested GitLab subgroups', () => {
    expect(remoteLabel('gitlab.com', 'acme/backend/services/api')).toBe(
      'gitlab.com/acme/backend/services',
    );
  });

  it('falls back to the bare host when there is no namespace', () => {
    expect(remoteLabel('github.com', 'landing')).toBe('github.com');
  });
});

describe('matchRepo - which child repo of a folder-of-repos project a folder is in', () => {
  const repos = [
    { name: 'api', path: '/Users/emmaw/code/acme/api' },
    { name: 'api-docs', path: '/Users/emmaw/code/acme/api-docs' },
    { name: 'web', path: '/Users/emmaw/code/acme/web' },
  ];

  it('matches the repo folder, a subfolder and a worktree cut under it', () => {
    expect(matchRepo('/Users/emmaw/code/acme/web', repos)).toBe('web');
    expect(matchRepo('/Users/emmaw/code/acme/web/src', repos)).toBe('web');
    // Worktrees land in `<repo>/.worktree/<branch>` - they must keep the repo's
    // ticks, or a session's pipelines would fall back to the project's.
    expect(matchRepo('/Users/emmaw/code/acme/api/.worktree/fix-auth', repos)).toBe('api');
  });

  it('only matches on a path boundary', () => {
    // `api` must not claim `api-docs`, whichever order the list is in.
    expect(matchRepo('/Users/emmaw/code/acme/api-docs/guide', repos)).toBe('api-docs');
  });

  it('answers null for the parent folder and for folders outside every repo', () => {
    expect(matchRepo('/Users/emmaw/code/acme', repos)).toBeNull();
    expect(matchRepo('/Users/emmaw/code/other', repos)).toBeNull();
    expect(matchRepo(null, repos)).toBeNull();
  });
});

describe('repoScopeKey', () => {
  it('keys a child repo under its project, apart from the project itself', () => {
    expect(repoScopeKey(PROD, 'web')).toBe(`${PROD}/web`);
    expect(repoScopeKey(PROD, 'web')).not.toBe(PROD);
  });
});

describe('matchRepo on Windows', () => {
  it('understands Windows separators', () => {
    // Child repo paths come from `path.join`, so on Windows a session folder
    // below a repo reads `C:\code\acme\web\src`.
    expect(
      matchRepo('C:\\code\\acme\\web\\src', [{ name: 'web', path: 'C:\\code\\acme\\web' }]),
    ).toBe('web');
  });
});
