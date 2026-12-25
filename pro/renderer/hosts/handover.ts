import {
  agentSessionsCollection,
  projectsCollection,
  type AgentSession,
} from '@renderer/lib/collections';
import { getHostStatus } from '@renderer/lib/hosts/host-status';
import { getHosts } from './hosts-store';
import { launchSession } from '@renderer/lib/session/launch-session';
import { sessionBusyStatus, worktreeParts } from '@renderer/lib/session/worktree-delete';
import { joinPath } from '@renderer/lib/utils';
import { getTerminalBusy } from '@renderer/lib/terminal/busy';
import { conversationPtyId } from '@renderer/lib/workspace/layout';
import { isWindows } from '@renderer/lib/settings/keyboard-shortcuts';
import {
  pickSibling,
  readSiblingMemory,
  rememberPick,
  siblingCandidates,
  writeSiblingMemory,
  type FolderOrigin,
  type ProjectCandidate,
} from './siblings';
import {
  conversationMode,
  defaultRemoveWorktree,
  handoverBlockers,
  handoverSteps,
  machineName,
  mapIntoWorktree,
  worktreeFolderFor,
  type HandoverBlocker,
  type HandoverStepId,
  type Machine,
  type SideGit,
  type TargetProject,
} from './handover-plan';

/**
 * Runs "Move session to …" over
 * window.api.handover and the collections: `prepareHandover` gathers both
 * sides and checks the preconditions (handover-plan.ts), `HandoverRun` walks
 * the steps. A step that failed is retried by running again - steps already
 * done are never redone (no second WIP commit, no second worktree, no second
 * session row).
 */

/** This computer and every host this machine knows, with whether each is connected now. */
export function knownMachines(): Machine[] {
  return [
    { hostId: null, label: 'This computer', connected: true },
    ...getHosts().map((h) => ({
      hostId: h.id,
      label: h.label,
      connected: getHostStatus(h.id)?.state === 'connected',
    })),
  ];
}

export function machineOf(hostId: string | null): Machine {
  return (
    knownMachines().find((m) => m.hostId === (hostId ?? null)) ?? {
      hostId,
      label: hostId ?? 'This computer',
      connected: false,
    }
  );
}

export type HandoverContext = {
  session: AgentSession;
  source: Machine;
  target: Machine;
  /** The folder the session runs in on the source. */
  folder: string;
  git: SideGit & { branch: string };
  targetProject: TargetProject;
  /** The target project's repo root (the worktree is cut from it). */
  targetRepoRoot: string;
};

export type Prepared =
  | { ok: true; ctx: HandoverContext }
  | {
      ok: false;
      blockers: HandoverBlocker[];
      /**
       * Several projects on the target may be the repository (two clones, an
       * ssh alias): the dialog asks which, then
       * prepares again with the choice.
       */
      choices?: ProjectCandidate[];
      /**
       * No project on the target is the repository: the dialog offers Run
       * on's "Clone it there" / "Add a folder" for a host target.
       */
      setup?: { sourceFolder: string; originUrl: string };
    };

const isErr = (v: unknown): v is { error: string } =>
  !!v && typeof v === 'object' && typeof (v as { error?: unknown }).error === 'string';

/**
 * What keeps a busy session from moving, for the refusal's words: its agent
 * (an agent session whose conversation shell or row is busy), else a program
 * running in one of its shells (a plain shell session, a "+" tab's dev server).
 */
function busyWhatOf(session: AgentSession): 'agent' | 'program' {
  if (conversationMode(session.startCommand).mode === 'none') return 'program';
  const rowBusy = session.status === 'active' || session.status === 'needs-input';
  return rowBusy || getTerminalBusy(conversationPtyId(session.id)) ? 'agent' : 'program';
}

/** The memory key of a machine's picks: the host id, or `local` for this computer. */
const pickKey = (hostId: string | null): string => hostId ?? 'local';

/**
 * Both sides read and every precondition checked; nothing is changed. The
 * target project is the sibling resolver's (siblings.ts) over
 * ONE `projects:origins` read of the target's projects; `chosen` is the
 * user's pick among several (remembered for this project and machine).
 */
export async function prepareHandover(
  given: AgentSession,
  targetHostId: string | null,
  chosen?: { projectId: string; repoPath: string | null } | null,
): Promise<Prepared> {
  // The live row, never the caller's copy: the dialog keeps the session it
  // opened with, and "Check again" after the agent went idle read that
  // snapshot's `active` forever (e2e, 2026-10-31).
  const session = agentSessionsCollection.get(given.id) ?? given;
  const project = session.projectId ? projectsCollection.get(session.projectId) : undefined;
  const source = machineOf(project?.hostId ?? null);
  const target = machineOf(targetHostId);
  const folder = session.rootPath ?? session.worktreePath ?? project?.path ?? null;
  const api = window.api.handover;

  let git: SideGit | { error: string } | null = null;
  if (folder && (!source.hostId || source.connected)) {
    const r = await api.inspect(folder).catch((err: unknown) => ({ error: String(err) }));
    git = isErr(r) ? { error: r.error } : r;
  }
  const originUrl = git && !isErr(git) ? git.originUrl : null;

  // The target's projects and their origins - one read, only when it can answer.
  const onTarget = projectsCollection.toArray
    .filter((p) => (p.hostId ?? null) === target.hostId && p.path)
    .map((p) => ({ id: p.id, name: p.name, path: p.path! }));
  let origins: FolderOrigin[] = [];
  if ((!target.hostId || target.connected) && onTarget.length > 0 && originUrl) {
    const r = await window.api.projects
      .origins(
        target.hostId,
        onTarget.map((p) => p.path),
      )
      .catch(() => null);
    if (r && !isErr(r)) origins = r.origins;
  }
  const candidates = siblingCandidates(originUrl, onTarget, origins).filter(
    (c): c is ProjectCandidate => c.kind === 'project',
  );
  const memory = readSiblingMemory();
  const choice = chosen
    ? (candidates.find(
        (c) => c.projectId === chosen.projectId && (c.repoPath ?? null) === chosen.repoPath,
      ) ?? null)
    : null;
  if (choice && session.projectId) {
    writeSiblingMemory(
      rememberPick(memory, session.projectId, pickKey(target.hostId), choice.projectId),
    );
  }
  const remembered = session.projectId
    ? memory[session.projectId]?.picks[pickKey(target.hostId)]
    : undefined;
  const picked = choice ?? pickSibling(candidates, remembered);
  const asTarget = (c: ProjectCandidate): TargetProject => ({
    id: c.projectId,
    name: c.name,
    path: c.path,
    // The user confirmed it (or it is an exact match): it IS the repository.
    originUrl,
  });

  // Is the branch already checked out on the target? Asked now, before
  // anything is committed or pushed - the move would stop there anyway.
  let targetCheckedOutAt: string | null | undefined;
  const branch = git && !isErr(git) ? git.branch : null;
  // A session in the project folder is refused for that alone (no-worktree):
  // the project checkout's branch is checked out there by definition.
  if (branch && picked?.repoRoot && session.worktreePath) {
    const r = await api.targetCheck(picked.repoRoot, branch).catch(() => null);
    targetCheckedOutAt = r && !isErr(r) ? r.checkedOutAt : undefined;
  }

  const several = !picked && candidates.length > 0;
  const blockers = handoverBlockers({
    source,
    target,
    status: session.status,
    busy: sessionBusyStatus(session) !== null,
    busyWhat: busyWhatOf(session),
    folder,
    git,
    // Several candidates: no "add a project" blocker - the user picks one.
    targetProjects: picked ? [asTarget(picked)] : several ? [asTarget(candidates[0])] : [],
    worktreePath: session.worktreePath,
    targetCheckedOutAt,
    localIsWindows: isWindows,
  });
  if (several) return { ok: false, blockers, choices: candidates };
  if (blockers.length > 0 || !folder || !git || isErr(git) || !git.branch || !picked?.repoRoot) {
    const noProject = blockers.some((b) => b.code === 'no-project');
    return {
      ok: false,
      blockers,
      ...(noProject && target.hostId && target.connected && git && !isErr(git) && git.originUrl
        ? { setup: { sourceFolder: git.repoRoot, originUrl: git.originUrl } }
        : {}),
    };
  }
  return {
    ok: true,
    ctx: {
      session,
      source,
      target,
      folder,
      git: { ...git, branch: git.branch },
      targetProject: asTarget(picked),
      targetRepoRoot: picked.repoRoot,
    },
  };
}

export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';
export type StepState = {
  id: HandoverStepId;
  title: string;
  status: StepStatus;
  /** What happened, or why it failed / was skipped. */
  note: string | null;
};

export class HandoverRun {
  readonly steps: StepState[];
  /** The new session's id - fixed up front so the conversation is pinned to it before it spawns. */
  readonly newSessionId: string;
  private push: { pushed: boolean; clean: boolean } | null = null;
  private worktree: string | null = null;
  private opened = false;
  private archived = false;
  private sourceEnded = false;
  private running = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly ctx: HandoverContext,
    newSessionId: string = crypto.randomUUID(),
  ) {
    this.newSessionId = newSessionId;
    this.steps = handoverSteps({
      source: ctx.source,
      target: ctx.target,
      branch: ctx.git.branch,
      dirty: ctx.git.dirty,
      startCommand: ctx.session.startCommand,
    }).map((s) => ({
      id: s.id,
      title: s.title,
      status: s.skip ? 'skipped' : 'pending',
      note: s.skip,
    }));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The tick's default once the push is known (handover-plan › defaultRemoveWorktree). */
  get removeWorktreeDefault(): boolean {
    return defaultRemoveWorktree(this.push);
  }

  get finished(): boolean {
    return this.steps.every((s) => s.status === 'done' || s.status === 'skipped');
  }

  get failed(): boolean {
    return this.steps.some((s) => s.status === 'failed');
  }

  /** The new session, once it was opened (navigate there). */
  get openedSessionId(): string | null {
    return this.opened ? this.newSessionId : null;
  }

  private set(id: HandoverStepId, status: StepStatus, note: string | null = null): void {
    const step = this.steps.find((s) => s.id === id)!;
    step.status = status;
    step.note = note;
    for (const l of this.listeners) l();
  }

  private status(id: HandoverStepId): StepStatus {
    return this.steps.find((s) => s.id === id)!.status;
  }

  private pending(id: HandoverStepId): boolean {
    const s = this.status(id);
    return s === 'pending' || s === 'failed';
  }

  /**
   * Walk the steps from the first one not done, stopping at a failure. True
   * once every step is done or skipped. `removeWorktree` is read when the
   * archive step runs (the dialog's tick).
   */
  async run(opts: { removeWorktree: () => boolean }): Promise<boolean> {
    if (this.running) return false;
    this.running = true;
    try {
      return (
        (await this.commitAndPush()) &&
        (await this.cutWorktree()) &&
        (await this.copyConversation()) &&
        (await this.open()) &&
        (await this.archive(opts.removeWorktree()))
      );
    } finally {
      this.running = false;
    }
  }

  private async commitAndPush(): Promise<boolean> {
    if (!this.pending('push') && !this.pending('commit')) return true;
    const { ctx } = this;
    if (this.pending('commit')) this.set('commit', 'running');
    this.set('push', 'running');
    const r = await window.api.handover
      .commitPush(ctx.folder, ctx.git.branch, ctx.target.hostId)
      .catch((err: unknown) => ({ error: String(err), code: 'EIPC' }));
    if (isErr(r)) {
      const commitFailed = r.code === 'ECOMMIT' || r.code === 'EBRANCH';
      if (commitFailed) {
        this.set('commit', 'failed', r.error);
        this.set('push', 'pending');
      } else {
        // The commit (if any) went in; only the push is left to retry.
        if (this.status('commit') === 'running') this.set('commit', 'done', 'Committed');
        this.set('push', 'failed', r.error);
      }
      return false;
    }
    if (this.status('commit') === 'running') {
      this.set(
        'commit',
        r.committed ? 'done' : 'skipped',
        r.committed ? 'Committed' : 'Nothing to commit',
      );
    }
    this.push = { pushed: r.pushed, clean: r.clean };
    this.set(
      'push',
      'done',
      r.clean ? null : 'Some changes were not committed (a nested repository)',
    );
    return true;
  }

  /** Where the session runs on the target: the same place inside the new worktree. */
  private get targetCwd(): string {
    return mapIntoWorktree(this.ctx.folder, this.ctx.git.repoRoot, this.worktree!);
  }

  private async cutWorktree(): Promise<boolean> {
    if (!this.pending('worktree')) return true;
    const { ctx } = this;
    const path = joinPath(
      joinPath(ctx.targetRepoRoot, '.worktree'),
      worktreeFolderFor(ctx.git.branch),
    );
    this.set('worktree', 'running');
    const r = await window.api.handover
      .prepareTarget(ctx.targetRepoRoot, ctx.git.branch, path)
      .catch((err: unknown) => ({ error: String(err), code: 'EIPC' }));
    if (isErr(r)) {
      this.set('worktree', 'failed', r.error);
      return false;
    }
    this.worktree = r.worktreePath;
    this.set('worktree', 'done', null);
    return true;
  }

  private async copyConversation(): Promise<boolean> {
    if (!this.pending('conversation')) return true;
    this.set('conversation', 'running');
    const r = await window.api.handover
      .transcript({
        fromCwd: this.ctx.folder,
        fromSessionId: this.ctx.session.id,
        toCwd: this.targetCwd,
        toSessionId: this.newSessionId,
      })
      .catch((err: unknown) => ({ error: String(err), code: 'EIPC' }));
    if (isErr(r)) {
      this.set('conversation', 'failed', r.error);
      return false;
    }
    if (r.ok) this.set('conversation', 'done', 'The agent resumes the conversation there');
    else this.set('conversation', 'skipped', 'No conversation to copy - the agent starts fresh');
    return true;
  }

  private async open(): Promise<boolean> {
    if (!this.pending('open')) return true;
    const { ctx } = this;
    this.set('open', 'running');
    const cwd = this.targetCwd;
    const id = await launchSession({
      id: this.newSessionId,
      name: ctx.session.label,
      startCommand: ctx.session.startCommand ?? '',
      agentLabel: ctx.session.agent,
      runOnNewTerminal: ctx.session.runOnNewTerminal,
      projectId: ctx.targetProject.id,
      projectPath: ctx.targetProject.path,
      ownerId: ctx.session.ownerId,
      worktree: false,
      existingWorktree: { path: this.worktree!, repoRoot: ctx.targetRepoRoot },
      rootPath: cwd === this.worktree ? null : cwd,
    }).catch(() => null);
    if (!id) {
      this.set('open', 'failed', 'The session could not be created');
      return false;
    }
    this.opened = true;
    this.set('open', 'done', null);
    return true;
  }

  private async archive(removeWorktree: boolean): Promise<boolean> {
    if (!this.pending('archive')) return true;
    const { ctx } = this;
    this.set('archive', 'running');
    if (!this.sourceEnded) {
      // Every shell of the old session ends - its agent must not keep working
      // on the copy left behind - whichever window owns them (main does it;
      // a renderer dispose is refused for a shell another window owns), and
      // its host manifest goes so no other laptop opens it.
      const r = await window.api.handover
        .endSource(ctx.session.id, ctx.folder)
        .catch((err: unknown) => ({ error: String(err) }));
      if (isErr(r)) {
        this.set('archive', 'failed', `The old session's shells could not be ended: ${r.error}`);
        return false;
      }
      this.sourceEnded = true;
    }
    if (!this.archived) {
      // Main stamps archivedAt from the status (db/archive-stamp.ts).
      agentSessionsCollection.update(ctx.session.id, (draft) => {
        draft.status = 'archived';
        draft.detail = `Moved to ${machineName(ctx.target)}`;
      });
      this.archived = true;
    }
    const worktreePath = ctx.session.worktreePath;
    if (removeWorktree && worktreePath) {
      // Its shells ended above, before the folder goes.
      const { projectDir } = worktreeParts(worktreePath);
      const r = await window.api.git
        .worktreeRemove(projectDir, worktreePath, false)
        .catch((err: unknown) => ({ ok: false as const, error: String(err) }));
      if (!r.ok) {
        this.set(
          'archive',
          'failed',
          `Archived, but the worktree stayed: ${r.error ?? 'it could not be removed'}`,
        );
        return false;
      }
      this.set('archive', 'done', 'Worktree removed');
      return true;
    }
    this.set('archive', 'done', null);
    return true;
  }
}
