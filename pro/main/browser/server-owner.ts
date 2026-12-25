import { execFile } from 'node:child_process';
import type { OwnerVerdict } from './server-check';

/**
 * Whose program listens on a local port (server-check.ts): a terminal that
 * only NAMED a running server (an agent quoting `http://localhost:5173`
 * while the dev server runs in another tab) must not offer it as its own.
 *
 * macOS and Linux only: the listener's pid from `lsof` / `ss`, its ancestry
 * from one `ps`, walked up to a terminal's shell. Anything this cannot see -
 * Windows, a missing tool, a listener of another user or a container's proxy
 * (Docker publishes ports from its own daemon, not from the terminal that
 * ran `docker compose up`) - counts as fine: only a listener found inside
 * ANOTHER terminal's process tree hides the chip.
 */

const EXEC_TIMEOUT_MS = 3000;

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      // lsof exits 1 when nothing matched, with empty output: still an answer.
      if (err && !(typeof out === 'string' && (err as { code?: unknown }).code === 1)) {
        resolve(null);
        return;
      }
      resolve(typeof out === 'string' ? out : null);
    });
  });
}

/** `lsof -t` output: one pid per line. */
export function parseLsofPids(out: string): number[] {
  return uniquePids(out.split('\n').map((l) => Number(l.trim())));
}

/** `ss -Hltnp` output: every `pid=<n>` in its `users:((…))` column. */
export function parseSsPids(out: string): number[] {
  return uniquePids([...out.matchAll(/\bpid=(\d+)/g)].map((m) => Number(m[1])));
}

/** `ps -A -o pid=,ppid=` output → child pid → parent pid. */
export function parsePsParents(out: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) parents.set(Number(m[1]), Number(m[2]));
  }
  return parents;
}

function uniquePids(pids: number[]): number[] {
  return [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
}

/** The pids listening on TCP `port` on this machine; null when it cannot tell. */
export async function listenerPids(
  port: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number[] | null> {
  if (platform === 'linux') {
    const ss = await run('ss', ['-Hltnp', `sport = :${port}`]);
    if (ss !== null) return parseSsPids(ss);
  }
  if (platform !== 'darwin' && platform !== 'linux') return null;
  const lsof = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
  return lsof === null ? null : parseLsofPids(lsof);
}

/** Every process's parent; null when `ps` cannot be read. */
export async function processParents(
  platform: NodeJS.Platform = process.platform,
): Promise<Map<number, number> | null> {
  if (platform !== 'darwin' && platform !== 'linux') return null;
  const out = await run('ps', ['-A', '-o', 'pid=,ppid=']);
  return out === null ? null : parsePsParents(out);
}

/**
 * The verdict for terminal `self` over a port's listeners: `other` only when
 * every listener descends from another terminal's shell (and none from
 * `self`'s). `shells` maps terminal id → shell pid, this machine's only.
 */
export function listenerVerdict(
  self: string,
  listeners: readonly number[] | null,
  parents: ReadonlyMap<number, number> | null,
  shells: ReadonlyMap<string, number>,
): OwnerVerdict {
  if (!listeners || listeners.length === 0 || !parents) return 'ok';
  const terminalOfShell = new Map<number, string>();
  for (const [id, pid] of shells) terminalOfShell.set(pid, id);
  for (const pid of listeners) {
    const owner = terminalOf(pid, parents, terminalOfShell);
    if (owner === null || owner === self) return 'ok';
  }
  return 'other';
}

function terminalOf(
  pid: number,
  parents: ReadonlyMap<number, number>,
  terminalOfShell: ReadonlyMap<number, string>,
): string | null {
  const seen = new Set<number>();
  for (let p: number | undefined = pid; p !== undefined && p > 1 && !seen.has(p);) {
    const id = terminalOfShell.get(p);
    if (id !== undefined) return id;
    seen.add(p);
    p = parents.get(p);
  }
  return null;
}
