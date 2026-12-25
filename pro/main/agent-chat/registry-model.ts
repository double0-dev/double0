/**
 * The ACP agent registry (https://agentclientprotocol.com - the `registry`
 * repo's FORMAT.md): parsing the
 * published `registry.json` and turning an entry into the shell command a chat
 * session runs. Pure - `registry.ts` does the fetching, caching and binary
 * installs around it.
 */

export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

export type BinaryTarget = {
  archive: string;
  sha256?: string;
  cmd: string;
  args: string[];
  env: Record<string, string>;
};

export type RegistryAgent = {
  id: string;
  name: string;
  version: string;
  description: string;
  website: string | null;
  icon: string | null;
  npx: { package: string; args: string[]; env: Record<string, string> } | null;
  uvx: { package: string; args: string[] } | null;
  /** Per platform key (`darwin-aarch64`, ...). */
  binary: Record<string, BinaryTarget>;
};

const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/**
 * npm / PyPI package specs: scope, name, version range, extras. Validated AND
 * shell-quoted in `launchFor` - a range like `>=1` holds shell metacharacters.
 */
const PACKAGE = /^[@A-Za-z0-9._/=[\],~^<>-]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function envMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) {
      if (ENV_KEY.test(k) && typeof val === 'string') out[k] = val;
    }
  }
  return out;
}

function https(v: unknown): string | null {
  const s = str(v);
  return s && /^https:\/\//.test(s) ? s : null;
}

/**
 * Validate the published registry. Malformed entries are dropped one by one
 * (never the whole list); ids and package specs that could inject into a
 * shell command are refused.
 */
export function parseRegistry(json: unknown): RegistryAgent[] {
  const agents = (json as { agents?: unknown })?.agents;
  if (!Array.isArray(agents)) return [];
  const out: RegistryAgent[] = [];
  for (const raw of agents) {
    const a = raw as Record<string, unknown>;
    const id = str(a?.id);
    const name = str(a?.name);
    if (!id || !ID.test(id) || !name) continue;
    const dist = (a.distribution ?? {}) as Record<string, unknown>;
    const npxRaw = dist.npx as Record<string, unknown> | undefined;
    const uvxRaw = dist.uvx as Record<string, unknown> | undefined;
    const npxPkg = str(npxRaw?.package);
    const uvxPkg = str(uvxRaw?.package);
    const binary: Record<string, BinaryTarget> = {};
    if (dist.binary && typeof dist.binary === 'object') {
      for (const [platform, t] of Object.entries(dist.binary as Record<string, unknown>)) {
        const target = t as Record<string, unknown>;
        const archive = https(target?.archive);
        const cmd = str(target?.cmd);
        // `cmd` is a path inside the archive - never an escape out of it.
        if (!archive || !cmd || cmd.split(/[\\/]/).includes('..')) continue;
        const sha = str(target.sha256);
        binary[platform] = {
          archive,
          sha256: sha && /^[0-9a-fA-F]{64}$/.test(sha) ? sha.toLowerCase() : undefined,
          cmd,
          args: strings(target.args),
          env: envMap(target.env),
        };
      }
    }
    const npx =
      npxPkg && PACKAGE.test(npxPkg)
        ? { package: npxPkg, args: strings(npxRaw?.args), env: envMap(npxRaw?.env) }
        : null;
    const uvx =
      uvxPkg && PACKAGE.test(uvxPkg) ? { package: uvxPkg, args: strings(uvxRaw?.args) } : null;
    if (!npx && !uvx && Object.keys(binary).length === 0) continue;
    out.push({
      id,
      name,
      version: str(a.version) ?? '',
      description: str(a.description) ?? '',
      website: https(a.website) ?? https(a.repository),
      icon: https(a.icon),
      npx,
      uvx,
      binary,
    });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

/** The registry's platform key for this machine, or null for an unsupported one. */
export function platformKey(platform: string, arch: string): string | null {
  const os =
    platform === 'darwin'
      ? 'darwin'
      : platform === 'linux'
        ? 'linux'
        : platform === 'win32'
          ? 'windows'
          : null;
  const cpu = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : null;
  return os && cpu ? `${os}-${cpu}` : null;
}

/** POSIX-shell quoting for one word (the chat runs `sh -c <command>`). */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * Characters cmd.exe acts on even inside double quotes (`%VAR%` expansion,
 * `!` delayed expansion) or that end a quoted word (`"`), plus the operators.
 * cmd.exe has no reliable escape for them in an argument - a registry entry
 * that needs them is not offered on Windows (`launchFor` → unsupported).
 */
const CMD_UNSAFE = /["%!^&|<>\r\n]/;

export function cmdSafe(word: string): boolean {
  return !CMD_UNSAFE.test(word);
}

/** cmd.exe quoting for one word (Windows runs the command through cmd.exe); `cmdSafe` words only. */
export function cmdQuote(word: string): string {
  return /^[A-Za-z0-9_@+=:,./\\-]+$/.test(word) ? word : `"${word.replace(/"/g, '\\"')}"`;
}

const isWindows = (platform: string | null) => !!platform && platform.startsWith('windows');

export function quoteFor(platform: string | null): (word: string) => string {
  return isWindows(platform) ? cmdQuote : shellQuote;
}

/** Env for the agent as a command prefix: `K=v ` for sh, `set "K=v"&& ` for cmd.exe. */
function envPrefix(env: Record<string, string>, platform: string | null): string {
  return Object.entries(env)
    .map(([k, v]) => (isWindows(platform) ? `set "${k}=${v}"&& ` : `${k}=${shellQuote(v)} `))
    .join('');
}

export type AgentLaunch =
  /** Runs as is (npx / uvx fetch on first use). */
  | { kind: 'package'; command: string }
  /** A binary for this platform: `command` once installed in `installDir`. */
  | { kind: 'binary'; target: BinaryTarget; command: string | null }
  /** Nothing this machine can run. */
  | { kind: 'unsupported' };

/**
 * How to launch an entry here. Packages win over binaries - npx / uvx need no
 * install step and stay on the pinned version. A binary's command is set only
 * when `binaryDir` (where `registry.ts` installed it) is given.
 */
export function launchFor(
  agent: RegistryAgent,
  platform: string | null,
  binaryDir?: string,
): AgentLaunch {
  const q = quoteFor(platform);
  const words = (args: string[]) => (args.length > 0 ? ` ${args.map(q).join(' ')}` : '');
  if (isWindows(platform) && !windowsSafe(agent, platform)) return { kind: 'unsupported' };
  if (agent.npx) {
    return {
      kind: 'package',
      command: `${envPrefix(agent.npx.env, platform)}npx -y ${q(agent.npx.package)}${words(agent.npx.args)}`,
    };
  }
  if (agent.uvx) {
    return { kind: 'package', command: `uvx ${q(agent.uvx.package)}${words(agent.uvx.args)}` };
  }
  const target = platform ? agent.binary[platform] : undefined;
  if (!target) return { kind: 'unsupported' };
  if (!binaryDir) return { kind: 'binary', target, command: null };
  const sepChar = isWindows(platform) ? '\\' : '/';
  const exe = `${binaryDir.replace(/[\\/]+$/, '')}${sepChar}${target.cmd.replace(/^\.[\\/]/, '')}`;
  return {
    kind: 'binary',
    target,
    command: `${envPrefix(target.env, platform)}${q(exe)}${words(target.args)}`,
  };
}

/** Every word and env value of the entry's Windows launch is one cmd.exe takes literally. */
function windowsSafe(agent: RegistryAgent, platform: string | null): boolean {
  const words: string[] = [];
  if (agent.npx) words.push(agent.npx.package, ...agent.npx.args, ...Object.values(agent.npx.env));
  else if (agent.uvx) words.push(agent.uvx.package, ...agent.uvx.args);
  else {
    const target = platform ? agent.binary[platform] : undefined;
    if (target) words.push(target.cmd, ...target.args, ...Object.values(target.env));
  }
  return words.every(cmdSafe);
}

/** How the binary's archive unpacks (null = a raw executable). */
export function archiveKind(url: string): 'zip' | 'tar' | null {
  const path = new URL(url).pathname.toLowerCase();
  if (path.endsWith('.zip')) return 'zip';
  if (/\.(tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|tar)$/.test(path)) return 'tar';
  return null;
}
