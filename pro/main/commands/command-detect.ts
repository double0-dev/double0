import nodePath, { basename, posix, win32 } from 'node:path';
import { detectMobileCommands, type DetectOptions } from './command-detect-mobile';

/**
 * The path grammar of the machine the root lives on: this one's by default, a
 * remote host's POSIX one for a remote session (a Windows
 * client must never join a host path with win32 rules).
 */
type PathModule = Pick<typeof posix, 'join'>;

/**
 * Runnable commands a project already declares, for the Commands dock's
 * DETECTED tab: `package.json` scripts
 * (the root's and every workspace package's), `.vscode/tasks.json` shell
 * tasks and the mobile sources of `command-detect-mobile.ts`. Pure over
 * `DetectFs` - `commands.ts` feeds it the real filesystem.
 */

export type DetectedCommand = {
  /** Stable across re-scans - the dock keys the command's shell by it. */
  key: string;
  /** Script name / task label. */
  name: string;
  /** The line Run types into the shell. */
  command: string;
  /** What it runs: the script body, the task's command line. */
  detail: string;
  /**
   * A row that runs an app on a device:
   * the dock resolves the session's device before it runs the line and
   * hands it the native id in the shell variable `DOUBLE0_DEVICE`; `appId` is
   * the bundle id / package the run launches, when the project names it
   * plainly - the device tab's logs follow it.
   */
  device?: { platform: 'ios' | 'android'; appId?: string };
};

export type DetectedGroup = {
  id: string;
  kind: 'package' | 'vscode' | 'gradle' | 'xcode';
  /** `package.json`, `packages/web`, `.vscode/tasks.json`, `iosApp/iosApp.xcodeproj`. */
  label: string;
  /** The runner the commands go through: `pnpm`, `pnpm --filter web`. */
  runner: string;
  commands: DetectedCommand[];
};

export type DetectFs = {
  /** A file's text, or null when it is missing, unreadable or too large. */
  readText: (path: string) => Promise<string | null>;
  /** The sub-folders of a folder (names only), [] when it is not one. */
  listDirs: (path: string) => Promise<string[]>;
  /** The files of a folder (names only), [] when it is not one. */
  listFiles: (path: string) => Promise<string[]>;
  exists: (path: string) => Promise<boolean>;
};

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** Workspace packages past this many are not listed (a vendored tree). */
const MAX_PACKAGES = 200;
const SKIPPED_DIRS = new Set(['node_modules', '.git']);

const LOCKFILES: [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

/** The `packageManager` field (`pnpm@9.1.0`) wins; then the lockfile; npm otherwise. */
export async function detectPackageManager(
  root: string,
  pkg: Record<string, unknown> | null,
  fs: DetectFs,
  path: PathModule = nodePath,
): Promise<PackageManager> {
  const field = typeof pkg?.packageManager === 'string' ? pkg.packageManager : '';
  const named = /^(npm|pnpm|yarn|bun)@/.exec(field)?.[1] as PackageManager | undefined;
  if (named) return named;
  for (const [file, pm] of LOCKFILES) if (await fs.exists(path.join(root, file))) return pm;
  return 'npm';
}

/** Single-quote a shell word unless it is plainly safe. */
export function shellWord(word: string): string {
  if (/^[\w@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * Characters cmd.exe or PowerShell act on even inside double quotes: cmd's
 * `%VAR%` / `!x!` expansion and operators, PowerShell's `$name` and backtick
 * escapes, and the quote itself. Neither shell has one escape for all of
 * them, so a word holding any is not offered (same rule as
 * agent-chat/registry-model.ts › cmdSafe; review, 2026-10-29).
 */
const WINDOWS_UNSAFE = /["%!^&|<>$`\r\n]/;

/** One word for cmd.exe / PowerShell, double-quoted; null when neither can take it literally. */
export function windowsWord(word: string): string | null {
  if (WINDOWS_UNSAFE.test(word)) return null;
  if (/^[\w@+=:,./\\-]+$/.test(word)) return word;
  return `"${word}"`;
}

/**
 * The runner prefix for one package: the root runs scripts directly; a
 * workspace package goes through the manager's filter (by package name,
 * else by folder).
 */
export function packageRunner(
  pm: PackageManager,
  pkg: { name?: string; dir: string } | null,
): string {
  if (!pkg) return pm;
  const target = pkg.name ? shellWord(pkg.name) : `./${pkg.dir}`;
  switch (pm) {
    case 'pnpm':
      return `pnpm --filter ${target}`;
    case 'yarn':
      return pkg.name ? `yarn workspace ${target}` : `yarn --cwd ${shellWord(pkg.dir)}`;
    case 'bun':
      return `bun --filter ${target}`;
    case 'npm':
      return `npm -w ${shellWord(pkg.dir)}`;
  }
}

/** The line that runs `script` through `runner` (bun's filter takes the
 * script name with no `run`). */
export function scriptCommand(runner: string, script: string): string {
  if (runner.startsWith('bun --filter ')) return `${runner} ${shellWord(script)}`;
  return `${runner} run ${shellWord(script)}`;
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text == null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function scriptsOf(pkg: Record<string, unknown> | null): [string, string][] {
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return [];
  return Object.entries(scripts).filter(
    (e): e is [string, string] => typeof e[1] === 'string' && e[0].length > 0,
  );
}

/** The `packages:` list of a pnpm-workspace.yaml - only the plain list form. */
export function pnpmWorkspaceGlobs(yaml: string): string[] {
  const out: string[] = [];
  let inPackages = false;
  for (const raw of yaml.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/.test(line)) break;
    const item = /^\s*-\s*(.+?)\s*$/.exec(line)?.[1];
    if (item) out.push(item.replace(/^(['"])(.*)\1$/, '$2'));
  }
  return out;
}

function workspaceGlobsOf(pkg: Record<string, unknown> | null): string[] {
  const ws = pkg?.workspaces;
  const list = Array.isArray(ws)
    ? ws
    : ws && typeof ws === 'object' && Array.isArray((ws as { packages?: unknown }).packages)
      ? (ws as { packages: unknown[] }).packages
      : [];
  return list.filter((g): g is string => typeof g === 'string');
}

/**
 * Expand workspace globs to folders under `root`, relative and sorted. Each
 * `*` segment is any one folder and `**` any depth up to three; a `!` glob
 * removes what it matches. Dot folders and node_modules are never entered.
 */
export async function expandWorkspaceGlobs(
  root: string,
  globs: string[],
  fs: DetectFs,
  path: PathModule = nodePath,
): Promise<string[]> {
  const include = new Set<string>();
  const exclude = new Set<string>();
  for (const glob of globs) {
    const negated = glob.startsWith('!');
    const parts = glob
      .replace(/^!/, '')
      .replace(/^\.\//, '')
      .split('/')
      .filter((p) => p && p !== '.');
    if (parts.length === 0 || parts.includes('..')) continue;
    const target = negated ? exclude : include;
    for (const dir of await walk(root, '', parts, fs, path)) target.add(dir);
    if (include.size > MAX_PACKAGES) break;
  }
  return [...include].filter((d) => !exclude.has(d)).sort();
}

async function walk(
  root: string,
  base: string,
  parts: string[],
  fs: DetectFs,
  path: PathModule,
  deep = 0,
): Promise<string[]> {
  if (parts.length === 0) return base ? [base] : [];
  const [head, ...rest] = parts;
  const at = (name: string): string => (base ? `${base}/${name}` : name);
  if (head === '**') {
    const out = await walk(root, base, rest, fs, path);
    if (deep >= 3) return out;
    for (const name of await children(root, base, fs, path)) {
      out.push(...(await walk(root, at(name), parts, fs, path, deep + 1)));
    }
    return out;
  }
  if (!head.includes('*')) return walk(root, at(head), rest, fs, path);
  const re = new RegExp(`^${head.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  const out: string[] = [];
  for (const name of await children(root, base, fs, path)) {
    if (re.test(name)) out.push(...(await walk(root, at(name), rest, fs, path)));
  }
  return out;
}

async function children(
  root: string,
  base: string,
  fs: DetectFs,
  path: PathModule,
): Promise<string[]> {
  const names = await fs.listDirs(base ? path.join(root, base) : root);
  return names.filter((n) => !n.startsWith('.') && !SKIPPED_DIRS.has(n)).sort();
}

/** Drop `//` and block comments and trailing commas - tasks.json is JSONC. */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

type Platform = 'darwin' | 'linux' | 'win32' | string;
const PLATFORM_KEY: Record<string, string> = { darwin: 'osx', linux: 'linux', win32: 'windows' };

/**
 * Fill VS Code's variables we can know without an editor: the workspace
 * folder, its name, the path separator and `${env:X}` (left to the shell).
 * Anything else (`${file}`, `${input:…}`, `${command:…}`) makes the task
 * unrunnable from here - null.
 */
export function substituteTaskVars(text: string, root: string): string | null {
  let unknown = false;
  const out = text.replace(/\$\{([^}]+)\}/g, (_m, name: string) => {
    if (name === 'workspaceFolder' || name === 'workspaceRoot') return root;
    if (name === 'workspaceFolderBasename') return basename(root);
    if (name === 'pathSeparator' || name === '/') return '/';
    const env = /^env:(\w+)$/.exec(name);
    if (env) return `$${env[1]}`;
    unknown = true;
    return '';
  });
  return unknown ? null : out;
}

function valueOf(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as { value?: unknown }).value === 'string') {
    return (v as { value: string }).value;
  }
  return null;
}

/**
 * The runnable tasks of a `.vscode/tasks.json`: shell / process tasks with a
 * command, and npm tasks (run through the project's package manager). Tasks
 * that only chain others (`dependsOn` with no command), hidden ones and ones
 * naming variables only an editor knows are left out.
 */
export function parseVscodeTasks(
  text: string,
  root: string,
  pm: PackageManager,
  platform: Platform,
): DetectedCommand[] {
  let doc: unknown;
  try {
    doc = JSON.parse(stripJsonc(text));
  } catch {
    return [];
  }
  const tasks = (doc as { tasks?: unknown })?.tasks;
  if (!Array.isArray(tasks)) return [];
  const platformKey = PLATFORM_KEY[platform];
  // The task's folder is a path of the platform it runs on, and the line goes
  // to that platform's shell: cmd.exe / PowerShell take no single quotes.
  const paths = platform === 'win32' ? win32 : posix;
  const quote: (word: string) => string | null = platform === 'win32' ? windowsWord : shellWord;
  const out: DetectedCommand[] = [];
  const seen = new Set<string>();
  for (const raw of tasks) {
    if (!raw || typeof raw !== 'object') continue;
    const override = platformKey ? (raw as Record<string, unknown>)[platformKey] : undefined;
    const task = {
      ...(raw as Record<string, unknown>),
      ...(override && typeof override === 'object' ? (override as Record<string, unknown>) : {}),
    };
    if (task.hide === true) continue;
    let line: string;
    let name = typeof task.label === 'string' ? task.label : '';
    if (task.type === 'npm') {
      const script = typeof task.script === 'string' ? task.script : '';
      if (!script) continue;
      const dir = typeof task.path === 'string' ? task.path.replace(/\/+$/, '') : '';
      const runner = dir ? packageRunner(pm, { dir }) : pm;
      line = scriptCommand(runner, script);
      name ||= `npm: ${script}`;
    } else {
      const command = valueOf(task.command);
      if (!command) continue;
      const args = Array.isArray(task.args)
        ? task.args.map(valueOf).filter((a): a is string => a != null)
        : [];
      const words = args.map((a) => (/\s/.test(a) ? quote(a) : a));
      // An argument the shell would expand or split: not offered at all.
      if (words.some((w) => w === null)) continue;
      line = [command, ...words].join(' ');
    }
    if (!name) continue;
    const cwd = (task.options as { cwd?: unknown } | undefined)?.cwd;
    let full = substituteTaskVars(line, root);
    if (full == null) continue;
    if (typeof cwd === 'string') {
      const dir = substituteTaskVars(cwd, root);
      if (dir == null) continue;
      const rel = paths.relative(root, paths.isAbsolute(dir) ? dir : paths.join(root, dir));
      if (rel) {
        // Another drive comes back absolute from win32.relative, not as `..`.
        const outside = rel.startsWith('..') || paths.isAbsolute(rel);
        const folder = quote(outside ? dir : rel);
        // Never run a task in the wrong folder: one the shell cannot take is skipped.
        if (folder === null) continue;
        // `cd C:\elsewhere` keeps cmd.exe on its drive; `pushd` moves it (and
        // PowerShell's pushd is Push-Location).
        const change = platform === 'win32' && outside ? 'pushd' : 'cd';
        full = `${change} ${folder} && ${full}`;
      }
    }
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ key: `vscode:${name}`, name, command: full, detail: full });
  }
  return out;
}

/** Every runnable command `root` declares, grouped by where it came from. */
export async function detectCommands(
  root: string,
  fs: DetectFs,
  platform: Platform = process.platform,
  path: PathModule = nodePath,
  opts: DetectOptions = {},
): Promise<DetectedGroup[]> {
  const join = path.join;
  const groups: DetectedGroup[] = [];
  const rootPkg = parseJsonObject(await fs.readText(join(root, 'package.json')));
  const pm = await detectPackageManager(root, rootPkg, fs, path);

  const scripts = scriptsOf(rootPkg);
  if (scripts.length > 0) {
    groups.push({
      id: 'package:.',
      kind: 'package',
      label: 'package.json',
      runner: pm,
      commands: scripts.map(([name, body]) => ({
        key: `package:.:${name}`,
        name,
        command: scriptCommand(pm, name),
        detail: body,
      })),
    });
  }

  const pnpmYaml = await fs.readText(join(root, 'pnpm-workspace.yaml'));
  const globs = [...workspaceGlobsOf(rootPkg), ...(pnpmYaml ? pnpmWorkspaceGlobs(pnpmYaml) : [])];
  const dirs = globs.length > 0 ? await expandWorkspaceGlobs(root, globs, fs, path) : [];
  for (const dir of dirs.slice(0, MAX_PACKAGES)) {
    const pkg = parseJsonObject(await fs.readText(join(root, dir, 'package.json')));
    const own = scriptsOf(pkg);
    if (own.length === 0) continue;
    const runner = packageRunner(pm, {
      dir,
      name: typeof pkg?.name === 'string' && pkg.name ? pkg.name : undefined,
    });
    groups.push({
      id: `package:${dir}`,
      kind: 'package',
      label: dir,
      runner,
      commands: own.map(([name, body]) => ({
        key: `package:${dir}:${name}`,
        name,
        command: scriptCommand(runner, name),
        detail: body,
      })),
    });
  }

  const tasksText = await fs.readText(join(root, '.vscode', 'tasks.json'));
  const tasks = tasksText ? parseVscodeTasks(tasksText, root, pm, platform) : [];
  if (tasks.length > 0) {
    groups.push({
      id: 'vscode',
      kind: 'vscode',
      label: '.vscode/tasks.json',
      runner: '',
      commands: tasks,
    });
  }
  groups.push(...(await detectMobileCommands(root, fs, platform, path, opts)));
  return groups;
}
