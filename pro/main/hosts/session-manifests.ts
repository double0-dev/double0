import type { HostFs } from '../../../src/main/host-runtime';
import { hostPathWithin } from '../../../src/main/path-within';

export { hostPathWithin } from '../../../src/main/path-within';

/**
 * The sessions a host runs, as the host itself remembers them.
 * Each laptop keeps its own
 * database - nothing syncs - so a second laptop attached to the same host
 * would see the terminals but have no session row to show them in. The
 * laptop that starts a remote session leaves a small manifest beside the
 * host's runtime (`~/.double0/sessions/<id>.json`, no secrets: what the New
 * Session dialog chose); another laptop lists the manifests whose shells are
 * live on the host and opens them under its own project on that host, with
 * the SAME session id - so its tabs adopt the same terminals
 * (`conversation:<id>`, `setup:<id>`, `commands:<id>:…`).
 *
 * Pure over an injected `HostFs`; host-manager.ts supplies the host's.
 */
export type SessionManifest = {
  v: 1;
  id: string;
  label: string;
  agent: string;
  startCommand: string | null;
  runOnNewTerminal: boolean;
  worktreePath: string | null;
  rootPath: string | null;
  /** The project folder it was started under - how another laptop finds its project. */
  projectPath: string | null;
  publishedAt: number;
  /**
   * `acp` for a chat session: another laptop's "Open
   * here" makes a chat row, and the session is live while its agent runs or
   * its log is on the host. Absent = a terminal session (v stays 1).
   */
  runtime?: 'acp';
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_TEXT = 4096;
/** A host keeps at most this many manifests listed (a folder flooded by hand reads as this many). */
export const MAX_MANIFESTS = 500;

/** `agent_sessions.agent`'s cap (lib/collections.ts) - a longer one fails the insert. */
export const MAX_AGENT = 32;
/** `agent_sessions.label`'s cap. */
export const MAX_LABEL = 64;

/** No `.` / `..` segment, no doubled slash: a path that means what it says. */
const plainPath = (p: string): boolean =>
  !p
    .split('/')
    .some(
      (seg, i, all) => seg === '.' || seg === '..' || (seg === '' && i > 0 && i < all.length - 1),
    );

/**
 * The folders a manifest names must stay inside its project folder (and the
 * session's root inside its worktree): another laptop opens the session with
 * these as its shells' folders, and one outside every remote project root
 * would resolve to THIS machine - a local shell typing the host's start
 * command (review, 2026-10-31).
 */
export function manifestFoldersConfined(m: {
  worktreePath: string | null;
  rootPath: string | null;
  projectPath: string | null;
}): boolean {
  const { worktreePath, rootPath, projectPath } = m;
  if (!projectPath) return worktreePath === null && rootPath === null;
  for (const p of [worktreePath, rootPath])
    if (p !== null && !hostPathWithin(p, projectPath)) return false;
  if (worktreePath && rootPath && !hostPathWithin(rootPath, worktreePath)) return false;
  return true;
}

/** A label with its control characters dropped (a terminal title may carry them). */
export function cleanLabel(label: string): string {
  // eslint-disable-next-line no-control-regex -- stripping controls is the point
  return label.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
}

const text = (v: unknown, max = MAX_TEXT): v is string =>
  typeof v === 'string' && v.length <= max && !v.includes('\0');
const hostPath = (v: unknown): v is string => text(v) && v.startsWith('/') && plainPath(v);
const pathOrNull = (v: unknown): string | null | undefined =>
  v === null || v === undefined ? null : hostPath(v) ? v : undefined;

/** A manifest as written by any build, or null - unknown keys are dropped, bad values refuse it. */
export function parseSessionManifest(raw: unknown): SessionManifest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.v !== 1 || typeof m.id !== 'string' || !UUID_RE.test(m.id)) return null;
  if (typeof m.label !== 'string' || !text(m.agent, MAX_AGENT) || m.agent.length === 0) return null;
  const label = cleanLabel(m.label);
  if (label.length === 0 || label.length > MAX_LABEL) return null;
  if (m.startCommand !== null && !text(m.startCommand)) return null;
  const worktreePath = pathOrNull(m.worktreePath);
  const rootPath = pathOrNull(m.rootPath);
  const projectPath = pathOrNull(m.projectPath);
  if (worktreePath === undefined || rootPath === undefined || projectPath === undefined)
    return null;
  if (typeof m.runOnNewTerminal !== 'boolean') return null;
  if (!manifestFoldersConfined({ worktreePath, rootPath, projectPath })) return null;
  const publishedAt =
    typeof m.publishedAt === 'number' && Number.isFinite(m.publishedAt) ? m.publishedAt : 0;
  if (m.runtime !== undefined && m.runtime !== null && m.runtime !== 'acp') return null;
  // A chat session has an agent command to run - never a bare shell.
  if (m.runtime === 'acp' && !(typeof m.startCommand === 'string' && m.startCommand.trim()))
    return null;
  return {
    v: 1,
    id: m.id,
    label,
    agent: m.agent,
    startCommand: m.startCommand as string | null,
    runOnNewTerminal: m.runOnNewTerminal,
    worktreePath,
    rootPath,
    projectPath,
    publishedAt,
    ...(m.runtime === 'acp' ? { runtime: 'acp' as const } : {}),
  };
}

/** Whether terminal `ptyId` belongs to session `sessionId` by its id alone. */
export function terminalOfSession(ptyId: string, sessionId: string): boolean {
  return (
    ptyId === `conversation:${sessionId}` ||
    ptyId === `setup:${sessionId}` ||
    ptyId.startsWith(`commands:${sessionId}:`)
  );
}

export function sessionsDir(root: string): string {
  return `${root.replace(/\/+$/, '')}/sessions`;
}

/** Write (or refresh) one session's manifest on the host - owner-only, atomic. */
export async function publishSessionManifest(
  fs: HostFs,
  root: string,
  manifest: SessionManifest,
): Promise<void> {
  const dir = sessionsDir(root);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const path = `${dir}/${manifest.id}.json`;
  const tmp = `${path}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(manifest), { mode: 0o600 });
  await fs.rename(tmp, path);
}

/**
 * The manifests of sessions with at least one live terminal on the host, newest
 * first. A manifest whose shells are all gone is a session that ended there -
 * nothing another laptop could join.
 */
export async function liveSessionManifests(
  fs: HostFs,
  root: string,
  liveTerminalIds: string[],
  chats: {
    /** Chat sessions whose agent runs on the host now (`chatLive`). */
    chatLive?: string[];
    /** Whether the host keeps a chat session's log (one `fsOp stat`). */
    chatLogExists?: (id: string) => Promise<boolean>;
  } = {},
): Promise<SessionManifest[]> {
  const dir = sessionsDir(root);
  let names: string[];
  try {
    names = (await fs.readdir(dir)).map(String);
  } catch {
    return [];
  }
  const out: SessionManifest[] = [];
  const ids = names
    .filter((n) => n.endsWith('.json'))
    .map((n) => n.slice(0, -'.json'.length))
    .filter((id) => UUID_RE.test(id));
  const chatLive = new Set(chats.chatLive ?? []);
  // Live ones first, THEN the cap: a folder full of ended sessions must not
  // push a running one out of the list. A chat session cannot be judged by
  // its id alone (its log is checked once its manifest says it is a chat).
  const running = (id: string): boolean =>
    liveTerminalIds.some((t) => terminalOfSession(t, id)) || chatLive.has(id);
  const live = [
    ...ids.filter(running),
    // Then the rest, for a chat session whose agent is not running but whose
    // log the host keeps - read only when the host can say.
    ...(chats.chatLogExists ? ids.filter((id) => !running(id)) : []),
  ].slice(0, MAX_MANIFESTS);
  for (const id of live) {
    const name = `${id}.json`;
    try {
      const m = parseSessionManifest(JSON.parse(await fs.readFile(`${dir}/${name}`, 'utf8')));
      if (!m || m.id !== id) continue;
      if (m.runtime === 'acp') {
        if (!chatLive.has(id) && !(await chats.chatLogExists?.(id))) continue;
      } else if (!liveTerminalIds.some((t) => terminalOfSession(t, id))) continue;
      out.push(m);
    } catch {
      // A torn or foreign file - skipped.
    }
  }
  return out.sort((a, b) => b.publishedAt - a.publishedAt);
}

/** Forget a session's manifest on the host (archived, deleted, moved away). Never throws. */
export async function removeSessionManifest(fs: HostFs, root: string, id: string): Promise<void> {
  if (!UUID_RE.test(id)) return;
  await fs.rm(`${sessionsDir(root)}/${id}.json`, { force: true }).catch(() => undefined);
}

type SessionRowLike = {
  id?: unknown;
  label?: unknown;
  agent?: unknown;
  startCommand?: unknown;
  runOnNewTerminal?: unknown;
  worktreePath?: unknown;
  rootPath?: unknown;
  projectId?: unknown;
  status?: unknown;
  runtime?: unknown;
};

/**
 * Keeps each remote session's manifest on its host in step with its row:
 * written when a remote project's session is added or its
 * label / folders change - never for a status flip, which rows do all the
 * time - and removed when it is archived or deleted. Main drives it from
 * every `agent_sessions` change (db/ipc.ts); the host side is injected.
 */
export class SessionManifestSync {
  /** What was last written per session, so an unchanged row writes nothing. */
  private readonly written = new Map<string, { hostId: string; key: string }>();

  constructor(
    private readonly deps: {
      roots: () => readonly { hostId: string; path: string; projectId?: string }[];
      publish: (hostId: string, manifest: SessionManifest) => Promise<boolean>;
      forget: (hostId: string, sessionId: string) => Promise<boolean>;
      /** Every host a deleted session may have lived on. */
      connectedHosts: () => string[];
      now?: () => number;
    },
  ) {}

  async rowChanged(row: SessionRowLike): Promise<void> {
    if (typeof row.id !== 'string' || !UUID_RE.test(row.id)) return;
    const root = this.deps.roots().find((r) => r.projectId === row.projectId);
    if (!root) return;
    const id = row.id;
    if (row.status === 'archived') {
      if (await this.deps.forget(root.hostId, id).catch(() => false)) this.written.delete(id);
      return;
    }
    const manifest = parseSessionManifest({
      v: 1,
      id,
      label: typeof row.label === 'string' ? row.label : '',
      agent: typeof row.agent === 'string' ? row.agent.slice(0, MAX_AGENT) : '',
      startCommand: row.startCommand ?? null,
      runOnNewTerminal: row.runOnNewTerminal === true,
      worktreePath: row.worktreePath ?? null,
      rootPath: row.rootPath ?? null,
      projectPath: root.path,
      publishedAt: this.deps.now?.() ?? Date.now(),
      // A chat session runs its agent in the host's daemon.
      ...(row.runtime === 'acp' ? { runtime: 'acp' } : {}),
    });
    if (!manifest) return;
    const { publishedAt: _at, ...fields } = manifest;
    void _at;
    const key = JSON.stringify(fields);
    const last = this.written.get(id);
    if (last?.hostId === root.hostId && last.key === key) return;
    if (await this.deps.publish(root.hostId, manifest).catch(() => false)) {
      this.written.set(id, { hostId: root.hostId, key });
    }
  }

  async rowDeleted(id: string): Promise<void> {
    if (!UUID_RE.test(id)) return;
    const hosts = this.written.get(id)?.hostId
      ? [this.written.get(id)!.hostId]
      : this.deps.connectedHosts();
    this.written.delete(id);
    await Promise.all(hosts.map((h) => this.deps.forget(h, id).catch(() => false)));
  }
}
