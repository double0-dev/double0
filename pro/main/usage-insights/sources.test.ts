import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoSources, discoverSources } from './sources';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'insights-home-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const mk = (...parts: string[]) => mkdirSync(join(home, ...parts), { recursive: true });

describe('discoverSources', () => {
  it('finds Claude and Codex config dirs with logs, never a backup copy', () => {
    mk('.claude', 'projects');
    mk('.claude-work', 'projects');
    mk('.claude.bak.2026', 'projects');
    mk('.claude-setup-backup-1', 'projects');
    mk('.claude-empty');
    mk('.codex', 'sessions');
    const s = discoverSources({ home, env: {}, accountsFile: null });
    expect(s.claudeDirs.sort()).toEqual([join(home, '.claude'), join(home, '.claude-work')]);
    expect(s.codexDirs).toEqual([join(home, '.codex')]);
    expect(s.opencodeDb).toBeNull();
  });

  it('adds the dirs agents reported, but no remote host account', () => {
    mk('elsewhere', 'claude', 'projects');
    const accounts = join(home, 'accounts.json');
    writeFileSync(
      accounts,
      JSON.stringify({
        accounts: [
          { provider: 'claude', dir: join(home, 'elsewhere', 'claude'), hostId: null },
          { provider: 'claude', dir: join(home, 'elsewhere', 'claude'), hostId: 'host-1' },
          { provider: 'claude', dir: '/srv/remote/.claude', hostId: 'host-1' },
        ],
      }),
    );
    const s = discoverSources({ home, env: {}, accountsFile: accounts });
    expect(s.claudeDirs).toEqual([join(home, 'elsewhere', 'claude')]);
  });

  it("follows OpenCode's database path rule", () => {
    mk('data', 'opencode');
    writeFileSync(join(home, 'data', 'opencode', 'opencode.db'), '');
    expect(
      discoverSources({ home, env: { XDG_DATA_HOME: join(home, 'data') }, accountsFile: null })
        .opencodeDb,
    ).toBe(join(home, 'data', 'opencode', 'opencode.db'));
  });
});

describe('demoSources', () => {
  // A demo instance runs on somebody's own account: their logs must never
  // reach a take or a screenshot.
  it("reads only the demo's own folder, and nothing without one", () => {
    mk('.claude', 'projects');
    mk('demo', '.claude', 'projects');
    expect(demoSources({ demo: false, agentHome: undefined })).toBeNull();
    expect(demoSources({ demo: true, agentHome: undefined })).toEqual({
      claudeDirs: [],
      codexDirs: [],
      opencodeDb: null,
    });
    expect(demoSources({ demo: true, agentHome: 'relative/path' })?.claudeDirs).toEqual([]);
    expect(demoSources({ demo: true, agentHome: join(home, 'demo') })?.claudeDirs).toEqual([
      join(home, 'demo', '.claude'),
    ]);
  });
});
