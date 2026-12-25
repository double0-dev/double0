import { describe, expect, it, vi } from 'vitest';
import {
  agentCommand,
  latestSignInUrl,
  parseAgentAuth,
  parseSignInPtyId,
  readAgentAuth,
  signInCommand,
  signInPtyId,
  urlsIn,
  vetSignInUrl,
  type AuthRuntime,
} from './agent-sign-in';

const ok = (stdout: string, code = 0, stderr = '') => ({ code, stdout, stderr });

describe('sign-in pty ids', () => {
  it('round-trips the host and the kind', () => {
    const id = signInPtyId('box-1', 'codex', '0a1b2c3d');
    expect(id).toBe('host-signin:box-1:codex:0a1b2c3d');
    expect(parseSignInPtyId(id)).toEqual({ hostId: 'box-1', kind: 'codex' });
    expect(parseSignInPtyId('host-signin:box-1:shell:0a1b2c3d')).toEqual({
      hostId: 'box-1',
      kind: 'shell',
    });
  });

  it('refuses an unknown kind, an option-shaped host and a session-shaped id', () => {
    expect(parseSignInPtyId('host-signin:box-1:gemini:0a1b2c3d')).toBeNull();
    expect(parseSignInPtyId('host-signin:-oProxy:codex:0a1b2c3d')).toBeNull();
    expect(parseSignInPtyId('host-signin:box-1:codex')).toBeNull();
    expect(parseSignInPtyId('conversation:6f1c2e7a-0000-4000-8000-000000000001')).toBeNull();
  });

  it('runs the table login, and nothing for a plain shell', () => {
    // The installers' folders, appended: a login typed right after an install
    // in the same shell, whose PATH predates ~/.local/bin, finds the binary -
    // and a CLI the user installed elsewhere on PATH still wins.
    expect(signInCommand('claude')).toBe(
      'PATH="$PATH:$HOME/.local/bin:$HOME/.opencode/bin" claude auth login',
    );
    expect(signInCommand('shell')).toBeNull();
    // Installs run only from the dialog's buttons, never as a terminal kind.
    expect(parseSignInPtyId('host-signin:box-1:install-codex:0a1b2c3d')).toBeNull();
    expect(agentCommand('codex', 'install')).toBe(
      'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    );
  });
});

describe('parseAgentAuth', () => {
  it('reads Claude Code auth status --json (shape of 2.1.316)', () => {
    expect(
      parseAgentAuth(
        'claude',
        ok(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'emmaw@example.com' })),
      ),
    ).toEqual({ state: 'signed-in', detail: 'emmaw@example.com' });
    expect(
      parseAgentAuth('claude', ok(JSON.stringify({ loggedIn: false, authMethod: 'none' }), 1)),
    ).toEqual({ state: 'signed-out' });
    // Not JSON (an old CLI without --json prints usage): never "signed out".
    expect(parseAgentAuth('claude', ok('error: unknown option', 1))).toEqual({ state: 'unknown' });
  });

  it('reads codex login status without leaking the key tail (wording of 0.166.0)', () => {
    expect(parseAgentAuth('codex', ok('', 0, 'Logged in using ChatGPT\n'))).toEqual({
      state: 'signed-in',
      detail: 'ChatGPT',
    });
    // Not "Logged in …": an older guess read this one as unknown.
    expect(
      parseAgentAuth(
        'codex',
        ok(
          'API key configured - sk-test-***-0000\nAuthentication is checked when you send a request.\n',
        ),
      ),
    ).toEqual({ state: 'signed-in', detail: 'API key' });
    expect(parseAgentAuth('codex', ok('Logged in using Amazon Bedrock API key\n'))).toEqual({
      state: 'signed-in',
      detail: 'Amazon Bedrock',
    });
    expect(parseAgentAuth('codex', ok('Not logged in\n', 1))).toEqual({
      state: 'signed-out',
    });
    expect(parseAgentAuth('codex', ok('', 2, 'error: unrecognized subcommand'))).toEqual({
      state: 'unknown',
    });
  });

  it('counts OpenCode credentials, not its environment section (shape of 1.17.20)', () => {
    const signedIn = [
      '',
      '┌  Credentials ~/.local/share/opencode/auth.json',
      '│',
      '●  Anthropic \x1b[90moauth\x1b[39m',
      '│',
      '●  OpenCode Zen \x1b[90mapi\x1b[39m',
      '│',
      '└  2 credentials',
      '',
      '┌  Environment',
      '│',
      '●  Amazon Bedrock AWS_REGION',
      '│',
      '└  1 environment variable',
    ].join('\n');
    expect(parseAgentAuth('opencode', ok(signedIn))).toEqual({
      state: 'signed-in',
      detail: 'Anthropic, OpenCode Zen',
    });
    const none = signedIn.replace(/● {2}Anthropic[^\n]*\n│\n● {2}OpenCode[^\n]*\n│\n/, '');
    expect(parseAgentAuth('opencode', ok(none.replace('2 credentials', '0 credentials')))).toEqual({
      state: 'signed-out',
    });
    expect(parseAgentAuth('opencode', ok('panic'))).toEqual({ state: 'unknown' });
  });
});

describe('readAgentAuth', () => {
  it('reports a missing CLI, a failing check as unknown and skips cursor-agent', async () => {
    const exec = vi.fn<AuthRuntime['exec']>(async (file) => {
      if (file === '/usr/bin/claude') return ok(JSON.stringify({ loggedIn: false }), 1);
      throw new Error('timed out');
    });
    const runtime: AuthRuntime = {
      which: async (bin) => (bin === 'opencode' ? null : `/usr/bin/${bin}`),
      exec,
    };
    const rows = await readAgentAuth(runtime, '/home/emmaw');
    expect(Object.fromEntries(rows.map((r) => [r.id, r.auth.state]))).toEqual({
      claude: 'signed-out',
      codex: 'unknown',
      opencode: 'missing',
      'cursor-agent': 'unknown',
    });
    // cursor-agent's `status` starts a login when signed out: never run.
    expect(exec.mock.calls.map((c) => c[0])).not.toContain('/usr/bin/cursor-agent');
    expect(exec).toHaveBeenCalledWith(
      '/usr/bin/claude',
      ['auth', 'status', '--json'],
      expect.objectContaining({ cwd: '/home/emmaw', timeoutMs: expect.any(Number) }),
    );
  });
});

describe('readAgentAuth finds a CLI the daemon PATH misses', () => {
  // Found installing them (2026-11-01): the daemon reads PATH once at start,
  // and OpenCode adds ~/.opencode/bin in .bashrc only - `which` missed both.
  it('looks in the installers own folders, then checks from there', async () => {
    const exec = vi.fn<AuthRuntime['exec']>(async (file, args) => {
      if (file === 'sh') {
        const found = args.slice(3).find((p) => p === '/home/emmaw/.opencode/bin/opencode');
        return found ? ok(found) : ok('', 1);
      }
      if (file === '/home/emmaw/.opencode/bin/opencode') {
        return ok('┌  Credentials ~/x\n│\n└  0 credentials\n');
      }
      throw new Error(`unexpected ${file}`);
    });
    const rows = await readAgentAuth({ which: async () => null, exec }, '/home/emmaw/');
    expect(Object.fromEntries(rows.map((r) => [r.id, r.auth.state]))).toMatchObject({
      opencode: 'signed-out',
      claude: 'missing',
    });
    // Absolute paths under the home, passed as arguments - never spliced into the script.
    expect(exec).toHaveBeenCalledWith(
      'sh',
      expect.arrayContaining(['/home/emmaw/.local/bin/claude', '/home/emmaw/.claude/local/claude']),
      expect.objectContaining({ cwd: '/home/emmaw/' }),
    );
  });
});

describe('sign-in URLs', () => {
  // As claude auth login printed it (2.1.316): an OSC 8 link around the
  // coloured URL, then the paste prompt.
  const claudeOut =
    "Opening browser to sign in…\r\nIf the browser didn't open, visit: " +
    '\x1b]8;;https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=abc\x07' +
    '\x1b[94mhttps://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=abc\x1b[39m' +
    '\x1b]8;;\x07\r\nPaste code here if prompted > ';

  it('finds the URL inside the escapes', () => {
    expect(urlsIn(claudeOut)).toEqual([
      'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=abc',
    ]);
    expect(latestSignInUrl('claude', claudeOut)).toMatchObject({
      origin: 'https://claude.com',
      callbackPort: null,
    });
  });

  it('opens only on the agent origins', () => {
    // A process on the host printing a look-alike while the login runs.
    expect(vetSignInUrl('claude', 'https://claude.com.evil.example/oauth')).toBeNull();
    expect(vetSignInUrl('claude', 'https://auth.openai.com/oauth/authorize')).toBeNull();
    expect(vetSignInUrl('claude', 'http://claude.com/oauth')).toBeNull();
    expect(vetSignInUrl('claude', 'https://user:pw@claude.com/oauth')).toBeNull();
    expect(vetSignInUrl('shell', 'https://claude.com/oauth')).toBeNull();
    const out = `${claudeOut}\r\nhttps://evil.example/login\r\n`;
    expect(latestSignInUrl('claude', out)?.origin).toBe('https://claude.com');
  });

  it('forwards only a callback port from the table', () => {
    const codex = (redirect: string) =>
      `https://auth.openai.com/oauth/authorize?client_id=x&redirect_uri=${encodeURIComponent(redirect)}`;
    // What codex login 0.166.0 prints.
    expect(vetSignInUrl('codex', codex('http://127.0.0.1:1455/auth/callback'))).toMatchObject({
      origin: 'https://auth.openai.com',
      callbackPort: 1455,
    });
    expect(vetSignInUrl('codex', codex('http://localhost:1455/auth/callback'))).toMatchObject({
      callbackPort: 1455,
    });
    // Any other loopback port would land on whatever listens on THIS computer.
    expect(vetSignInUrl('codex', codex('http://localhost:22/auth/callback'))).toBeNull();
    expect(vetSignInUrl('codex', codex('http://127.0.0.1:5432/'))).toBeNull();
    // A redirect to a real site needs no forward.
    expect(vetSignInUrl('codex', codex('https://chatgpt.com/cb'))).toMatchObject({
      callbackPort: null,
    });
  });
});
