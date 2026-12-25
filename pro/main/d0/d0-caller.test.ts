import { describe, expect, it, vi } from 'vitest';
import { resolveCaller, sessionNamedBy, type CallerDeps } from './d0-caller';

// Who is asking: the token names a terminal, the rows
// name its session and project. A window's answer is only a hint - one that
// does not match the rows is refused, and nothing reaches another project.

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const P1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const P2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TAB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type Win = { id: number };

function deps(over: Partial<CallerDeps<Win>> = {}): CallerDeps<Win> {
  const sessions: Record<
    string,
    { projectId: string | null; rootPath?: string; worktreePath?: string }
  > = {
    [S1]: { projectId: P1, worktreePath: '/repo/.worktree/fix' },
    [S2]: { projectId: P2 },
  };
  const projects: Record<string, { hostId: string | null; path: string }> = {
    [P1]: { hostId: null, path: '/repo' },
    [P2]: { hostId: 'build-box', path: '/home/emmaw/acme' },
  };
  return {
    windowsOf: () => [{ id: 1 }],
    askSession: vi.fn(async () => null),
    layoutSessionsOf: vi.fn(async () => []),
    sessionRow: async (id) =>
      sessions[id]
        ? {
            id,
            projectId: sessions[id].projectId,
            rootPath: sessions[id].rootPath ?? null,
            worktreePath: sessions[id].worktreePath ?? null,
          }
        : null,
    projectRow: async (id) => (projects[id] ? { id, ...projects[id] } : null),
    ...over,
  };
}

describe('sessionNamedBy', () => {
  it('reads the session from every id shape that names one', () => {
    expect(sessionNamedBy(`conversation:${S1}`)).toBe(S1);
    expect(sessionNamedBy(`setup:${S1}`)).toBe(S1);
    expect(sessionNamedBy(`commands:${S1}:${TAB}`)).toBe(S1);
    expect(sessionNamedBy(`commands:${S1}:auto:pnpm:dev`)).toBe(S1);
    expect(sessionNamedBy(`chat:${S1}`)).toBe(S1);
    expect(sessionNamedBy(`chat:${S1.toUpperCase()}`)).toBe(S1);
  });

  it('names none for a "+" tab or anything else', () => {
    expect(sessionNamedBy(TAB)).toBeNull();
    expect(sessionNamedBy(`host-signin:x:claude:1`)).toBeNull();
    expect(sessionNamedBy(`chat:${S1}:extra`)).toBeNull();
  });
});

describe('resolveCaller', () => {
  it('resolves a session shell from its id and the rows, asking no window', async () => {
    const d = deps();
    const r = await resolveCaller(`conversation:${S1}`, d);
    expect(r).toEqual({
      ok: true,
      caller: {
        ptyId: `conversation:${S1}`,
        sessionId: S1,
        projectId: P1,
        hostId: null,
        cwd: '/repo/.worktree/fix',
        windows: [{ id: 1 }],
      },
    });
    expect(d.askSession).not.toHaveBeenCalled();
  });

  it("asks the window for a '+' tab and checks its answer against the rows", async () => {
    const d = deps({ askSession: vi.fn(async () => ({ sessionId: S1, projectId: P1 })) });
    const r = await resolveCaller(TAB, d);
    expect(r).toMatchObject({ ok: true, caller: { sessionId: S1, projectId: P1 } });
  });

  it('falls back to the saved layout when no window shows the tab', async () => {
    const d = deps({ windowsOf: () => [], layoutSessionsOf: vi.fn(async () => [S1]) });
    expect(await resolveCaller(TAB, d)).toMatchObject({ ok: true, caller: { sessionId: S1 } });
  });

  it('refuses a window answer naming a session other than the saved layout', async () => {
    const d = deps({
      askSession: vi.fn(async () => ({ sessionId: S1, projectId: P1 })),
      layoutSessionsOf: vi.fn(async () => [S2]),
    });
    expect(await resolveCaller(TAB, d)).toMatchObject({ ok: false, code: 2 });
  });

  it('refuses a window answer whose project is not the session row’s', async () => {
    const d = deps({ askSession: vi.fn(async () => ({ sessionId: S1, projectId: P2 })) });
    expect(await resolveCaller(TAB, d)).toMatchObject({ ok: false, code: 2 });
  });

  it('answers not reachable for a tab no window shows and no layout holds', async () => {
    const d = deps({ windowsOf: () => [] });
    expect(await resolveCaller(TAB, d)).toMatchObject({ ok: false, code: 3 });
    // Two saved layouts claiming one tab: neither is believed.
    const twice = deps({ windowsOf: () => [], layoutSessionsOf: vi.fn(async () => [S1, S2]) });
    expect(await resolveCaller(TAB, twice)).toMatchObject({ ok: false, code: 3 });
  });

  it('refuses an id of no known shape and a session that is gone', async () => {
    expect(await resolveCaller('not-a-pty', deps())).toMatchObject({ ok: false, code: 2 });
    const gone = '99999999-9999-4999-8999-999999999999';
    expect(await resolveCaller(`conversation:${gone}`, deps())).toMatchObject({
      ok: false,
      code: 1,
    });
  });

  it("keeps a relayed request to its own host's projects", async () => {
    // A host's session, relayed by that host: fine.
    expect(
      await resolveCaller(`conversation:${S2}`, deps(), {
        hostId: 'build-box',
        hostLabel: 'Build box',
      }),
    ).toMatchObject({
      ok: true,
      caller: { hostId: 'build-box', relay: { hostId: 'build-box', hostLabel: 'Build box' } },
    });
    // Another host's, or this machine's: anything running there could mint the token.
    expect(
      await resolveCaller(`conversation:${S2}`, deps(), { hostId: 'other', hostLabel: 'Other' }),
    ).toMatchObject({ ok: false, code: 2 });
    expect(
      await resolveCaller(`conversation:${S1}`, deps(), { hostId: 'build-box', hostLabel: 'B' }),
    ).toMatchObject({ ok: false, code: 2 });
    // And a local token never speaks for a host's project.
    expect(await resolveCaller(`conversation:${S2}`, deps())).toMatchObject({ ok: false, code: 2 });
  });
});
