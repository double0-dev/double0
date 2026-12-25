import { z } from 'zod';
import { buildOutputOf, crossPlatform } from '../../../src/main/build-output';
import type { IgnoredEntry } from '@renderer/lib/worktrees/setup';

/**
 * New Session's "Copy from this computer" list,
 * pure: which of this computer's ignored files may be copied into a
 * new worktree on a host, what the ticks weigh against the cap, and the
 * per-project-pair memory of the ticks (user decision U3, `double0-remote-seed`,
 * machine-local). Main re-checks every rule (`git:seedFromLocal`).
 *
 * - Locked folders (`.worktree/`, `.double0/`) are never offered.
 * - Build output (`node_modules`, `.venv`, `target`, …) is disabled when this
 *   computer and the host differ in platform or arch, and offered unticked
 *   with a "build output" note when they match.
 * - Nothing is ticked the first time; a remembered tick no longer offered is
 *   dropped, never ticked silently.
 */

/** The ticked total may not pass this (the transfer cap). */
export const SEED_CAP_BYTES = 64 * 1024 * 1024;

export type SeedRow = {
  path: string;
  kind: 'file' | 'dir';
  bytes?: number;
  /** `ok` = tickable; `output` = tickable build output; `refused` = disabled. */
  state: 'ok' | 'output' | 'refused';
  /** Why a row is disabled or marked. */
  note?: string;
};

/** This computer's checkout's ignored entries as the seed list offers them. */
export function seedRows(
  entries: readonly IgnoredEntry[],
  opts: { localPlatform: string; hostPlatform: string | null | undefined; hostLabel: string },
): SeedRow[] {
  const cross = crossPlatform(opts.localPlatform, opts.hostPlatform);
  const rows: SeedRow[] = [];
  for (const e of entries) {
    if (e.locked) continue;
    const output = buildOutputOf(e.path);
    const base = {
      path: e.path,
      kind: e.kind,
      ...(e.bytes !== undefined ? { bytes: e.bytes } : {}),
    };
    if (output && cross) {
      rows.push({
        ...base,
        state: 'refused',
        note: `built for this computer's OS - run the setup command on ${opts.hostLabel}`,
      });
    } else if (output) {
      rows.push({ ...base, state: 'output', note: 'build output' });
    } else rows.push({ ...base, state: 'ok' });
  }
  return rows;
}

/** The ticked paths' total, and whether any size is still unknown. */
export function tickedBytes(
  rows: readonly SeedRow[],
  ticks: readonly string[],
): { bytes: number; unknown: boolean } {
  const set = new Set(ticks);
  let bytes = 0;
  let unknown = false;
  for (const r of rows) {
    if (!set.has(r.path)) continue;
    if (r.bytes === undefined) unknown = true;
    else bytes += r.bytes;
  }
  return { bytes, unknown };
}

/** Whether the ticks fit the cap. */
export function withinSeedCap(rows: readonly SeedRow[], ticks: readonly string[]): boolean {
  return tickedBytes(rows, ticks).bytes <= SEED_CAP_BYTES;
}

/** Only the ticks the rows still offer, in the rows' order. */
export function validTicks(rows: readonly SeedRow[], ticks: readonly string[]): string[] {
  const set = new Set(ticks);
  return rows.filter((r) => r.state !== 'refused' && set.has(r.path)).map((r) => r.path);
}

// --- the memory (`double0-remote-seed`, machine-local) --------------------------

export const REMOTE_SEED_KEY = 'double0-remote-seed';

const pairSchema = z.object({ paths: z.array(z.string()).catch([]) });
const memorySchema = z.record(
  z.string(),
  z.record(z.string(), pairSchema.catch({ paths: [] })).catch({}),
);

/** `{ [localProjectId]: { [hostProjectId]: { paths } } }`. */
export type RemoteSeedMemory = Record<string, Record<string, { paths: string[] }>>;

export function decodeRemoteSeed(raw: string | null): RemoteSeedMemory {
  try {
    const parsed = memorySchema.safeParse(JSON.parse(raw ?? ''));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** The pair's remembered ticks, or null when the pair was never used (nothing ticked then). */
export function rememberedTicks(
  memory: RemoteSeedMemory,
  localProjectId: string,
  hostProjectId: string,
): string[] | null {
  return memory[localProjectId]?.[hostProjectId]?.paths ?? null;
}

/** The pair's ticks after a launch - an empty list is remembered too. */
export function rememberTicks(
  memory: RemoteSeedMemory,
  localProjectId: string,
  hostProjectId: string,
  paths: readonly string[],
): RemoteSeedMemory {
  return {
    ...memory,
    [localProjectId]: { ...(memory[localProjectId] ?? {}), [hostProjectId]: { paths: [...paths] } },
  };
}

export function readRemoteSeed(): RemoteSeedMemory {
  try {
    return decodeRemoteSeed(window.localStorage.getItem(REMOTE_SEED_KEY));
  } catch {
    return {};
  }
}

export function writeRemoteSeed(memory: RemoteSeedMemory): void {
  try {
    window.localStorage.setItem(REMOTE_SEED_KEY, JSON.stringify(memory));
  } catch {
    // Storage unavailable: the list simply starts with nothing ticked next time.
  }
}
