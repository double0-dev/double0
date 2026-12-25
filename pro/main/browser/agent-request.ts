/**
 * One `d0` request line as the CLI sends it (pro/main/d0/d0-cli.ts): the
 * terminal's token, the namespace, the command, its arguments and flags, and
 * the argv after a literal `--`. Pure - parsed the same way by main's socket
 * (pro/main/d0/d0-server.ts) and by a remote host's (daemon/host-browser.ts), which never imports Electron.
 *
 * The wire stays v1: no
 * `ns` = `browser`, so a client written by an earlier build still works.
 */

/** Longest request line read (a fill text included). */
export const MAX_REQUEST = 256 * 1024;

/** A namespace name: what `d0 <ns>` may say. */
const NS = /^[a-z][a-z-]{0,31}$/;
/**
 * At most this many `args` and this many `rest` elements, each at most
 * MAX_REQUEST_ITEM long - the same bounds the host relay's guard applies
 * (daemon/pro-protocol.ts › browserRequestOf): a request this side takes is
 * one a host may relay, and the other way round (review 2026-11-25: a host
 * relayed 65 `rest` elements, main's guard dropped the event, and the CLI
 * waited 50 s for "timed out").
 */
export const MAX_REQUEST_LIST = 64;
export const MAX_REQUEST_ITEM = 256 * 1024;

export type AgentRequest = {
  cmd: string;
  args: string[];
  flags: Record<string, string | boolean>;
  /** The namespace; absent = `browser` (a client from before namespaces). */
  ns?: string;
  /** The argv after `--`, never parsed as flags. */
  rest?: string[];
};

export function parseRequest(line: string): (AgentRequest & { token: unknown }) | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const r = raw as {
    v?: unknown;
    token?: unknown;
    cmd?: unknown;
    args?: unknown;
    flags?: unknown;
    ns?: unknown;
    rest?: unknown;
  };
  if (r?.v !== 1 || typeof r.cmd !== 'string') return null;
  if (r.ns !== undefined && (typeof r.ns !== 'string' || !NS.test(r.ns))) return null;
  const args = Array.isArray(r.args)
    ? r.args.filter((a): a is string => typeof a === 'string')
    : [];
  if (args.length > MAX_REQUEST_LIST) return null;
  const flags: Record<string, string | boolean> = {};
  if (r.flags && typeof r.flags === 'object')
    for (const [k, v] of Object.entries(r.flags))
      if (typeof v === 'string' || typeof v === 'boolean') flags[k] = v;
  const out: AgentRequest & { token: unknown } = { token: r.token, cmd: r.cmd, args, flags };
  if (typeof r.ns === 'string' && r.ns !== 'browser') out.ns = r.ns;
  if (Array.isArray(r.rest)) {
    const rest = r.rest.filter((a): a is string => typeof a === 'string');
    if (rest.length > MAX_REQUEST_LIST) return null;
    out.rest = rest;
  }
  return out;
}

/** The namespace a request names (`browser` when it names none). */
export function namespaceOfRequest(req: Pick<AgentRequest, 'ns'>): string {
  return req.ns ?? 'browser';
}
