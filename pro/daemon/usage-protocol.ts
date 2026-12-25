import { isHostPath, isPtyId, isRecord, isStr } from '../../src/main/daemon/protocol';
import type { UsageCapture, UsageWindow } from '../main/usage/agent-usage-model';

/**
 * The plan usage popover's part of a remote daemon's wire
 * (moved out of the core's protocol with the popover, 2026-11-08):
 * `usageList` / `usageAsk` beside the chain under the `usage` cap, and the
 * `usage` / `usage-gone` events every client of the daemon's own build hears
 * with the host ops' events. The names are the wire's, exactly as every
 * earlier build speaks them - never renamed. Registered through PRO_PROTOCOL
 * (pro-protocol.ts).
 */

/** The calls (`ProtocolExtension.calls` / `besideChain`). */
export const USAGE_CALLS = ['usageList', 'usageAsk'] as const;
/** The capability a remote daemon announces when it answers them. */
export const USAGE_CAP = 'usage';
/** The events, routed with the host ops' (`ProtocolExtension.hostOpEvents`). */
export const USAGE_EVENTS = ['usage', 'usage-gone'] as const;

/**
 * A pty's usage capture changed in a way that is news -
 * sent to every client of the daemon's own build, not just one asker.
 */
export type UsageEvent = { type: 'usage'; ptyId: string; capture: UsageCapture; mtimeMs: number };
/** A pty's capture is gone (its agent ended, its shell exited, a dead Codex pid). */
export type UsageGoneEvent = { type: 'usage-gone'; ptyId: string };

export type UsageCaptureEntry = { ptyId: string; capture: UsageCapture; mtimeMs: number };
export type UsageListResult = { captures: UsageCaptureEntry[] };
export type UsageAskArgs = {
  provider: 'claude' | 'codex';
  /** The account's config dir on the host (absolute). */
  dir: string;
  /** Whether the agent ran with CLAUDE_CONFIG_DIR / CODEX_HOME set (agent-usage-model.ts). */
  explicitDir: boolean;
  force: boolean;
};
/**
 * What the host's CLI said about one account. `error` beside `ok: true` is a
 * rate-limit read that failed after the account was read (Codex); `notFound`
 * = the CLI is not on the host's login PATH (main names the host).
 */
export type UsageAskResult =
  | {
      ok: true;
      email: string | null;
      plan: string | null;
      windows?: UsageWindow[];
      error?: string;
    }
  | { ok: false; error: string; notFound?: boolean };

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * `usageAsk { provider, dir, explicitDir, force? }`: one of the two CLIs, an
 * absolute host folder (the daemon then checks it is under its home or named
 * by a live capture - a client cannot point a CLI at any folder).
 */
export function usageAskArgs(args: unknown): UsageAskArgs | null {
  if (!isRecord(args)) return null;
  if (args.provider !== 'claude' && args.provider !== 'codex') return null;
  if (!isHostPath(args.dir) || typeof args.explicitDir !== 'boolean') return null;
  if (args.force !== undefined && typeof args.force !== 'boolean') return null;
  return {
    provider: args.provider,
    dir: args.dir,
    explicitDir: args.explicitDir,
    force: args.force === true,
  };
}

/** A capture as it crosses the wire - every field checked before main files it under an account. */
export function usageCaptureOf(v: unknown): UsageCapture | null {
  if (!isRecord(v)) return null;
  if (v.provider !== 'claude' && v.provider !== 'codex') return null;
  if (!isStr(v.dirEnv) || v.dirEnv.length > 4096 || v.dirEnv.includes('\0')) return null;
  if (!isStr(v.cwd) || v.cwd.length > 4096) return null;
  const pid = v.pid === null || v.pid === undefined ? null : v.pid;
  if (pid !== null && !(Number.isSafeInteger(pid) && (pid as number) > 0)) return null;
  return {
    provider: v.provider,
    dirEnv: v.dirEnv,
    cwd: v.cwd,
    status: v.status ?? null,
    pid: pid as number | null,
  };
}

/** A host's `usage` / `usage-gone` event, checked (main files it under that host's accounts). */
export function usageEventOf(ev: unknown): UsageEvent | UsageGoneEvent | null {
  if (!isRecord(ev) || !isPtyId(ev.ptyId)) return null;
  if (ev.type === 'usage-gone') return { type: 'usage-gone', ptyId: ev.ptyId };
  if (ev.type !== 'usage' || !isNum(ev.mtimeMs)) return null;
  const capture = usageCaptureOf(ev.capture);
  return capture ? { type: 'usage', ptyId: ev.ptyId, capture, mtimeMs: ev.mtimeMs } : null;
}

/** `usageList`'s answer, checked; malformed entries are dropped. */
export function usageListOf(v: unknown): UsageListResult {
  const out: UsageCaptureEntry[] = [];
  const list = isRecord(v) && Array.isArray(v.captures) ? v.captures : [];
  for (const e of list) {
    const ev = usageEventOf({ type: 'usage', ...(isRecord(e) ? e : {}) });
    if (ev?.type === 'usage')
      out.push({ ptyId: ev.ptyId, capture: ev.capture, mtimeMs: ev.mtimeMs });
  }
  return { captures: out };
}
