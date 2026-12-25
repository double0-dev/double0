import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Sources } from './indexer';

/**
 * Which logs the indexer reads: Claude's default
 * config dir, every `~/.claude*` sibling and every dir an agent reported
 * (the plan usage accounts), the same for Codex, and OpenCode's database.
 * Backup copies (`bak`, `backup` in the name) are skipped - they would count
 * history twice - and so is every remote host's account. Node only.
 */
export type SourceEnv = {
  home: string;
  env: NodeJS.ProcessEnv;
  /** `<userData>/agent-usage/accounts.json`. */
  accountsFile: string | null;
};

const isBackup = (name: string): boolean => /bak|backup/i.test(name);

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

function accountDirs(file: string | null, provider: 'claude' | 'codex'): string[] {
  if (!file) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      accounts?: { provider?: string; dir?: string; hostId?: string | null }[];
    };
    return (parsed.accounts ?? [])
      .filter((a) => a.provider === provider && !a.hostId && typeof a.dir === 'string')
      .map((a) => a.dir as string);
  } catch {
    return [];
  }
}

function siblings(home: string, pattern: RegExp): string[] {
  try {
    return readdirSync(home, { withFileTypes: true })
      .filter((e) => e.isDirectory() && pattern.test(e.name) && !isBackup(e.name))
      .map((e) => join(home, e.name));
  } catch {
    return [];
  }
}

export function discoverSources({ home, env, accountsFile }: SourceEnv): Sources {
  const expand = (p: string): string => (p.startsWith('~/') ? join(home, p.slice(2)) : p);
  const pick = (dirs: (string | undefined)[], marker: string): string[] => [
    ...new Set(
      dirs
        .filter((d): d is string => !!d && !isBackup(d))
        .map(expand)
        .filter((d) => isDir(join(d, marker))),
    ),
  ];
  const claudeDirs = pick(
    [
      join(home, '.claude'),
      env.CLAUDE_CONFIG_DIR?.trim(),
      ...siblings(home, /^\.claude[-_.]/),
      ...accountDirs(accountsFile, 'claude'),
    ],
    'projects',
  );
  const codexDirs = pick(
    [
      join(home, '.codex'),
      env.CODEX_HOME?.trim(),
      ...siblings(home, /^\.codex[-_.]/),
      ...accountDirs(accountsFile, 'codex'),
    ],
    'sessions',
  );
  const dataHome = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
  const db = env.OPENCODE_DB?.trim() || join(dataHome, 'opencode', 'opencode.db');
  return { claudeDirs, codexDirs, opencodeDb: existsSync(db) ? db : null };
}

const NO_SOURCES: Sources = { claudeDirs: [], codexDirs: [], opencodeDb: null };

/**
 * A seeded demo instance (`DOUBLE0_DEMO=1`, unpackaged - app-env.ts ›
 * `isDemoInstance`) runs on somebody's own account, whose home holds their
 * real agent logs: it reads ONLY the demo's own folder
 * (`DOUBLE0_DEMO_AGENT_HOME`), else nothing - never
 * the machine's home, never the accounts the app recorded, never an env
 * override. Null = not a demo: the normal rules.
 */
export function demoSources(input: {
  demo: boolean;
  agentHome: string | undefined;
}): Sources | null {
  if (!input.demo) return null;
  const home = input.agentHome?.trim();
  if (!home || !home.startsWith('/')) return NO_SOURCES;
  return discoverSources({ home, env: {}, accountsFile: null });
}

export const defaultSourceEnv = (accountsFile: string | null): SourceEnv => ({
  home: homedir(),
  env: process.env,
  accountsFile,
});
