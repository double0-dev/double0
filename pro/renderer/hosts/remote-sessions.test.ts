import { describe, expect, it } from 'vitest';
import {
  importedSessionRow,
  planRemoteSessions,
  type RemoteSessionManifest,
} from './remote-sessions';

// A second laptop on a shared host opens the sessions the first one started
// there - same id, so its tabs attach to the running terminals.
const manifest = (
  id: string,
  over: Partial<RemoteSessionManifest> = {},
): RemoteSessionManifest => ({
  v: 1,
  id,
  label: 'Fix the login bug',
  agent: 'Claude Code',
  startCommand: 'claude',
  runOnNewTerminal: true,
  worktreePath: '/home/jamesc/acme/.worktree/fix-login',
  rootPath: null,
  projectPath: '/home/jamesc/acme',
  publishedAt: 1,
  ...over,
});
const projects = [
  { id: 'p-local', path: '/home/jamesc/acme', hostId: null },
  { id: 'p-other-host', path: '/home/jamesc/acme', hostId: 'other' },
  { id: 'p-host', path: '/home/jamesc', hostId: 'build-box' },
  { id: 'p-acme', path: '/home/jamesc/acme', hostId: 'build-box' },
];

describe('planRemoteSessions', () => {
  it('opens a session under the deepest project on that host holding its folder', () => {
    const [plan] = planRemoteSessions([manifest('s1')], {
      hostId: 'build-box',
      projects,
      localSessionIds: new Set(),
    });
    expect(plan).toMatchObject({ kind: 'open', projectId: 'p-acme' });
  });

  it('says a session is here already, and names the folder that needs a project', () => {
    const plans = planRemoteSessions(
      [
        manifest('s1'),
        manifest('s2', {
          worktreePath: '/srv/production-pipeline/.worktree/x',
          projectPath: '/srv/production-pipeline',
        }),
      ],
      { hostId: 'build-box', projects, localSessionIds: new Set(['s1']) },
    );
    expect(plans.map((p) => p.kind)).toEqual(['here', 'no-project']);
    expect(plans[1]).toMatchObject({ folder: '/srv/production-pipeline' });
    // A local project at the same path never counts: a remote and a local
    // folder can be equal strings.
    expect(
      planRemoteSessions([manifest('s3')], {
        hostId: 'build-box',
        projects: projects.slice(0, 2),
        localSessionIds: new Set(),
      })[0].kind,
    ).toBe('no-project');
  });

  it('refuses a session whose folders leave the project - a root outside it would run on this machine', () => {
    const opts = { hostId: 'build-box', projects, localSessionIds: new Set<string>() };
    // The worktree is inside p-acme, but the root is outside every remote root.
    expect(planRemoteSessions([manifest('s1', { rootPath: '/tmp/x' })], opts)[0].kind).toBe(
      'refused',
    );
    // A root outside its own worktree.
    expect(
      planRemoteSessions([manifest('s2', { rootPath: '/home/jamesc/acme/src' })], opts)[0].kind,
    ).toBe('refused');
    expect(
      planRemoteSessions(
        [manifest('s3', { worktreePath: '/home/jamesc/acme/.worktree/../../../etc' })],
        opts,
      )[0].kind,
    ).toBe('refused');
    expect(
      planRemoteSessions(
        [manifest('s4', { rootPath: '/home/jamesc/acme/.worktree/fix-login/web' })],
        opts,
      )[0].kind,
    ).toBe('open');
  });

  it('builds the row with the host id and folders, never a new id', () => {
    const now = new Date(5_000);
    const row = importedSessionRow(
      { kind: 'open', manifest: manifest('s1'), projectId: 'p-acme' },
      'owner',
      now,
    );
    expect(row).toMatchObject({
      id: 's1',
      projectId: 'p-acme',
      worktreePath: '/home/jamesc/acme/.worktree/fix-login',
      startCommand: 'claude',
      runtime: null,
      ownerId: 'owner',
      sortOrder: -5_000,
    });
  });

  // A chat session's agent runs in the host's daemon - this
  // computer opens it as a chat row and reads the same log there.
  it('opens a chat session as a chat row', () => {
    const row = importedSessionRow(
      {
        kind: 'open',
        manifest: manifest('s1', { runtime: 'acp', startCommand: 'npx -y @acme/agent --acp' }),
        projectId: 'p-acme',
      },
      'owner',
    );
    expect(row).toMatchObject({ runtime: 'acp', startCommand: 'npx -y @acme/agent --acp' });
  });
});
