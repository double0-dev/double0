import { mkdtempSync, rmSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostFs } from '../../../src/main/host-runtime';
import {
  SessionManifestSync,
  removeSessionManifest,
  liveSessionManifests,
  parseSessionManifest,
  publishSessionManifest,
  terminalOfSession,
  type SessionManifest,
} from './session-manifests';

// Two laptops on one host: each keeps its own database, so the host itself
// remembers which sessions run there.
const fs = fsp as unknown as HostFs;
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'd0m-'));
  scratch.push(d);
  return join(d, '.double0');
};

const manifest = (id: string, over: Partial<SessionManifest> = {}): SessionManifest => ({
  v: 1,
  id,
  label: 'Fix the login bug',
  agent: 'Claude Code',
  startCommand: 'claude',
  runOnNewTerminal: true,
  worktreePath: '/home/emmaw/acme/.worktree/fix-login',
  rootPath: null,
  projectPath: '/home/emmaw/acme',
  publishedAt: 1,
  ...over,
});
const A = '5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
const B = '6c1d4b2f-8e3a-4d9f-8b72-3e5a9f1c8d24';

describe('session manifests', () => {
  it('ties terminals to their session by id', () => {
    expect(terminalOfSession(`conversation:${A}`, A)).toBe(true);
    expect(terminalOfSession(`setup:${A}`, A)).toBe(true);
    expect(terminalOfSession(`commands:${A}:dev`, A)).toBe(true);
    expect(terminalOfSession(`conversation:${B}`, A)).toBe(false);
    expect(terminalOfSession(A, A)).toBe(false);
  });

  it('refuses a manifest that is not what a build wrote', () => {
    expect(parseSessionManifest(manifest(A))).toEqual(manifest(A));
    expect(parseSessionManifest({ ...manifest(A), extra: 'dropped' })).toEqual(manifest(A));
    for (const bad of [
      { ...manifest(A), v: 2 },
      { ...manifest(A), id: 'x' },
      { ...manifest(A), worktreePath: 'relative/x' },
      { ...manifest(A), rootPath: '/a\0b' },
      { ...manifest(A), label: 'x'.repeat(65) },
      { ...manifest(A), startCommand: 3 },
      null,
      'manifest',
    ]) {
      expect(parseSessionManifest(bad)).toBeNull();
    }
  });

  it('writes owner-only and lists only the sessions with a live terminal, newest first', async () => {
    const r = root();
    await publishSessionManifest(fs, r, manifest(A, { publishedAt: 1 }));
    await publishSessionManifest(fs, r, manifest(B, { publishedAt: 2 }));
    expect(statSync(join(r, 'sessions', `${A}.json`)).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(r, 'sessions')).sort()).toEqual([`${A}.json`, `${B}.json`]);
    // A torn file and a foreign one are skipped.
    writeFileSync(join(r, 'sessions', `${'7'.repeat(8)}-0000-4000-8000-000000000000.json`), '{');
    writeFileSync(join(r, 'sessions', 'notes.json'), '{}');
    expect(
      (await liveSessionManifests(fs, r, [`conversation:${A}`, `commands:${B}:dev`])).map(
        (m) => m.id,
      ),
    ).toEqual([B, A]);
    // A session whose shells all ended there is nothing to join.
    expect(await liveSessionManifests(fs, r, [`conversation:${B}`])).toEqual([
      manifest(B, { publishedAt: 2 }),
    ]);
    expect(await liveSessionManifests(fs, join(r, 'nope'), [`conversation:${A}`])).toEqual([]);
  });

  it('never lists a manifest filed under another session id', async () => {
    const r = root();
    await publishSessionManifest(fs, r, manifest(A));
    await fsp.rename(join(r, 'sessions', `${A}.json`), join(r, 'sessions', `${B}.json`));
    expect(await liveSessionManifests(fs, r, [`conversation:${B}`])).toEqual([]);
  });
});

describe('manifest confinement and caps', () => {
  it('refuses a folder outside the project, a root outside the worktree and dot segments', () => {
    // A root outside every remote project root would run on the OTHER laptop's machine.
    expect(parseSessionManifest(manifest(A, { rootPath: '/home/emmaw' }))).toBeNull();
    expect(parseSessionManifest(manifest(A, { rootPath: '/tmp/x' }))).toBeNull();
    expect(parseSessionManifest(manifest(A, { rootPath: '/home/emmaw/acme/src' }))).toBeNull(); // inside the project, outside the worktree
    expect(
      parseSessionManifest(manifest(A, { worktreePath: '/home/emmaw/acme/../evil' })),
    ).toBeNull();
    expect(parseSessionManifest(manifest(A, { worktreePath: '/home/emmaw/acmeish' }))).toBeNull();
    expect(parseSessionManifest(manifest(A, { projectPath: null }))).toBeNull();
    expect(
      parseSessionManifest(manifest(A, { rootPath: '/home/emmaw/acme/.worktree/fix-login/web' })),
    ).not.toBeNull();
    expect(
      parseSessionManifest(
        manifest(A, {
          worktreePath: null,
          rootPath: '/home/emmaw/acme',
          projectPath: '/home/emmaw/acme',
        }),
      ),
    ).not.toBeNull();
  });

  it("caps the agent at the column's 32 and strips control characters from the label", () => {
    expect(parseSessionManifest(manifest(A, { agent: 'x'.repeat(33) }))).toBeNull();
    expect(parseSessionManifest(manifest(A, { agent: 'x'.repeat(32) }))?.agent).toHaveLength(32);
    expect(parseSessionManifest(manifest(A, { label: 'Fix\u001b[31m the bug\u0007' }))?.label).toBe(
      'Fix[31m the bug',
    );
    expect(parseSessionManifest(manifest(A, { label: '\u0007' }))).toBeNull();
  });

  it('applies the cap to live manifests only - ended ones never push a running one out', async () => {
    const r = root();
    for (let i = 0; i < 3; i++) {
      const id = `${String(i).repeat(8)}-0000-4000-8000-000000000000`;
      await publishSessionManifest(fs, r, manifest(id));
    }
    await publishSessionManifest(fs, r, manifest(B));
    // Only B is live; with three ended ones in front of it, it is still listed.
    expect((await liveSessionManifests(fs, r, [`conversation:${B}`])).map((m) => m.id)).toEqual([
      B,
    ]);
    await removeSessionManifest(fs, r, B);
    expect(await liveSessionManifests(fs, r, [`conversation:${B}`])).toEqual([]);
    await removeSessionManifest(fs, r, '../escape');
  });
});

describe('SessionManifestSync', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: A,
    label: 'Fix the login bug',
    agent: 'Claude Code',
    startCommand: 'claude',
    runOnNewTerminal: true,
    worktreePath: '/home/emmaw/acme/.worktree/fix-login',
    rootPath: null,
    projectId: 'p-acme',
    status: 'active',
    runtime: null,
    ...over,
  });
  const setup = () => {
    const calls: string[] = [];
    const sync = new SessionManifestSync({
      roots: () => [{ hostId: 'h1', path: '/home/emmaw/acme', projectId: 'p-acme' }],
      publish: async (h, m) => {
        calls.push(`publish ${h} ${m.id} ${m.label}`);
        return true;
      },
      forget: async (h, id) => {
        calls.push(`forget ${h} ${id}`);
        return true;
      },
      connectedHosts: () => ['h1', 'h2'],
      now: () => 1,
    });
    return { sync, calls };
  };

  it('writes once, again on a rename, never for a status flip; forgets on archive and delete', async () => {
    const { sync, calls } = setup();
    await sync.rowChanged(row());
    await sync.rowChanged(row({ status: 'idle' }));
    await sync.rowChanged(row({ label: 'Renamed' }));
    await sync.rowChanged(row({ label: 'Renamed', status: 'archived' }));
    await sync.rowDeleted(A);
    expect(calls).toEqual([
      `publish h1 ${A} Fix the login bug`,
      `publish h1 ${A} Renamed`,
      `forget h1 ${A}`,
      // Deleted after it was forgotten: every connected host is asked (rm -f).
      `forget h1 ${A}`,
      `forget h2 ${A}`,
    ]);
  });

  it('leaves local sessions and out-of-project folders alone', async () => {
    const { sync, calls } = setup();
    await sync.rowChanged(row({ projectId: 'p-local' }));
    await sync.rowChanged(row({ rootPath: '/tmp/elsewhere' }));
    expect(calls).toEqual([]);
  });

  // A chat session's agent runs in the host's daemon, so a
  // second laptop can open it - its manifest says it is a chat.
  it("publishes a host's chat session with its runtime", async () => {
    const published: SessionManifest[] = [];
    const sync = new SessionManifestSync({
      roots: () => [{ hostId: 'h1', path: '/home/emmaw/acme', projectId: 'p-acme' }],
      publish: async (_h, m) => {
        published.push(m);
        return true;
      },
      forget: async () => true,
      connectedHosts: () => [],
      now: () => 1,
    });
    await sync.rowChanged(row({ runtime: 'acp', startCommand: 'npx -y @acme/agent --acp' }));
    await sync.rowChanged(row({ id: B, runtime: null }));
    expect(published.map((m) => [m.id, m.runtime])).toEqual([
      [A, 'acp'],
      [B, undefined],
    ]);
  });
});

describe('chat session manifests', () => {
  it('keeps the runtime, refuses another one and a chat with no agent command', () => {
    const chat = manifest(A, { runtime: 'acp', startCommand: 'npx -y @acme/agent --acp' });
    expect(parseSessionManifest(chat)).toEqual(chat);
    expect(parseSessionManifest({ ...chat, runtime: 'tmux' })).toBeNull();
    expect(parseSessionManifest({ ...chat, startCommand: null })).toBeNull();
    expect(parseSessionManifest({ ...chat, startCommand: '  ' })).toBeNull();
    // An older build's manifest has no runtime: a terminal session.
    expect(parseSessionManifest(manifest(A))).not.toHaveProperty('runtime');
  });

  it('lists a chat while its agent runs or its log is on the host - never by terminals', async () => {
    const r = root();
    const chat = manifest(A, { runtime: 'acp', startCommand: 'npx -y @acme/agent --acp' });
    await publishSessionManifest(fs, r, chat);
    await publishSessionManifest(fs, r, manifest(B));
    // Its agent runs there.
    expect((await liveSessionManifests(fs, r, [], { chatLive: [A] })).map((m) => m.id)).toEqual([
      A,
    ]);
    // Its agent stopped, but the host keeps its log.
    const logs = new Set([A]);
    const exists = async (id: string) => logs.has(id);
    expect(
      (await liveSessionManifests(fs, r, [`conversation:${B}`], { chatLogExists: exists }))
        .map((m) => m.id)
        .sort(),
    ).toEqual([A, B].sort());
    // Neither: gone. A chat is never live because of a terminal under its id.
    logs.clear();
    expect(
      (await liveSessionManifests(fs, r, [`conversation:${A}`], { chatLogExists: exists })).map(
        (m) => m.id,
      ),
    ).toEqual([]);
    // A terminal session never counts its chat log.
    logs.add(B);
    expect(await liveSessionManifests(fs, r, [], { chatLogExists: exists })).toEqual([]);
  });
});
