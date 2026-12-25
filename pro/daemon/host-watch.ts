import { watch as fsWatch, lstatSync, readFileSync, type FSWatcher } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  CHANGE_DEBOUNCE_MS,
  capChangedPaths,
  gitDirFolders,
  isIgnoredRel,
  modeOf,
  parseMaxUserWatches,
  pollDelayMs,
  treeStrategy,
  viewDiff,
  watchBudget,
  type DirView,
  type TreeStrategy,
  type WatchMode,
} from './watch-plan';

/**
 * The watches a remote daemon keeps for its clients.
 * Pure node; the decisions
 * are watch-plan.ts's. A watch belongs to one connection and goes with it -
 * the client re-arms its watches on a new connection.
 *
 * Every change is reported relative to the watched root, debounced
 * (`CHANGE_DEBOUNCE_MS`), at most `MAX_CHANGED_PATHS` names per event.
 */
export type WatchChange = { watchId: string; paths: string[] };

export type HostWatchOptions = {
  platform?: NodeJS.Platform;
  /** The daemon's directory-watcher cap (tests use a tiny one). */
  cap?: number;
  /** `fs.inotify.max_user_watches`, or null to read it from procfs. */
  maxUserWatches?: number | null;
  /** Poll delays (tests shorten them). */
  pollDelayMs?: (sinceLastChangeMs: number) => number;
  debounceMs?: number;
  watchImpl?: typeof fsWatch;
  now?: () => number;
  log?: (message: string) => void;
  /** A watch changed mode after it was opened (native watching ran out). */
  onMode?: (owner: number, watchId: string, mode: WatchMode) => void;
};

type Watch = {
  watchId: string;
  owner: number;
  root: string;
  kind: 'tree' | 'gitdir';
  strategy: TreeStrategy;
  /** Per-directory watchers (per-dir and gitdir), by absolute folder. */
  dirs: Map<string, FSWatcher>;
  /** Each watched folder's inode: a recreated folder is a different one. */
  inodes: Map<string, number>;
  recursive: FSWatcher | null;
  /** Polling: the folders to read (the root plus the client's hints) and their last views. */
  pollDirs: Set<string>;
  views: Map<string, DirView>;
  pollTimer: NodeJS.Timeout | null;
  lastChange: number;
  pending: Set<string>;
  flushTimer: NodeJS.Timeout | null;
  closed: boolean;
};

function readMaxUserWatches(): number | null {
  try {
    return parseMaxUserWatches(readFileSync('/proc/sys/fs/inotify/max_user_watches', 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Count (and list) the directories under `root` not in the ignore set,
 * stopping one past `limit`. Symlinked folders are not followed - a link
 * back up the tree would never end.
 */
export async function walkDirs(root: string, limit: number): Promise<string[]> {
  const out: string[] = [root];
  const queue = [root];
  while (queue.length > 0 && out.length <= limit) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of entries) {
      if (!d.isDirectory() || isIgnoredRel(d.name)) continue;
      const full = join(dir, d.name);
      out.push(full);
      queue.push(full);
      if (out.length > limit) break;
    }
  }
  return out;
}

export class HostWatches {
  private readonly watches = new Map<string, Watch>();
  private readonly platform: NodeJS.Platform;
  private readonly watchImpl: typeof fsWatch;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(
    private readonly emit: (owner: number, change: WatchChange) => void,
    private readonly opts: HostWatchOptions = {},
  ) {
    this.platform = opts.platform ?? process.platform;
    this.watchImpl = opts.watchImpl ?? fsWatch;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** Directory watchers held across every watch of this daemon. */
  get dirWatchers(): number {
    let n = 0;
    for (const w of this.watches.values()) if (w.strategy === 'per-dir') n += w.dirs.size;
    return n;
  }

  modeOf(watchId: string): WatchMode | null {
    const w = this.watches.get(watchId);
    return w ? modeOf(w.strategy) : null;
  }

  async open(
    owner: number,
    args: { watchId: string; root: string; kind: 'tree' | 'gitdir' },
  ): Promise<{ mode: WatchMode }> {
    this.close(args.watchId);
    const st = await stat(args.root);
    if (!st.isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
    const w: Watch = {
      watchId: args.watchId,
      owner,
      root: args.root,
      kind: args.kind,
      strategy: 'per-dir',
      dirs: new Map(),
      inodes: new Map(),
      recursive: null,
      pollDirs: new Set([args.root]),
      views: new Map(),
      pollTimer: null,
      lastChange: this.now(),
      pending: new Set(),
      flushTimer: null,
      closed: false,
    };
    this.watches.set(args.watchId, w);
    if (args.kind === 'gitdir') {
      let remotes: string[];
      try {
        remotes = (await readdir(join(args.root, 'refs', 'remotes'), { withFileTypes: true }))
          .filter((d) => d.isDirectory())
          .map((d) => d.name);
      } catch {
        remotes = [];
      }
      for (const rel of gitDirFolders(remotes)) this.watchDir(w, join(args.root, rel));
      return { mode: 'native' };
    }
    const budget = watchBudget({
      maxUserWatches:
        this.opts.maxUserWatches !== undefined ? this.opts.maxUserWatches : readMaxUserWatches(),
      inUse: this.dirWatchers,
      cap: this.opts.cap,
    });
    if (this.platform === 'darwin' || this.platform === 'win32') {
      w.strategy = 'recursive';
      try {
        w.recursive = this.watchImpl(args.root, { recursive: true }, (_event, filename) => {
          if (filename != null) this.changed(w, filename.toString());
        });
        w.recursive.on('error', () => this.degrade(w));
      } catch {
        this.degrade(w);
      }
      return { mode: modeOf(w.strategy) };
    }
    const dirs = await walkDirs(args.root, budget);
    if (w.closed) return { mode: 'native' };
    w.strategy = treeStrategy(this.platform, dirs.length, budget);
    if (w.strategy === 'poll') {
      this.log(`watch ${args.root}: ${dirs.length}+ folders past the budget (${budget}) - polling`);
      this.startPolling(w);
      return { mode: 'poll' };
    }
    for (const dir of dirs) {
      if (!this.watchDir(w, dir)) break;
    }
    return { mode: modeOf(w.strategy) };
  }

  /** One folder's watcher; false when the kernel refused (the watch went to polling). */
  private watchDir(w: Watch, dir: string): boolean {
    if (w.closed || w.strategy === 'poll' || w.dirs.has(dir)) return w.strategy !== 'poll';
    try {
      const watcher = this.watchImpl(dir, (_event, filename) => {
        const full = filename != null ? join(dir, filename.toString()) : dir;
        this.changed(w, relative(w.root, full));
        // A watched folder that went away leaves a watcher on nothing: drop
        // it, or a folder recreated under the same name is never watched.
        void this.dropIfGone(w, full);
        if (filename == null) return;
        if (w.kind === 'tree') void this.maybeNewDir(w, full);
      });
      watcher.on('error', () => {
        // The folder went away (or the kernel dropped it): forget that watcher.
        this.dropDir(w, dir);
      });
      w.dirs.set(dir, watcher);
      try {
        w.inodes.set(dir, lstatSync(dir).ino);
      } catch {
        // Gone already: the first event drops it.
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOSPC' || code === 'EMFILE') {
        this.log(`watch ${w.root}: the kernel refused more watches (${code}) - polling`);
        this.degrade(w);
        return false;
      }
      // A folder that vanished between the walk and the watch.
      return true;
    }
  }

  /** Close and forget a folder's watcher, and those of every folder below it. */
  private dropDir(w: Watch, dir: string): void {
    for (const [path, watcher] of [...w.dirs]) {
      if (path !== dir && !path.startsWith(`${dir}/`)) continue;
      watcher.close();
      w.dirs.delete(path);
      w.inodes.delete(path);
    }
  }

  /** `path`'s watcher, when the folder is no longer there (or is another one now). */
  private async dropIfGone(w: Watch, path: string): Promise<void> {
    if (!w.dirs.has(path)) return;
    try {
      const st = await lstat(path);
      if (st.isDirectory() && st.ino === w.inodes.get(path)) return;
    } catch {
      // Gone.
    }
    this.dropDir(w, path);
  }

  /** A per-dir tree saw a new name: a new folder gets watched too (and its subfolders). */
  private async maybeNewDir(w: Watch, path: string): Promise<void> {
    if (w.closed || w.strategy !== 'per-dir') return;
    if (isIgnoredRel(relative(w.root, path))) return;
    let ino: number;
    try {
      const st = await lstat(path);
      if (!st.isDirectory()) return;
      ino = st.ino;
    } catch {
      return;
    }
    // Watched already - unless that watcher is on a deleted folder of the same
    // name (recreated): replace it.
    if (w.dirs.has(path)) {
      if (w.inodes.get(path) === ino) return;
      this.dropDir(w, path);
    }
    const budget = watchBudget({
      maxUserWatches:
        this.opts.maxUserWatches !== undefined ? this.opts.maxUserWatches : readMaxUserWatches(),
      inUse: this.dirWatchers,
      cap: this.opts.cap,
    });
    const dirs = await walkDirs(path, budget);
    if (dirs.length > budget) {
      this.degrade(w);
      return;
    }
    for (const dir of dirs) if (!this.watchDir(w, dir)) return;
  }

  /** Native watching failed or ran out: poll the open folders instead. */
  private degrade(w: Watch): void {
    if (w.closed || w.strategy === 'poll') return;
    for (const watcher of w.dirs.values()) watcher.close();
    w.dirs.clear();
    w.inodes.clear();
    w.recursive?.close();
    w.recursive = null;
    w.strategy = 'poll';
    this.emitMode(w);
    this.startPolling(w);
  }

  private emitMode(w: Watch): void {
    this.opts.onMode?.(w.owner, w.watchId, modeOf(w.strategy));
    // And a change naming the root: whatever happened while switching is re-read.
    this.changed(w, '');
  }

  private startPolling(w: Watch): void {
    if (w.closed || w.pollTimer) return;
    const tick = async (): Promise<void> => {
      w.pollTimer = null;
      if (w.closed) return;
      for (const dir of [...w.pollDirs]) {
        const view = await readView(dir);
        if (w.closed) return;
        if (!view) {
          w.views.delete(dir);
          continue;
        }
        for (const name of viewDiff(w.views.get(dir), view)) {
          const rel = relative(w.root, join(dir, name));
          this.changed(w, rel);
        }
        w.views.set(dir, view);
      }
      schedule();
    };
    const schedule = (): void => {
      if (w.closed) return;
      const delay = (this.opts.pollDelayMs ?? pollDelayMs)(this.now() - w.lastChange);
      w.pollTimer = setTimeout(() => void tick(), delay);
      w.pollTimer.unref?.();
    };
    // The first read is the baseline: it reports nothing.
    void tick();
  }

  /** The folders the explorer has open: what a polling watch reads. */
  hint(watchId: string, dirs: string[]): void {
    const w = this.watches.get(watchId);
    if (!w) return;
    const next = new Set([w.root]);
    for (const dir of dirs) {
      const rel = relative(w.root, dir);
      if (rel.startsWith('..') || isIgnoredRel(rel)) continue;
      next.add(dir);
    }
    for (const dir of [...w.views.keys()]) if (!next.has(dir)) w.views.delete(dir);
    w.pollDirs = next;
  }

  private changed(w: Watch, rel: string): void {
    if (w.closed) return;
    if (w.kind === 'tree' && isIgnoredRel(rel)) return;
    w.lastChange = this.now();
    w.pending.add(rel);
    if (w.flushTimer) return;
    w.flushTimer = setTimeout(() => {
      w.flushTimer = null;
      if (w.closed) return;
      const paths = capChangedPaths(w.pending);
      w.pending.clear();
      this.emit(w.owner, { watchId: w.watchId, paths });
    }, this.opts.debounceMs ?? CHANGE_DEBOUNCE_MS);
    w.flushTimer.unref?.();
  }

  close(watchId: string): void {
    const w = this.watches.get(watchId);
    if (!w) return;
    w.closed = true;
    this.watches.delete(watchId);
    for (const watcher of w.dirs.values()) watcher.close();
    w.dirs.clear();
    w.recursive?.close();
    if (w.pollTimer) clearTimeout(w.pollTimer);
    if (w.flushTimer) clearTimeout(w.flushTimer);
  }

  /** A connection went: its watches go with it. */
  closeOwner(owner: number): void {
    for (const w of [...this.watches.values()]) if (w.owner === owner) this.close(w.watchId);
  }

  closeAll(): void {
    for (const id of [...this.watches.keys()]) this.close(id);
  }
}

async function readView(dir: string): Promise<DirView | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const view: DirView = new Map();
  for (const d of entries) {
    if (isIgnoredRel(d.name)) continue;
    try {
      const st = await lstat(join(dir, d.name));
      view.set(d.name, `${st.isDirectory() ? 'd' : 'f'}:${st.size}:${st.mtimeMs}`);
    } catch {
      // Gone between the listing and the stat: the next poll sees it.
    }
  }
  return view;
}
