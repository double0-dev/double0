/**
 * Signing an agent CLI in on a host.
 * Import-free: the renderer loads it too (Settings › Hosts, the sign-in
 * dialog), as it does ssh-target.ts.
 *
 * Every CLI keeps its credentials on the host, made there by its own login
 * command - double0 runs that command in a terminal on the host, offers the
 * sign-in page it prints, and (for a login whose browser comes back to
 * `localhost:<port>`) forwards that port from this computer for the length of
 * the sign-in. Nothing of this computer's logins travels.
 *
 * Two rules the table enforces, because anything running as the user on the
 * host can print into that terminal:
 * - a page opens only on one of the agent's own `origins`;
 * - a forward opens only for a port in the agent's `callbackPorts`, read off
 *   the page's `redirect_uri` - never a port taken from other printed text.
 */

import {
  SIGN_IN_AGENTS,
  type SignInAgent,
  type SignInAgentId,
} from '../../../src/main/agent-table';

export {
  SIGN_IN_AGENTS,
  type SignInAgent,
  type SignInAgentId,
} from '../../../src/main/agent-table';

/**
 * What a host agent terminal starts with: an agent's login, or `shell` - a
 * plain host terminal ("Open a terminal…", where CLIs are installed), no page
 * button until a login is run in it from the dialog.
 */
export type SignInKind = SignInAgentId | 'shell';
export type AgentAction = 'login' | 'install';

export function signInAgent(id: string): SignInAgent | null {
  return SIGN_IN_AGENTS.find((a) => a.id === id) ?? null;
}

const KINDS = new Set<string>([...SIGN_IN_AGENTS.map((a) => a.id), 'shell']);

/**
 * In front of every agent command double0 types: the installers' folders, so
 * a login typed in the terminal that just ran the install finds the binary
 * (that shell read its PATH before the folder existed). POSIX `VAR=x cmd`,
 * which fish (3.1+) reads too.
 */
export const AGENT_PATH = 'PATH="$PATH:$HOME/.local/bin:$HOME/.opencode/bin"';

/** The line double0 types for `action` of `agent` - the table's, never a caller's. */
export function agentCommand(agent: SignInAgentId, action: AgentAction): string | null {
  const a = signInAgent(agent);
  if (!a) return null;
  return action === 'install' ? a.install : `${AGENT_PATH} ${a.login}`;
}

/** The agent and action a terminal kind starts with; null for a plain shell. */
export function kindAction(kind: SignInKind): { agent: SignInAgentId; action: AgentAction } | null {
  if (kind === 'shell') return null;
  const agent = signInAgent(kind);
  return agent ? { agent: agent.id, action: 'login' } : null;
}

// The host id rule of hosts-ipc.ts › isHostId.
const SIGN_IN_PTY_RE = /^host-signin:([A-Za-z0-9][A-Za-z0-9-]{0,63}):([a-z-]+):([0-9a-f]{8})$/;

/**
 * The sign-in terminal's pty id. It names its host - the terminal has no
 * project folder to resolve one from - and never looks like a session's id.
 */
export function signInPtyId(hostId: string, kind: SignInKind, nonce: string): string {
  return `host-signin:${hostId}:${kind}:${nonce}`;
}

export function parseSignInPtyId(id: string): { hostId: string; kind: SignInKind } | null {
  const m = SIGN_IN_PTY_RE.exec(id);
  if (!m || !KINDS.has(m[2])) return null;
  return { hostId: m[1], kind: m[2] as SignInKind };
}

/** What a sign-in terminal runs first, by its kind; none for a plain `shell`. */
export function signInCommand(kind: SignInKind): string | null {
  const start = kindAction(kind);
  return start ? agentCommand(start.agent, start.action) : null;
}

export type AgentAuth =
  | { state: 'missing' }
  | { state: 'signed-in'; detail?: string }
  | { state: 'signed-out' }
  | { state: 'unknown'; detail?: string };

export type AgentAuthRow = {
  id: SignInAgentId;
  label: string;
  account: string | null;
  auth: AgentAuth;
};

type RunResult = { code: number; stdout: string; stderr: string };

// eslint-disable-next-line no-control-regex -- the escapes are what it strips
const ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/** One CLI's status output read as signed in / out; anything else is unknown. */
export function parseAgentAuth(id: SignInAgentId, r: RunResult): AgentAuth {
  switch (id) {
    case 'claude': {
      // `auth status --json`: `loggedIn`, plus `email` and `authMethod` when in.
      let parsed: unknown;
      try {
        parsed = JSON.parse(r.stdout);
      } catch {
        return { state: 'unknown' };
      }
      if (!parsed || typeof parsed !== 'object') return { state: 'unknown' };
      const o = parsed as Record<string, unknown>;
      if (o.loggedIn === false) return { state: 'signed-out' };
      if (o.loggedIn !== true) return { state: 'unknown' };
      const detail =
        typeof o.email === 'string' && o.email
          ? o.email
          : typeof o.authMethod === 'string' && o.authMethod !== 'none'
            ? o.authMethod
            : undefined;
      return detail ? { state: 'signed-in', detail } : { state: 'signed-in' };
    }
    case 'codex': {
      // Read off 0.166.0: "Logged in using ChatGPT", "API key configured -
      // sk-…" (exit 0), "Logged in using Amazon Bedrock …" / "… personal
      // access token" / "… workload identity", "Not logged in" (exit 1). The
      // key's tail stays out.
      const text = stripAnsi(`${r.stdout}\n${r.stderr}`);
      if (/not logged in/i.test(text)) return { state: 'signed-out' };
      if (r.code !== 0 || !/logged in using|api key configured/i.test(text)) {
        return { state: 'unknown' };
      }
      if (/chatgpt/i.test(text)) return { state: 'signed-in', detail: 'ChatGPT' };
      if (/bedrock/i.test(text)) return { state: 'signed-in', detail: 'Amazon Bedrock' };
      if (/api key/i.test(text)) return { state: 'signed-in', detail: 'API key' };
      return { state: 'signed-in' };
    }
    case 'opencode': {
      // `auth list`: a "Credentials" section of `●  <Provider> <type>` rows
      // closed by `└  N credentials`, then an "Environment" section.
      const text = stripAnsi(r.stdout);
      const start = text.indexOf('Credentials');
      if (start < 0) return { state: 'unknown' };
      const section = text.slice(start);
      const count = /└\s+(\d+)\s+credentials?/.exec(section);
      if (!count) return { state: 'unknown' };
      if (Number(count[1]) === 0) return { state: 'signed-out' };
      const body = section.slice(0, count.index);
      const providers = [...body.matchAll(/●\s+(.+?)\s+(?:oauth|api|wellknown)\s*$/gm)].map(
        (m) => m[1],
      );
      return providers.length > 0
        ? { state: 'signed-in', detail: providers.join(', ') }
        : { state: 'signed-in' };
    }
    case 'cursor-agent':
      return { state: 'unknown' };
  }
}

/** What reading a host's agents needs: `HostRuntime`'s own `which` / `exec`. */
export type AuthRuntime = {
  which: (bin: string) => Promise<string | null>;
  exec: (
    file: string,
    args: string[],
    opts?: { cwd?: string; timeoutMs?: number; maxStdout?: number; maxStderr?: number },
  ) => Promise<RunResult>;
};

const STATUS_TIMEOUT_MS = 15_000;

/** The first of `bins` (from `home`) that is an executable file there, or null. */
async function inHome(
  runtime: AuthRuntime,
  home: string,
  bins: readonly string[],
): Promise<string | null> {
  if (bins.length === 0) return null;
  const paths = bins.map((b) => `${home.replace(/\/+$/, '')}/${b}`);
  try {
    const r = await runtime.exec(
      'sh',
      [
        '-c',
        'for f in "$@"; do if [ -f "$f" ] && [ -x "$f" ]; then printf %s "$f"; exit 0; fi; done; exit 1',
        'sh',
        ...paths,
      ],
      { cwd: home, timeoutMs: STATUS_TIMEOUT_MS, maxStdout: 4096, maxStderr: 1024 },
    );
    return r.code === 0 && paths.includes(r.stdout) ? r.stdout : null;
  } catch {
    return null;
  }
}

/**
 * Every known CLI's sign-in state on a host, read there with the host's own
 * env and PATH, in `home` (a remote run needs a folder - without one every
 * check was refused, found live). A check that fails or times out reads
 * unknown - never signed out (a false "not signed in" teaches the user to
 * ignore it).
 */
export async function readAgentAuth(runtime: AuthRuntime, home: string): Promise<AgentAuthRow[]> {
  return Promise.all(
    SIGN_IN_AGENTS.map(async (agent): Promise<AgentAuthRow> => {
      const row = { id: agent.id, label: agent.label, account: agent.account };
      const path =
        (await runtime.which(agent.bin).catch(() => null)) ??
        (await inHome(runtime, home, agent.homeBins));
      if (!path) return { ...row, auth: { state: 'missing' } };
      if (!agent.status) return { ...row, auth: { state: 'unknown' } };
      try {
        const r = await runtime.exec(path, [...agent.status], {
          cwd: home,
          timeoutMs: STATUS_TIMEOUT_MS,
          maxStdout: 64 * 1024,
          maxStderr: 16 * 1024,
        });
        return { ...row, auth: parseAgentAuth(agent.id, r) };
      } catch {
        return { ...row, auth: { state: 'unknown' } };
      }
    }),
  );
}

// eslint-disable-next-line no-control-regex -- control bytes end a URL
const URL_RE = /https:\/\/[^\s"'<>`\\\x00-\x1f]+/g;

/**
 * The https URLs in a piece of terminal output, oldest first (escapes
 * stripped first - an OSC 8 link prints its target twice, once inside the
 * escape).
 */
export function urlsIn(text: string): string[] {
  return [...stripAnsi(text).matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:)\]]+$/, ''));
}

export type VettedSignInUrl = { url: string; origin: string; callbackPort: number | null };

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A URL a sign-in terminal printed, if it may be opened for `kind`: https,
 * no credentials, on one of the agent's origins. A `redirect_uri` back to
 * `localhost` must name one of its callback ports (that port is forwarded);
 * a loopback redirect to any other port is refused - the browser would land
 * on whatever listens on THIS computer's port.
 */
export function vetSignInUrl(kind: SignInKind, raw: string): VettedSignInUrl | null {
  const agent = kind === 'shell' ? null : signInAgent(kind);
  if (!agent || raw.length > 8192) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (!agent.origins.includes(u.origin)) return null;
  let callbackPort: number | null = null;
  const redirect = u.searchParams.get('redirect_uri');
  if (redirect) {
    let r: URL | null;
    try {
      r = new URL(redirect);
    } catch {
      r = null;
    }
    if (r && LOOPBACK.has(r.hostname)) {
      const port = Number(r.port);
      if (r.protocol !== 'http:' || !agent.callbackPorts.includes(port)) return null;
      callbackPort = port;
    }
  }
  return { url: u.toString(), origin: u.origin, callbackPort };
}

/** The newest URL in `text` that `kind` may open, or null. */
export function latestSignInUrl(kind: SignInKind, text: string): VettedSignInUrl | null {
  const urls = urlsIn(text);
  for (let i = urls.length - 1; i >= 0; i--) {
    const vetted = vetSignInUrl(kind, urls[i]);
    if (vetted) return vetted;
  }
  return null;
}
