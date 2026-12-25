import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { localAgentSocket, parseIdentityAgent } from './local-agent';

describe('parseIdentityAgent', () => {
  it("reads ssh's resolved socket, spaces included", () => {
    const resolved =
      'user emmaw\nidentityagent /Users/emmaw/Library/Group Containers/acme/agent.sock\nport 22\n';
    expect(parseIdentityAgent(resolved, {})).toBe(
      '/Users/emmaw/Library/Group Containers/acme/agent.sock',
    );
  });

  it('means the environment agent when unset or SSH_AUTH_SOCK, none for none', () => {
    expect(parseIdentityAgent('user emmaw\nport 22\n', {})).toBeUndefined();
    expect(parseIdentityAgent('identityagent SSH_AUTH_SOCK\n', {})).toBeUndefined();
    expect(parseIdentityAgent('identityagent none\n', {})).toBeNull();
  });

  it('expands a spelled-out variable and ignores a relative value', () => {
    expect(parseIdentityAgent('identityagent $AGENT\n', { AGENT: '/tmp/a.sock' })).toBe(
      '/tmp/a.sock',
    );
    expect(parseIdentityAgent('identityagent ${AGENT}\n', {})).toBeUndefined();
    expect(parseIdentityAgent('identityagent agent.sock\n', {})).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('localAgentSocket', () => {
  let dir: string;
  let sock: string;
  let server: Server;
  const env = { SSH_AUTH_SOCK: '/private/tmp/com.apple.launchd.x/Listeners' };
  const host = { target: 'emmaw@build-box', port: null };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'd0-agent-'));
    sock = join(dir, 'agent.sock');
    server = createServer();
    await new Promise<void>((r) => server.listen(sock, r));
    writeFileSync(join(dir, 'not-a-socket'), '');
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  const answering = (out: string) => vi.fn(async () => out);

  it("forwards the agent ssh uses for the host (IdentityAgent) over the environment's", async () => {
    // The 1Password case: SSH_AUTH_SOCK names an agent with no keys.
    const run = answering(`identityagent ${sock}\n`);
    expect(await localAgentSocket('ssh', host, env, run)).toBe(sock);
    expect(run).toHaveBeenCalledWith('ssh', ['-G', '--', 'emmaw@build-box']);
  });

  it("asks with the host's port", async () => {
    const run = answering('');
    await localAgentSocket('ssh', { target: 'build-box', port: 2222 }, env, run);
    expect(run).toHaveBeenCalledWith('ssh', ['-G', '-p', '2222', '--', 'build-box']);
  });

  it('falls back to SSH_AUTH_SOCK when unset, not a live socket, or ssh fails', async () => {
    expect(await localAgentSocket('ssh', host, env, answering('port 22\n'))).toBe(
      env.SSH_AUTH_SOCK,
    );
    expect(
      await localAgentSocket('ssh', host, env, answering(`identityagent ${dir}/not-a-socket\n`)),
    ).toBe(env.SSH_AUTH_SOCK);
    expect(
      await localAgentSocket('ssh', host, env, answering(`identityagent ${dir}/gone.sock\n`)),
    ).toBe(env.SSH_AUTH_SOCK);
    const failing = vi.fn(async () => {
      throw new Error('ssh: not found');
    });
    expect(await localAgentSocket('ssh', host, env, failing)).toBe(env.SSH_AUTH_SOCK);
  });

  it('forwards nothing when the config says IdentityAgent none', async () => {
    expect(
      await localAgentSocket('ssh', host, env, answering('identityagent none\n')),
    ).toBeUndefined();
  });

  // A Windows agent is a named pipe, and an SSH_AUTH_SOCK there a pipe or a
  // Git Bash path ssh.exe cannot open: `-R` can carry neither.
  it('forwards nothing on Windows, whatever SSH_AUTH_SOCK says, without running ssh', async () => {
    const run = answering(`identityagent ${sock}\n`);
    for (const value of ['\\\\.\\pipe\\openssh-ssh-agent', '/tmp/ssh-XXXX/agent.1']) {
      expect(
        await localAgentSocket('ssh.exe', host, { SSH_AUTH_SOCK: value }, run, 'win32'),
      ).toBeUndefined();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('never runs ssh for an option-shaped target', async () => {
    const run = answering(`identityagent ${sock}\n`);
    expect(
      await localAgentSocket('ssh', { target: '-oProxyCommand=x', port: null }, env, run),
    ).toBe(env.SSH_AUTH_SOCK);
    expect(run).not.toHaveBeenCalled();
  });
});
