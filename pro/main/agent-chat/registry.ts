/**
 * The ACP agent catalog behind the New Session dialog's Chat runtime:
 * the published registry, cached on
 * disk (`<root>/registry.json`) so the dialog works offline, falling back to
 * the bundled list (`agents.ts`) when neither network nor cache has it. Binary
 * agents install into `<root>/bin/<id>/<version>/` - downloaded over https,
 * sha256-checked when the registry gives a digest, unpacked with the system
 * `tar` (bsdtar on macOS / Windows reads zip too) or `unzip` on Linux.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, join, posix, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { CHAT_AGENTS, codexOnHostText, isWithheldAgent } from './agents';
import { isCodexChatCommand } from './agent-keys';
import {
  REGISTRY_URL,
  archiveKind,
  launchFor,
  parseRegistry,
  quoteFor,
  platformKey,
  type RegistryAgent,
} from './registry-model';
import type { Catalog, CatalogAgent } from './agent-catalog';

export type { Catalog, CatalogAgent } from './agent-catalog';

const run = promisify(execFile);

/** How long a fetched registry counts as fresh (the registry bumps hourly). */
const TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
/** Agent archives are tens of MB; refuse anything absurd. */
const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;

/**
 * A remote host as the catalog sees it: its registry
 * platform key, where binary agents install there, and its PATH and files
 * through its daemon. index.ts builds it over the host manager.
 */
export type HostAgentTarget = {
  label: string;
  /** The registry key for the HOST's platform (`linux-x86_64`), null when it has none. */
  platformKey: string | null;
  /** `~/.double0/agents/bin` there. */
  binRoot: string;
  /** Whether `bin` is on the host's login PATH. */
  which: (bin: string) => Promise<boolean>;
  exists: (path: string) => Promise<boolean>;
  /** Send the archive and unpack it there (`transferPut` + `chatInstall`). */
  install: (
    args: {
      agentId: string;
      version: string;
      archive: 'zip' | 'tar' | 'raw';
      sha256: string | null;
      cmd: string;
      args: string[];
      env: Record<string, string>;
    },
    body: Buffer,
  ) => Promise<{ command: string } | { error: string }>;
};

type CacheFile = { fetchedAt: string; registry: unknown };

export type RegistryDeps = {
  root: string;
  fetch?: typeof fetch;
  platform?: string | null;
  now?: () => number;
  /** Test seam for unpacking (defaults to the system tar / unzip). */
  extract?: (archive: string, kind: 'zip' | 'tar', dir: string) => Promise<void>;
  /** Where a command lives on the user's PATH (user-path.ts › findOnPath). */
  which?: (bin: string) => Promise<string | null>;
};

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function systemExtract(archive: string, kind: 'zip' | 'tar', dir: string): Promise<void> {
  if (kind === 'zip' && process.platform === 'linux') {
    await run('unzip', ['-o', '-q', archive, '-d', dir]);
  } else {
    await run('tar', ['-xf', archive, '-C', dir]);
  }
}

export class AgentRegistry {
  private readonly root: string;
  private readonly fetchImpl: typeof fetch;
  private readonly platform: string | null;
  private readonly now: () => number;
  private readonly extract: NonNullable<RegistryDeps['extract']>;
  private readonly which: NonNullable<RegistryDeps['which']>;
  private agents: RegistryAgent[] = [];
  private installs = new Map<string, Promise<{ command: string } | { error: string }>>();

  constructor(deps: RegistryDeps) {
    this.root = deps.root;
    this.fetchImpl = deps.fetch ?? fetch;
    this.platform =
      deps.platform !== undefined ? deps.platform : platformKey(process.platform, process.arch);
    this.now = deps.now ?? Date.now;
    this.extract = deps.extract ?? systemExtract;
    this.which = deps.which ?? (async () => null);
  }

  private get cacheFile(): string {
    return join(this.root, 'registry.json');
  }

  /**
   * Where a binary agent installs. The id and version come from the remote
   * registry: both are re-checked here (the folder is `rm -rf`'d before an
   * install), and the result must stay under `<root>/bin`.
   */
  private binDir(agent: RegistryAgent): string {
    const version = safeVersion(agent.version);
    const base = resolve(this.root, 'bin');
    const dir = resolve(base, agent.id, version);
    if (!dir.startsWith(`${base}${sep}`)) throw new Error('invalid install folder');
    return dir;
  }

  /** The catalog: network when the cache is stale (or `refresh`), else cache, else bundled. */
  async list({ refresh = false }: { refresh?: boolean } = {}): Promise<Catalog> {
    const found = await this.registryAgents(refresh);
    return found ? this.catalog(found.agents, found.source, found.fetchedAt) : this.bundled();
  }

  /**
   * The catalog for a session on a remote host: each
   * agent's state THERE - a package agent needs `npx` / `uvx` on the host's
   * login PATH, a binary one the build for the host's platform installed
   * under `~/.double0/agents/bin` (or on its PATH), and the Codex key chat
   * is never offered.
   */
  async listFor(target: HostAgentTarget, { refresh = false } = {}): Promise<Catalog> {
    const found = await this.registryAgents(refresh);
    // What `installOn` picks from - the same registry data.
    this.agents = found?.agents ?? [];
    const agents: RegistryAgent[] =
      found?.agents ??
      CHAT_AGENTS.map((a) => ({
        id: a.id,
        name: a.name,
        version: '',
        description: '',
        website: null,
        icon: null,
        npx: null,
        uvx: null,
        binary: {},
        bundledCommand: a.command,
      }));
    const out: CatalogAgent[] = [];
    const tools = new Map<string, Promise<boolean>>();
    const has = (bin: string): Promise<boolean> => {
      let p = tools.get(bin);
      if (!p) tools.set(bin, (p = target.which(bin).catch(() => false)));
      return p;
    };
    for (const agent of agents) {
      if (isWithheldAgent(agent.id, agent.npx?.package)) continue;
      const bundled = (agent as { bundledCommand?: string }).bundledCommand;
      const launch: ReturnType<typeof launchFor> = bundled
        ? { kind: 'package', command: bundled }
        : launchFor(agent, target.platformKey);
      let command: string | null = launch.kind === 'package' ? launch.command : null;
      let installed = launch.kind === 'package';
      let unavailable: string | undefined;
      if (launch.kind === 'package') {
        // launchFor prefers npx; a bundled entry names its program first.
        const program = bundled ? bundled.trim().split(/\s+/)[0] : agent.npx ? 'npx' : 'uvx';
        if (!(await has(program))) {
          unavailable =
            program === 'npx'
              ? `needs Node on ${target.label}`
              : program === 'uvx'
                ? `needs uv on ${target.label}`
                : `${program} is not on ${target.label}`;
        }
      } else if (launch.kind === 'binary') {
        const dir = posix.join(target.binRoot, agent.id, safeVersion(agent.version));
        const program = posix.basename(launch.target.cmd);
        if (await target.exists(posix.join(dir, launch.target.cmd.replace(/^\.\//, '')))) {
          const ready = launchFor(agent, target.platformKey, dir);
          command = ready.kind === 'binary' ? ready.command : null;
          installed = command !== null;
        } else if (/^[A-Za-z0-9._-]+$/.test(program) && (await has(program))) {
          command = [program, ...launch.target.args.map(quoteFor(target.platformKey))].join(' ');
          installed = true;
        }
      }
      if (command && isCodexChatCommand(command)) unavailable = codexOnHostText(target.label);
      out.push({
        id: agent.id,
        name: agent.name,
        version: agent.version,
        description: agent.description,
        website: agent.website,
        icon: agent.icon,
        command,
        kind: launch.kind,
        installed,
        ...(unavailable ? { unavailable } : {}),
      });
    }
    return { agents: out, source: found?.source ?? 'bundled', fetchedAt: found?.fetchedAt ?? null };
  }

  /**
   * Install a binary agent on a remote host: the build for the HOST's
   * platform is downloaded here (a host with no egress works - the
   * Node-relay pattern), checked, and unpacked there.
   */
  installOn(id: string, target: HostAgentTarget): Promise<{ command: string } | { error: string }> {
    const key = `${target.label}\0${id}`;
    const inFlight = this.installs.get(key);
    if (inFlight) return inFlight;
    const job = this.doInstallOn(id, target).finally(() => this.installs.delete(key));
    this.installs.set(key, job);
    return job;
  }

  private async doInstallOn(
    id: string,
    target: HostAgentTarget,
  ): Promise<{ command: string } | { error: string }> {
    const agent = this.agents.find((a) => a.id === id);
    if (!agent) return { error: 'Unknown agent - refresh the list.' };
    const launch = launchFor(agent, target.platformKey);
    if (launch.kind !== 'binary') return { error: 'This agent needs no install.' };
    const { target: bin } = launch;
    try {
      const res = await this.fetchImpl(bin.archive, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
      // The host's transfer cap is 64 MiB a body (host-ops.ts).
      const bytes = await readCapped(res, Math.min(MAX_ARCHIVE_BYTES, HOST_ARCHIVE_BYTES));
      if (bin.sha256) {
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== bin.sha256) throw new Error('the download failed its sha256 check');
      }
      return await target.install(
        {
          agentId: agent.id,
          version: safeVersion(agent.version),
          archive: archiveKind(bin.archive) ?? 'raw',
          sha256: bin.sha256 ?? null,
          cmd: bin.cmd,
          args: bin.args,
          env: bin.env,
        },
        bytes,
      );
    } catch (error) {
      return {
        error: `Couldn't install ${agent.name} on ${target.label}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** The registry's agents from the network, the cache or neither (null). */
  private async registryAgents(
    refresh: boolean,
  ): Promise<{ agents: RegistryAgent[]; source: Catalog['source']; fetchedAt: string } | null> {
    let cached: CacheFile | null;
    try {
      cached = JSON.parse(await readFile(this.cacheFile, 'utf8')) as CacheFile;
    } catch {
      cached = null;
    }
    const fresh = cached && this.now() - Date.parse(cached.fetchedAt) < TTL_MS;
    if (cached && fresh && !refresh) {
      const agents = parseRegistry(cached.registry);
      if (agents.length > 0) return { agents, source: 'cache', fetchedAt: cached.fetchedAt };
    }
    try {
      const res = await this.fetchImpl(REGISTRY_URL, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const registry: unknown = await res.json();
      const agents = parseRegistry(registry);
      if (agents.length === 0) throw new Error('empty registry');
      const fetchedAt = new Date(this.now()).toISOString();
      await mkdir(this.root, { recursive: true });
      await writeFile(this.cacheFile, JSON.stringify({ fetchedAt, registry } satisfies CacheFile));
      return { agents, source: 'network', fetchedAt };
    } catch {
      const agents = cached ? parseRegistry(cached.registry) : [];
      if (agents.length > 0) return { agents, source: 'cache', fetchedAt: cached!.fetchedAt };
      return null;
    }
  }

  /** Download + unpack a binary agent for this platform; returns the command to run it. */
  install(id: string): Promise<{ command: string } | { error: string }> {
    const inFlight = this.installs.get(id);
    if (inFlight) return inFlight;
    const job = this.doInstall(id).finally(() => this.installs.delete(id));
    this.installs.set(id, job);
    return job;
  }

  private async doInstall(id: string): Promise<{ command: string } | { error: string }> {
    const agent = this.agents.find((a) => a.id === id);
    if (!agent) return { error: 'Unknown agent - refresh the list.' };
    const launch = launchFor(agent, this.platform);
    if (launch.kind !== 'binary') return { error: 'This agent needs no install.' };
    const { target } = launch;
    const dir = this.binDir(agent);
    try {
      // Bounded in time and size while it streams: a stalled or huge
      // download must not hang the install or fill memory (review, 2026-10-06).
      const res = await this.fetchImpl(target.archive, {
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
      const bytes = await readCapped(res, MAX_ARCHIVE_BYTES);
      if (target.sha256) {
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== target.sha256) throw new Error('the download failed its sha256 check');
      }
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      const kind = archiveKind(target.archive);
      const exe = join(dir, target.cmd.replace(/^\.\//, ''));
      if (kind) {
        const file = join(dir, `.download-${basename(new URL(target.archive).pathname)}`);
        await writeFile(file, bytes);
        await this.extract(file, kind, dir);
        await rm(file, { force: true });
      } else {
        await writeFile(exe, bytes);
      }
      if (!(await exists(exe))) throw new Error(`the archive has no ${target.cmd}`);
      if (process.platform !== 'win32') await chmod(exe, 0o755);
      const installed = launchFor(agent, this.platform, dir);
      if (installed.kind !== 'binary' || !installed.command) throw new Error('nothing to run');
      return { command: installed.command };
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return {
        error: `Couldn't install ${agent.name}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private async catalog(
    agents: RegistryAgent[],
    source: Catalog['source'],
    fetchedAt: string | null,
  ): Promise<Catalog> {
    this.agents = agents;
    const out: CatalogAgent[] = [];
    for (const agent of agents) {
      if (isWithheldAgent(agent.id, agent.npx?.package)) continue;
      const launch = launchFor(agent, this.platform);
      let command: string | null = launch.kind === 'package' ? launch.command : null;
      let installed = launch.kind === 'package';
      if (launch.kind === 'binary') {
        const dir = this.binDir(agent);
        const program = basename(launch.target.cmd);
        if (await exists(join(dir, launch.target.cmd.replace(/^\.\//, '')))) {
          // Installed by us.
          const ready = launchFor(agent, this.platform, dir);
          command = ready.kind === 'binary' ? ready.command : null;
          installed = command !== null;
        } else if (/^[A-Za-z0-9._-]+$/.test(program) && (await this.which(program))) {
          // Already on the user's PATH (installed with its own installer): run
          // that one, as the terminal would - no second copy.
          command = [program, ...launch.target.args.map(quoteFor(this.platform))].join(' ');
          installed = true;
        }
      }
      out.push({
        id: agent.id,
        name: agent.name,
        version: agent.version,
        description: agent.description,
        website: agent.website,
        icon: agent.icon,
        command,
        kind: launch.kind,
        installed,
      });
    }
    return { agents: out, source, fetchedAt };
  }

  private bundled(): Catalog {
    this.agents = [];
    return {
      source: 'bundled',
      fetchedAt: null,
      agents: CHAT_AGENTS.map((a) => ({
        id: a.id,
        name: a.name,
        version: '',
        description: '',
        website: null,
        icon: null,
        command: a.command,
        kind: 'package' as const,
        installed: true,
      })),
    };
  }
}

/** A registry version as a folder name: as published when it is one, else `current`. */
function safeVersion(version: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(version) ? version : 'current';
}

/** An archive relayed to a host crosses as one transfer (host-ops.ts › MAX_TRANSFER_BYTES). */
const HOST_ARCHIVE_BYTES = 64 * 1024 * 1024;

/** How long one agent download may take. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

/** A response body, refused as soon as it passes `max` bytes. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new Error('the download is too large');
  if (!res.body) return Buffer.alloc(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error('the download is too large');
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}
