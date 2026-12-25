import {
  MAX_FRAME_BYTES,
  SECRET_NAME,
  isOpId,
  isPtyId,
  isRecord,
  isStr,
  isStringRecord,
  type ProtocolExtension,
} from '../../src/main/daemon/protocol';
import type { ChatHostEvent, ChatImage, ChatLaunch } from './chat-host-api';
import { USAGE_CALLS, USAGE_CAP, USAGE_EVENTS } from './usage-protocol';
import { MAX_REQUEST_ITEM, MAX_REQUEST_LIST } from '../main/browser/agent-request';

/**
 * Pro's part of the session daemon's wire: the chat sessions'
 * ops, the chat view over a
 * terminal's own agent CLI (`cli*`), a host chat's log and binary agent
 * installs (`chats` cap) and the host's `d0 browser` relay (`browser` cap).
 * The names are the wire's, exactly as every earlier build speaks them - never
 * renamed. `PRO_PROTOCOL` is registered with the core's grammar in every
 * process that parses frames: the daemon at start (pro/daemon/index.ts), main
 * before its backends (pro/main/index.ts).
 */

/** Pro's grammar, for `registerProtocolExtension`. */
export const PRO_PROTOCOL: ProtocolExtension = {
  calls: [
    // Chat sessions: sent only to the daemon of the app's own build, which
    // knows them - an older build's daemon is never asked.
    'chatOpen',
    'chatPrompt',
    'chatCancel',
    'chatRespond',
    'chatSetMode',
    'chatSetConfig',
    'chatStop',
    'chatForget',
    'chatLive',
    'chatStopAll',
    // The chat view over a terminal's own Claude, hosted beside its terminal -
    // only by a daemon that says so in its welcome (`cli`).
    'cliOpen',
    'cliHistory',
    'cliPrompt',
    'cliCancel',
    'cliRespond',
    'cliAnswer',
    'cliSetMode',
    'cliDialogKey',
    'cliEditQueue',
    'cliRelease',
    // Caps-gated.
    'chatReadLog',
    'chatInstall',
    'browserReply',
    // The plan usage popover's host half (usage-protocol.ts).
    ...USAGE_CALLS,
  ],
  // Told to every OTHER build's daemon on attach: its chats stop and resume in
  // this build's daemon. A cast, so a daemon that predates chats ignores it.
  casts: ['chatStopAll'],
  besideChain: [
    'chatOpen',
    'chatPrompt',
    'chatCancel',
    'chatRespond',
    'chatSetMode',
    'chatSetConfig',
    'chatStop',
    'chatForget',
    'chatLive',
    'chatStopAll',
    'cliOpen',
    'cliHistory',
    'cliPrompt',
    'cliCancel',
    'cliRespond',
    'cliAnswer',
    'cliSetMode',
    'cliDialogKey',
    'cliEditQueue',
    'cliRelease',
    'chatReadLog',
    'chatInstall',
    'browserReply',
    ...USAGE_CALLS,
  ],
  capOf: {
    chatReadLog: 'chats',
    chatInstall: 'chats',
    browserReply: 'browser',
    usageList: USAGE_CAP,
    usageAsk: USAGE_CAP,
  },
  events: ['chat-chunks', 'chat-status', 'chat-reset'],
  // A host's `d0 browser` request reaches main with the host ops' events.
  // A host's usage captures, told to every client of its build.
  hostOpEvents: ['browser-request', ...USAGE_EVENTS],
};

/**
 * The caps a remote daemon of this build announces beyond the core's
 * REMOTE_CAPS: `chats` - chat agents run in it with the host's own login env
 * (`envFrom: 'host'`), `chatReadLog`, `chatInstall`; `browser` - a `d0
 * browser` socket on the host, `browser-request` events and `browserReply`;
 * `usage` - the plan usage popover's `usageList` / `usageAsk` and the `usage`
 * / `usage-gone` events (usage-protocol.ts; listed in the core's REMOTE_CAPS
 * until 2026-11-08 - the wire is unchanged); `d0` - the host's socket relays
 * every `d0` namespace (`ns` / `rest` on `browser-request`), not only the browser's.
 */
export const PRO_REMOTE_CAPS = ['chats', 'browser', USAGE_CAP, 'd0'] as const;

// --- chat ops ---------------------------------------------------------------------

const SESSION_ID = /^[0-9a-f-]{8,64}$/i;

/**
 * A chat event as frames that fit the cap: chunk batches split, and a single
 * chunk too big to send at all (the translator caps tool output, so this is
 * a backstop) replaced by a notice. A frame past MAX_FRAME_BYTES would make
 * the client drop the socket - and every terminal on it. Pure, for tests.
 */
export function fitChatEvent(
  ev: ChatHostEvent,
  maxBytes = MAX_FRAME_BYTES - 4096,
): ChatHostEvent[] {
  if (ev.type !== 'chat-chunks') return [ev];
  const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
  if (size(ev) <= maxBytes) return [ev];
  // What a frame costs besides its chunks; each chunk adds a comma.
  const budget = maxBytes - size({ ...ev, chunks: [] });
  const out: ChatHostEvent[] = [];
  let batch: typeof ev.chunks = [];
  let batchBytes = 0;
  // Each piece keeps its own offset: a view applies a terminal chat's chunks
  // by position (chat-state.ts › placeLiveChunks).
  let sent = 0;
  const flush = () => {
    if (batch.length > 0) {
      out.push(
        ev.at
          ? { ...ev, chunks: batch, at: { ...ev.at, from: ev.at.from + sent } }
          : { ...ev, chunks: batch },
      );
    }
    sent += batch.length;
    batch = [];
    batchBytes = 0;
  };
  for (const chunk of ev.chunks) {
    let c = chunk;
    let bytes = size(c) + 1;
    if (bytes > budget) {
      c = {
        type: 'CUSTOM',
        name: 'double0.notice',
        value: { severity: 'warning', title: 'Output too large to show', description: null },
        timestamp: Date.now(),
      } as typeof chunk;
      bytes = size(c) + 1;
    }
    if (batchBytes + bytes > budget) flush();
    batch.push(c);
    batchBytes += bytes;
  }
  flush();
  return out;
}

export function isChatEvent(ev: { type: string }): ev is ChatHostEvent {
  return ev.type === 'chat-chunks' || ev.type === 'chat-status' || ev.type === 'chat-reset';
}

export function chatIdArgs(args: unknown): { sessionId: string } | null {
  return isRecord(args) && isStr(args.sessionId) && SESSION_ID.test(args.sessionId)
    ? { sessionId: args.sessionId }
    : null;
}

function launchOf(v: unknown): ChatLaunch | null {
  if (!isRecord(v) || !isStr(v.command) || !v.command.trim() || !isStr(v.cwd)) return null;
  if (!isStringRecord(v.env)) return null;
  // A host launch: the env is an overlay only, the
  // daemon builds the base from its own login env.
  if (v.envFrom !== undefined && v.envFrom !== 'host') return null;
  return {
    command: v.command,
    cwd: v.cwd,
    env: v.env,
    ...(v.envFrom === 'host' ? { envFrom: 'host' as const } : {}),
  };
}

export function chatOpenArgs(args: unknown): { sessionId: string; launch: ChatLaunch } | null {
  const id = chatIdArgs(args);
  const launch = isRecord(args) ? launchOf(args.launch) : null;
  return id && launch ? { ...id, launch } : null;
}

export function chatPromptArgs(
  args: unknown,
): { sessionId: string; launch: ChatLaunch; text: string; images: ChatImage[] } | null {
  const open = chatOpenArgs(args);
  if (!open || !isRecord(args) || !isStr(args.text) || !Array.isArray(args.images)) return null;
  const images: ChatImage[] = [];
  for (const img of args.images) {
    if (!isRecord(img) || !isStr(img.mimeType) || !isStr(img.data)) return null;
    images.push({ mimeType: img.mimeType, data: img.data });
  }
  return { ...open, text: args.text, images };
}

export function chatRespondArgs(
  args: unknown,
): { sessionId: string; requestId: string; optionId: string | null } | null {
  const id = chatIdArgs(args);
  if (!id || !isRecord(args) || !isStr(args.requestId)) return null;
  if (args.optionId !== null && !isStr(args.optionId)) return null;
  return { ...id, requestId: args.requestId, optionId: args.optionId as string | null };
}

export function chatModeArgs(args: unknown): { sessionId: string; modeId: string } | null {
  const id = chatIdArgs(args);
  return id && isRecord(args) && isStr(args.modeId) && args.modeId
    ? { ...id, modeId: args.modeId }
    : null;
}

export function chatConfigArgs(
  args: unknown,
): { sessionId: string; configId: string; value: string | boolean } | null {
  const id = chatIdArgs(args);
  if (!id || !isRecord(args) || !isStr(args.configId) || !args.configId) return null;
  if (!isStr(args.value) && typeof args.value !== 'boolean') return null;
  return { ...id, configId: args.configId, value: args.value };
}

// --- CLI chat ops (the chat view over a terminal's Claude) -----------------------------

export function cliIdArgs(args: unknown): { ptyId: string } | null {
  return isRecord(args) && isStr(args.ptyId) && args.ptyId && args.ptyId.length <= 200
    ? { ptyId: args.ptyId }
    : null;
}

export function cliViewerArgs(args: unknown): { ptyId: string; viewer: string } | null {
  const id = cliIdArgs(args);
  return id && isRecord(args) && isStr(args.viewer) && args.viewer.length <= 100
    ? { ...id, viewer: args.viewer }
    : null;
}

export function cliHistoryArgs(
  args: unknown,
): { ptyId: string; from: number; to: number; epoch?: string } | null {
  const id = cliIdArgs(args);
  if (!id || !isRecord(args)) return null;
  const { from, to, epoch } = args;
  if (epoch !== undefined && !(isStr(epoch) && epoch.length <= 64)) return null;
  return Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    0 <= (from as number) &&
    (from as number) <= (to as number)
    ? { ...id, from: from as number, to: to as number, ...(epoch !== undefined ? { epoch } : {}) }
    : null;
}

export function cliPromptArgs(
  args: unknown,
): { ptyId: string; text: string; images: ChatImage[] } | null {
  const id = cliIdArgs(args);
  if (!id || !isRecord(args) || !isStr(args.text) || !Array.isArray(args.images)) return null;
  const images: ChatImage[] = [];
  for (const img of args.images) {
    if (!isRecord(img) || !isStr(img.mimeType) || !isStr(img.data)) return null;
    images.push({ mimeType: img.mimeType, data: img.data });
  }
  return { ...id, text: args.text, images };
}

export function cliRespondArgs(
  args: unknown,
): { ptyId: string; requestId: string; optionId: string | null } | null {
  const id = cliIdArgs(args);
  if (!id || !isRecord(args) || !isStr(args.requestId)) return null;
  if (args.optionId !== null && !isStr(args.optionId)) return null;
  return { ...id, requestId: args.requestId, optionId: args.optionId as string | null };
}

export function cliAnswerArgs(
  args: unknown,
): { ptyId: string; requestId: string; answers: Record<string, string> } | null {
  const id = cliIdArgs(args);
  if (!id || !isRecord(args) || !isStr(args.requestId) || !isRecord(args.answers)) return null;
  const answers: Record<string, string> = {};
  for (const [k, v] of Object.entries(args.answers)) {
    if (!isStr(v)) return null;
    answers[k] = v;
  }
  return { ...id, requestId: args.requestId, answers };
}

/** A dialog key's id (`choice:2`, `enter`, `ctrl+a`, `char:s`) - the host checks it against the screen. */
export function cliDialogKeyArgs(args: unknown): { ptyId: string; keyId: string } | null {
  const id = cliIdArgs(args);
  return id && isRecord(args) && isStr(args.keyId) && args.keyId.length <= 32
    ? { ...id, keyId: args.keyId }
    : null;
}

export function cliModeArgs(args: unknown): { ptyId: string; modeId: string } | null {
  const id = cliIdArgs(args);
  return id && isRecord(args) && isStr(args.modeId) ? { ...id, modeId: args.modeId } : null;
}

// --- Chats and `d0 browser` on a host ------

/** A chat log page: at least this, at most that, this by default. */
export const CHAT_LOG_PAGE_MIN = 64 * 1024;
export const CHAT_LOG_PAGE_MAX = 4 * 1024 * 1024;
export const CHAT_LOG_PAGE_DEFAULT = 2 * 1024 * 1024;

export type ChatReadLogArgs = { sessionId: string; offset: number; maxBytes: number };
/**
 * One page of a host chat's `chunks.jsonl`: whole lines from `offset`, `next`
 * the byte offset after the last one (null at the end), `size` the file's
 * size at the read.
 */
export type ChatReadLogResult = { chunks: unknown[]; next: number | null; size: number };

/** `chatReadLog { sessionId, offset, maxBytes? }`: maxBytes clamped to 64 KiB..4 MiB. */
export function chatReadLogArgs(args: unknown): ChatReadLogArgs | null {
  const id = chatIdArgs(args);
  if (!id || !isRecord(args)) return null;
  if (!Number.isSafeInteger(args.offset) || (args.offset as number) < 0) return null;
  let maxBytes = CHAT_LOG_PAGE_DEFAULT;
  if (args.maxBytes !== undefined) {
    if (!Number.isSafeInteger(args.maxBytes)) return null;
    maxBytes = Math.min(CHAT_LOG_PAGE_MAX, Math.max(CHAT_LOG_PAGE_MIN, args.maxBytes as number));
  }
  return { ...id, offset: args.offset as number, maxBytes };
}

/** The registry's agent id grammar (registry-model.ts › ID). */
const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** An agent version as a folder name (registry.ts › binDir). */
const AGENT_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type ChatInstallArgs = {
  agentId: string;
  version: string;
  /** The archive, sent with `transferPut` first. */
  transferId: string;
  /** How it unpacks; `raw` = the download IS the executable (the laptop's rule). */
  archive: 'zip' | 'tar' | 'raw';
  sha256: string | null;
  /** The registry's binary target for the host's platform. */
  cmd: string;
  args: string[];
  env: Record<string, string>;
};
export type ChatInstallResult = { command: string } | { error: string };

/**
 * `chatInstall`: the registry's id and version grammar, `cmd` a relative path
 * with no `..` (the install folder must stay under `~/.double0/agents/bin`),
 * a hex sha256 or null, env names only.
 */
export function chatInstallArgs(args: unknown): ChatInstallArgs | null {
  if (!isRecord(args)) return null;
  const { agentId, version, transferId, archive, sha256, cmd } = args;
  if (!isStr(agentId) || !AGENT_ID.test(agentId)) return null;
  if (!isStr(version) || !AGENT_VERSION.test(version)) return null;
  if (!isOpId(transferId)) return null;
  if (archive !== 'zip' && archive !== 'tar' && archive !== 'raw') return null;
  if (sha256 !== null && !(isStr(sha256) && /^[0-9a-f]{64}$/.test(sha256))) return null;
  if (!isStr(cmd) || !cmd || cmd.length > 512 || cmd.includes('\0')) return null;
  if (cmd.startsWith('/') || cmd.split(/[\\/]/).includes('..')) return null;
  if (!Array.isArray(args.args) || !args.args.every(isStr) || args.args.length > 64) return null;
  const env: Record<string, string> = {};
  if (args.env !== undefined) {
    if (!isStringRecord(args.env)) return null;
    for (const [k, v] of Object.entries(args.env)) {
      if (!ENV_NAME.test(k) || SECRET_NAME.test(k)) return null;
      env[k] = v;
    }
  }
  return {
    agentId,
    version,
    transferId,
    archive,
    sha256: sha256 as string | null,
    cmd,
    args: args.args,
    env,
  };
}

/**
 * One `d0` request, as the CLI sends it (agent-request.ts). The wire name
 * stays the browser's: `ns` absent = `browser`, so
 * an older laptop app reads a newer host's request as before, and `rest` is
 * the argv after a literal `--`.
 */
export type BrowserRequest = {
  v: 1;
  cmd: string;
  args: string[];
  flags: Record<string, string | boolean>;
  ns?: string;
  rest?: string[];
};
export type BrowserResponse = { code: 0 | 1 | 2 | 3; out?: string; err?: string };
export type BrowserRequestEvent = {
  type: 'browser-request';
  /** Daemon-chosen uuid. */
  reqId: string;
  /** Verified on the host (its own key). */
  ptyId: string;
  request: BrowserRequest;
};
export type BrowserReplyArgs = {
  reqId: string;
  response: BrowserResponse;
  /** A screenshot: PNG bytes sent with `transferPut` first, written by the daemon. */
  file?: { transferId: string; name: string; sessionId: string };
};
export type BrowserReplyResult =
  { ok: true; path?: string } | { ok: false; error: 'answered' | 'unknown' };

/** `out` / `err` of a relayed answer. */
export const MAX_BROWSER_TEXT = 1024 * 1024;
const REQ_ID = /^[0-9a-f-]{8,64}$/i;
const SHOT_NAME = /^[\w.-]{1,80}$/;
/** The CLI request's own bounds (agent-request.ts), shared so both guards agree. */
const MAX_REQUEST_ARGS = MAX_REQUEST_LIST;
/** A `d0` namespace name (agent-request.ts). */
const REQUEST_NS = /^[a-z][a-z-]{0,31}$/;

/** A request's fields, bounded (the host already parsed it - main re-checks). */
export function browserRequestOf(v: unknown): BrowserRequest | null {
  if (!isRecord(v) || v.v !== 1 || !isStr(v.cmd) || !v.cmd || v.cmd.length > 64) return null;
  if (!Array.isArray(v.args) || v.args.length > MAX_REQUEST_ARGS || !v.args.every(isStr))
    return null;
  if (v.args.some((a) => (a as string).length > MAX_REQUEST_ITEM)) return null;
  const flags: Record<string, string | boolean> = {};
  if (v.flags !== undefined) {
    if (!isRecord(v.flags)) return null;
    for (const [k, f] of Object.entries(v.flags)) {
      if (k.length > 64) return null;
      if (typeof f === 'string' || typeof f === 'boolean') flags[k] = f;
      else return null;
    }
  }
  const out: BrowserRequest = { v: 1, cmd: v.cmd, args: v.args as string[], flags };
  if (v.ns !== undefined) {
    if (!isStr(v.ns) || !REQUEST_NS.test(v.ns)) return null;
    if (v.ns !== 'browser') out.ns = v.ns;
  }
  if (v.rest !== undefined) {
    if (!Array.isArray(v.rest) || v.rest.length > MAX_REQUEST_ARGS || !v.rest.every(isStr))
      return null;
    if (v.rest.some((a) => (a as string).length > MAX_REQUEST_ITEM)) return null;
    out.rest = v.rest as string[];
  }
  return out;
}

/** A host's `browser-request` event, checked before main acts on it. */
export function browserRequestEventOf(ev: unknown): BrowserRequestEvent | null {
  if (!isRecord(ev) || ev.type !== 'browser-request') return null;
  if (!isStr(ev.reqId) || !REQ_ID.test(ev.reqId) || !isPtyId(ev.ptyId)) return null;
  const request = browserRequestOf(ev.request);
  return request ? { type: 'browser-request', reqId: ev.reqId, ptyId: ev.ptyId, request } : null;
}

/** `browserReply { reqId, response, file? }`: texts ≤ 1 MiB, a plain file name. */
export function browserReplyArgs(args: unknown): BrowserReplyArgs | null {
  if (!isRecord(args) || !isStr(args.reqId) || !REQ_ID.test(args.reqId)) return null;
  const r = args.response;
  if (!isRecord(r) || (r.code !== 0 && r.code !== 1 && r.code !== 2 && r.code !== 3)) return null;
  for (const k of ['out', 'err'] as const) {
    if (r[k] !== undefined && !(isStr(r[k]) && (r[k] as string).length <= MAX_BROWSER_TEXT))
      return null;
  }
  const response: BrowserResponse = {
    code: r.code,
    ...(isStr(r.out) ? { out: r.out } : {}),
    ...(isStr(r.err) ? { err: r.err } : {}),
  };
  let file: BrowserReplyArgs['file'];
  if (args.file !== undefined) {
    const f = args.file;
    if (!isRecord(f) || !isOpId(f.transferId) || !isStr(f.name) || !SHOT_NAME.test(f.name))
      return null;
    if (f.name.startsWith('.') || !isStr(f.sessionId) || !SESSION_ID.test(f.sessionId)) return null;
    file = { transferId: f.transferId, name: f.name, sessionId: f.sessionId };
  }
  return { reqId: args.reqId, response, ...(file ? { file } : {}) };
}
