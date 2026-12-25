import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accountEnv, askClaudeAuth, askCodexAccount } from './usage-ask';

/**
 * The two CLI exchanges the usage popover asks (shared by main and a remote
 * daemon), against fake `claude` / `codex` scripts that answer like the real
 * ones. POSIX `sh` scripts: skipped on Windows.
 */
const posix = it.skipIf(process.platform === 'win32');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'double0-usage-ask-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function script(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}`, { mode: 0o755 });
  return path;
}

const CODEX = (account: string, limits: string) =>
  `[ "$1" = app-server ] || exit 2\n` +
  `while IFS= read -r line; do\n  case "$line" in\n` +
  `    *'"method":"initialize"'*) printf '{"id":0,"result":{"userAgent":"fake"}}\\n' ;;\n` +
  `    *'"method":"account/read"'*) printf '%s\\n' '${account}' ;;\n` +
  `    *'"method":"account/rateLimits/read"'*) printf '%s\\n' '${limits}' ;;\n` +
  `  esac\ndone\n`;

const SIGNED_IN =
  '{"id":1,"result":{"account":{"type":"chatgpt","email":"jamesc@example.com","planType":"plus"}}}';
const LIMITS =
  '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":18,"windowDurationMins":300,"resetsAt":1900000000}}}}';

describe('askCodexAccount', () => {
  posix('speaks the app-server exchange and reads the account and its windows', async () => {
    const bin = script('codex', CODEX(SIGNED_IN, LIMITS));
    expect(await askCodexAccount({ bin, env: process.env, cwd: dir, appVersion: '0.7.0' })).toEqual(
      {
        ok: true,
        email: 'jamesc@example.com',
        plan: 'Plus',
        windows: [
          { id: 'primary', label: '5h window', usedPercent: 18, resetsAt: 1_900_000_000_000 },
        ],
      },
    );
  });

  posix('says when Codex is not signed in', async () => {
    const bin = script(
      'codex',
      CODEX('{"id":1,"result":{"account":null,"requiresOpenaiAuth":true}}', LIMITS),
    );
    expect(await askCodexAccount({ bin, env: process.env, cwd: dir, appVersion: '0' })).toEqual({
      ok: false,
      error: 'Not signed in to Codex',
    });
  });

  posix('keeps the account when only the limits read fails', async () => {
    const bin = script(
      'codex',
      CODEX(SIGNED_IN, '{"id":2,"error":{"code":-1,"message":"rate limits unavailable"}}'),
    );
    expect(await askCodexAccount({ bin, env: process.env, cwd: dir, appVersion: '0' })).toEqual({
      ok: true,
      email: 'jamesc@example.com',
      plan: 'Plus',
      error: 'rate limits unavailable',
    });
  });

  posix('gives up on a Codex that never answers, and kills it', async () => {
    const bin = script('codex', 'exec sleep 30\n');
    const started: import('node:child_process').ChildProcess[] = [];
    const answer = await askCodexAccount({
      bin,
      env: process.env,
      cwd: dir,
      appVersion: '0',
      timeoutMs: 150,
      track: (child) => {
        started.push(child);
        return () => undefined;
      },
    });
    expect(answer).toEqual({ ok: false, error: 'Codex did not answer' });
    expect(started).toHaveLength(1);
    expect(started[0].killed).toBe(true);
  });

  it('fails cleanly when the binary does not exist', async () => {
    expect(
      await askCodexAccount({
        bin: join(dir, 'missing'),
        env: process.env,
        cwd: dir,
        appVersion: '0',
      }),
    ).toEqual({ ok: false, error: 'Codex did not answer' });
  });
});

describe('askClaudeAuth', () => {
  posix('reads the email and plan of a signed-in login, under the env it is given', async () => {
    const bin = script(
      'claude',
      `[ "$CLAUDE_CONFIG_DIR" = /home/emmaw/.claude-work ] || exit 3\n` +
        `printf '{"loggedIn":true,"email":"emmaw@example.com","subscriptionType":"max"}'\n`,
    );
    const env = accountEnv(process.env, 'claude', '/home/emmaw/.claude-work', true);
    expect(await askClaudeAuth({ bin, env, cwd: dir })).toEqual({
      ok: true,
      email: 'emmaw@example.com',
      plan: 'Max',
    });
  });

  posix('says when Claude Code is signed out', async () => {
    const bin = script('claude', `printf '{"loggedIn":false}'; exit 1\n`);
    expect(await askClaudeAuth({ bin, env: process.env, cwd: dir })).toEqual({
      ok: false,
      error: 'Not signed in to Claude Code',
    });
  });
});

describe('accountEnv', () => {
  it('sets the dir var only when the agent had it set - the unset default is another login', () => {
    const base = { PATH: '/usr/bin', CODEX_HOME: '/elsewhere', CLAUDE_CONFIG_DIR: '/x' };
    expect(accountEnv(base, 'codex', '/home/emmaw/.codex', false)).toEqual({
      PATH: '/usr/bin',
      CLAUDE_CONFIG_DIR: '/x',
    });
    expect(accountEnv(base, 'claude', '/home/emmaw/.claude', true)).toMatchObject({
      CLAUDE_CONFIG_DIR: '/home/emmaw/.claude',
    });
    // The base is never changed.
    expect(base.CODEX_HOME).toBe('/elsewhere');
  });
});
