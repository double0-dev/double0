import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { launchFor, platformKey, type RegistryAgent } from '../main/agent-chat/registry-model';
import type { ChatInstallArgs, ChatInstallResult } from './pro-protocol';

/**
 * A binary ACP agent installed on a remote host:
 * the laptop downloads the registry's archive for the HOST's platform
 * (the host may have no egress - the Node-relay pattern), checks it, sends it
 * with `transferPut`, and this unpacks it under `~/.double0/agents/bin/<id>/<version>/`
 * with the host's own `tar` / `unzip`. Pure node; the test drives it with a
 * real tar archive.
 */

export type HostChatInstallDeps = {
  /** `~/.double0/agents/bin`. */
  binRoot: string;
  /** Unpack `archive` into `dir` (defaults to the host's tar / unzip). */
  extract?: (archive: string, kind: 'zip' | 'tar', dir: string) => Promise<void>;
  platform?: NodeJS.Platform;
  arch?: string;
};

const run = (file: string, args: string[]): Promise<void> =>
  new Promise((done, fail) => {
    execFile(file, args, { timeout: 120_000 }, (err) => (err ? fail(err) : done()));
  });

async function hostExtract(
  archive: string,
  kind: 'zip' | 'tar',
  dir: string,
  platform: NodeJS.Platform,
): Promise<void> {
  // A Mac's bsdtar reads zip too; Linux's GNU tar does not.
  if (kind === 'zip' && platform === 'linux') await run('unzip', ['-o', '-q', archive, '-d', dir]);
  else await run('tar', ['-xf', archive, '-C', dir]);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where agent `id` at `version` installs - always under `binRoot`, or a throw. */
export function hostAgentDir(binRoot: string, id: string, version: string): string {
  const base = resolve(binRoot);
  const dir = resolve(base, id, version);
  if (!dir.startsWith(`${base}${sep}`)) throw new Error('invalid install folder');
  return dir;
}

export async function installHostAgent(
  args: ChatInstallArgs,
  body: Buffer | null,
  deps: HostChatInstallDeps,
): Promise<ChatInstallResult> {
  const platform = deps.platform ?? process.platform;
  const key = platformKey(platform, deps.arch ?? process.arch);
  if (!key) return { error: 'This machine has no agent builds.' };
  if (!body) return { error: 'The download did not arrive.' };
  if (args.sha256) {
    const digest = createHash('sha256').update(body).digest('hex');
    if (digest !== args.sha256) return { error: 'The download failed its sha256 check.' };
  }
  let dir: string;
  try {
    dir = hostAgentDir(deps.binRoot, args.agentId, args.version);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  const exe = join(dir, args.cmd.replace(/^\.\//, ''));
  // `cmd` is a path inside the archive - never out of the folder.
  if (!resolve(exe).startsWith(`${dir}${sep}`)) return { error: 'invalid command path' };
  try {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (args.archive === 'raw') {
      await writeFile(exe, body, { mode: 0o755 });
    } else {
      const file = join(dir, `.download.${args.archive === 'zip' ? 'zip' : 'tar'}`);
      await writeFile(file, body, { mode: 0o600 });
      await (deps.extract ?? ((a, k, d) => hostExtract(a, k, d, platform)))(
        file,
        args.archive,
        dir,
      );
      await rm(file, { force: true });
    }
    if (!(await exists(exe))) throw new Error(`the archive has no ${args.cmd}`);
    await chmod(exe, 0o755);
    // The command the laptop would build for this target (registry-model.ts).
    const agent: RegistryAgent = {
      id: args.agentId,
      name: args.agentId,
      version: args.version,
      description: '',
      website: null,
      icon: null,
      npx: null,
      uvx: null,
      binary: { [key]: { archive: 'https://x/', cmd: args.cmd, args: args.args, env: args.env } },
    };
    const launch = launchFor(agent, key, dir);
    if (launch.kind !== 'binary' || !launch.command) throw new Error('nothing to run');
    return { command: launch.command };
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
