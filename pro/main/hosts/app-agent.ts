import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { agentFilesRoot } from '../../../src/main/private-tmp';

/**
 * An ssh agent of double0's own that holds ONLY the keys double0 made for the
 * user's connected GitHub / GitLab accounts (integrations.ts › appSshKeyFiles)
 * - what a host's Forward SSH agent offers when such a key exists. The server can
 * then clone and push as that account without the user moving a key: an
 * agent forward lets it ask for signatures while connected, the key file
 * never leaves this computer, and none of the user's other keys (their own
 * agent's) is exposed there. Started at the first forward, one per app run,
 * in a private 0700 folder; ssh-agent itself refuses other users' clients.
 */

export type AppAgentDeps = {
  /** The key files to hold (absolute paths); empty = no agent, no forward from it. */
  keyFiles: () => string[];
  sshAgentPath?: string;
  sshAddPath?: string;
  /** Where the private folder goes (tests). Default: the agent files root. */
  baseDir?: () => string;
  platform?: NodeJS.Platform;
};

const run = (file: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> =>
  new Promise((resolve) => {
    execFile(file, args, { env, timeout: 10_000 }, (err) =>
      resolve(err ? ((err as { code?: number }).code ?? 1) : 0),
    );
  });

export class AppAgent {
  private child: ChildProcess | null = null;
  private dir: string | null = null;
  private sock: string | null = null;
  private starting: Promise<string | null> | null = null;
  /** Which files (and versions) the running agent holds. */
  private loaded = '';
  private closed = false;

  constructor(private readonly deps: AppAgentDeps) {}

  /**
   * The agent's socket with exactly the current key files loaded, or null:
   * no key, Windows (agents are named pipes there), or ssh-agent / ssh-add
   * failed - the caller then falls back to the user's own agent.
   */
  async socket(): Promise<string | null> {
    if (this.closed || (this.deps.platform ?? process.platform) === 'win32') return null;
    const files = this.deps.keyFiles().filter((f) => existsSync(f));
    if (files.length === 0) return null;
    const sock = await this.running();
    if (!sock) return null;
    // A regenerated key keeps its path: the version is part of what is loaded.
    const want = files.map((f) => `${f}:${statSync(f).mtimeMs}`).join('\n');
    if (want === this.loaded) return sock;
    const env = {
      ...process.env,
      SSH_AUTH_SOCK: sock,
      // The app's keys have no passphrase; nothing may prompt.
      SSH_ASKPASS_REQUIRE: 'never',
      DISPLAY: '',
    };
    const add = this.deps.sshAddPath ?? 'ssh-add';
    await run(add, ['-D'], env);
    if ((await run(add, ['-q', ...files], env)) !== 0) {
      this.loaded = '';
      return null;
    }
    this.loaded = want;
    return sock;
  }

  private running(): Promise<string | null> {
    if (this.sock && this.child && this.child.exitCode === null) return Promise.resolve(this.sock);
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<string | null> {
    try {
      // The user's own temp folder (a private /tmp/double0-<uid> where /tmp
      // is shared); mkdtemp makes the agent's folder 0700 inside it.
      const base = this.deps.baseDir?.() ?? agentFilesRoot(this.deps.platform ?? process.platform);
      if (!base) return null;
      const dir = mkdtempSync(join(base, 'double0-agent-'));
      const sock = join(dir, 'agent.sock');
      const child = spawn(this.deps.sshAgentPath ?? 'ssh-agent', ['-D', '-a', sock], {
        stdio: 'ignore',
      });
      child.on('error', () => undefined);
      child.on('exit', () => {
        if (this.child !== child) return;
        this.child = null;
        this.sock = null;
        this.loaded = '';
      });
      for (let i = 0; i < 60 && !existsSync(sock); i++) {
        if (child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!existsSync(sock)) {
        child.kill();
        rmSync(dir, { recursive: true, force: true });
        return null;
      }
      this.child = child;
      this.dir = dir;
      this.sock = sock;
      this.loaded = '';
      return sock;
    } catch {
      return null;
    }
  }

  /** Stops the agent and removes its folder (app quit). */
  close(): void {
    this.closed = true;
    this.child?.kill();
    this.child = null;
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = null;
    this.sock = null;
  }
}
