/**
 * "Move session to …", pure: which
 * machines a session may move to, what must hold before it moves (each with
 * the reason the dialog shows), the steps it takes, and the copy. The same
 * list serves both directions - laptop to server and server to laptop - with
 * the roles swapped; lib/session/handover.ts runs it.
 */
import { repoNameOf, sameRemote } from './siblings';

/** A machine a session can run on: this computer (`hostId: null`) or a host. */
export type Machine = { hostId: string | null; label: string; connected: boolean };

/** What one side of the move is in git (main/handover-git.ts › inspectSide). */
export type SideGit = {
  repoRoot: string;
  branch: string | null;
  dirty: boolean;
  originUrl: string | null;
  /** origin's default branch (main/handover-git.ts › defaultBranchOf), null when unknown. */
  defaultBranch?: string | null;
};

export type TargetProject = { id: string; name: string; path: string; originUrl: string | null };

/** This computer reads as itself, a host by its label. */
export function machineName(m: Pick<Machine, 'hostId' | 'label'>): string {
  return m.hostId ? m.label : 'this computer';
}

export function moveLabel(target: Pick<Machine, 'hostId' | 'label'>): string {
  return `Move to ${machineName(target)}`;
}

// One resolver decides "the same repository" for Run on and the handover:
// the URL helpers live in siblings.ts.
export { normalizeRemote, repoNameOf, sameRemote } from './siblings';

/**
 * The machines a session's menu offers: every other machine this computer
 * knows that has at least one project (a project matching the repo is
 * checked when the dialog opens - it needs git), and from this computer
 * every host - one with no project yet offers to clone the repo or add a
 * folder there. Remote machines only behind the
 * remote-sessions flag (the caller's).
 */
export function moveTargets(
  sourceHostId: string | null,
  machines: Machine[],
  projectHostIds: (string | null)[],
): Machine[] {
  const withProjects = new Set(projectHostIds.map((h) => h ?? null));
  return machines.filter(
    (m) =>
      m.hostId !== sourceHostId &&
      (withProjects.has(m.hostId) || (sourceHostId === null && m.hostId !== null)),
  );
}

/** The first project on the target whose origin is the source's. */
export function pickTargetProject(
  originUrl: string | null,
  projects: TargetProject[],
): TargetProject | null {
  return projects.find((p) => sameRemote(originUrl, p.originUrl)) ?? null;
}

/**
 * What happens to the conversation: `move` (a Claude start command, or any
 * command that may reach `claude` through a wrapper - the transcript step
 * finds out), `agent` (Codex / OpenCode: code only in the MVP, said so),
 * `none` (a plain shell session).
 */
export function conversationMode(startCommand: string | null | undefined): {
  mode: 'move' | 'agent' | 'none';
  agent: string | null;
} {
  const first = (startCommand ?? '').trim().split(/\s+/)[0] ?? '';
  const bin = first.split('/').pop() ?? '';
  if (!bin) return { mode: 'none', agent: null };
  if (bin === 'codex') return { mode: 'agent', agent: 'Codex' };
  if (bin === 'opencode') return { mode: 'agent', agent: 'OpenCode' };
  return { mode: 'move', agent: null };
}

export type HandoverBlocker = {
  code:
    | 'busy'
    | 'same-machine'
    | 'source-down'
    | 'target-down'
    | 'no-folder'
    | 'not-repo'
    | 'detached'
    | 'no-origin'
    | 'no-project'
    | 'no-worktree'
    | 'default-branch'
    | 'checked-out'
    | 'windows';
  reason: string;
};

export type HandoverInput = {
  source: Machine;
  target: Machine;
  /** The session's row status (`active` / `needs-input` = the agent is busy). */
  status: string;
  /** Any tab of the session busy (an agent mid-turn or waiting, a program running). */
  busy: boolean;
  /**
   * What is busy, for the refusal's words: the session's agent, or a program
   * in one of its shells (a plain shell session has no agent to wait for).
   */
  busyWhat?: 'agent' | 'program';
  /** The folder the session runs in; null when it has none. */
  folder: string | null;
  /** The source side's git, or the reason it could not be read. */
  git: SideGit | { error: string } | null;
  /** The target machine's projects with their origins. */
  targetProjects: TargetProject[];
  /** The session's own worktree (`agent_sessions.worktreePath`); null = it runs in the project folder. */
  worktreePath?: string | null;
  /**
   * Where the branch is checked out on the target already (a worktree
   * there), read BEFORE anything is committed or pushed; null = nowhere,
   * undefined = not read (no target project yet).
   */
  targetCheckedOutAt?: string | null;
  /** This computer runs Windows (its Claude transcript folders are not mapped - unsupported). */
  localIsWindows?: boolean;
};

/**
 * Everything that must hold before a move, in the order the dialog checks
 * them; empty = the move may start. Nothing is touched while any is listed.
 */
export function handoverBlockers(input: HandoverInput): HandoverBlocker[] {
  const out: HandoverBlocker[] = [];
  const src = machineName(input.source);
  const dst = machineName(input.target);
  if (input.source.hostId === input.target.hostId) {
    return [{ code: 'same-machine', reason: `The session already runs on ${dst}.` }];
  }
  if (input.status === 'active' || input.status === 'needs-input' || input.busy) {
    out.push({ code: 'busy', reason: busyReason(input) });
  }
  if (input.source.hostId && !input.source.connected) {
    out.push({ code: 'source-down', reason: `${src} is not connected.` });
  }
  if (input.target.hostId && !input.target.connected) {
    out.push({ code: 'target-down', reason: `${dst} is not connected.` });
  }
  // A Windows computer on either side: Claude's transcript folders there are
  // named by rules this move does not map (unverified) - not supported yet.
  if (input.localIsWindows && (!input.source.hostId || !input.target.hostId)) {
    out.push({
      code: 'windows',
      reason: 'Moving a session to or from a Windows computer is not supported yet.',
    });
  }
  // Only a session's OWN branch moves: one running in the project folder is
  // on whatever the project has checked out - often the main line - and a
  // WIP commit and push there would land on everyone's branch.
  const noWorktree = !!input.folder && !input.worktreePath;
  if (noWorktree) {
    out.push({
      code: 'no-worktree',
      reason:
        'The session runs in the project folder, not in a worktree of its own - only a session with its own worktree and branch can move.',
    });
  }
  if (!input.folder) {
    out.push({ code: 'no-folder', reason: 'The session has no folder to move.' });
    return out;
  }
  const git = input.git;
  if (!git || 'error' in git) {
    // An unreachable source says so above; its git is unknown, not missing.
    if (!out.some((b) => b.code === 'source-down')) {
      out.push({ code: 'not-repo', reason: 'The session folder is not in a git repository.' });
    }
    return out;
  }
  // No worktree of its own is the one cause: the project checkout's branch
  // (often the default one, checked out right there) would add two more
  // refusals that only restate it.
  if (!noWorktree && !git.branch) {
    out.push({
      code: 'detached',
      reason: 'The session is not on a branch - check out a branch first.',
    });
  } else if (!noWorktree && git.defaultBranch && git.branch === git.defaultBranch) {
    out.push({
      code: 'default-branch',
      reason: `The session is on ${git.branch}, the repository's default branch - only a session's own branch can move.`,
    });
  }
  if (!git.originUrl) {
    out.push({
      code: 'no-origin',
      reason: 'The repository has no origin remote to move the branch through.',
    });
    return out;
  }
  if (!pickTargetProject(git.originUrl, input.targetProjects)) {
    out.push({
      code: 'no-project',
      reason: `Add a project for ${repoNameOf(git.originUrl)} on ${dst} first.`,
    });
  } else if (input.targetCheckedOutAt && !noWorktree) {
    out.push({
      code: 'checked-out',
      reason: `${git.branch} is checked out in ${input.targetCheckedOutAt} on ${dst} - remove that worktree or switch it to another branch first.`,
    });
  }
  return out;
}

function busyReason(input: HandoverInput): string {
  if (input.busyWhat === 'program') {
    return 'A program is still running in a terminal of this session - wait until it finishes or stop it, then move the session.';
  }
  if (input.status === 'needs-input') {
    return 'The agent is waiting for your answer - answer it and let it finish, then move the session.';
  }
  return 'The agent is still working - wait until it is idle, then move the session.';
}

export type HandoverStepId = 'commit' | 'push' | 'worktree' | 'conversation' | 'open' | 'archive';

export type HandoverStep = {
  id: HandoverStepId;
  title: string;
  /** Known up front to do nothing (a clean tree, no conversation): shown, not run. */
  skip: string | null;
};

/** The rows of the dialog, in order. */
export function handoverSteps(input: {
  source: Machine;
  target: Machine;
  branch: string;
  dirty: boolean;
  startCommand: string | null | undefined;
}): HandoverStep[] {
  const src = machineName(input.source);
  const dst = machineName(input.target);
  const convo = conversationMode(input.startCommand);
  return [
    {
      id: 'commit',
      title: `Commit the changes on ${src}`,
      skip: input.dirty ? null : 'Nothing to commit',
    },
    { id: 'push', title: `Push ${input.branch} from ${src}`, skip: null },
    { id: 'worktree', title: `Fetch ${input.branch} into a worktree on ${dst}`, skip: null },
    {
      id: 'conversation',
      title: `Copy the conversation to ${dst}`,
      skip:
        convo.mode === 'agent'
          ? `${convo.agent} conversations are not moved yet - the code moves, the conversation starts fresh`
          : convo.mode === 'none'
            ? 'No agent conversation in this session'
            : null,
    },
    { id: 'open', title: `Open the session on ${dst}`, skip: null },
    { id: 'archive', title: `Archive the session on ${src}`, skip: null },
  ];
}

/**
 * Where the session runs on the target: the same place inside the new
 * worktree as inside the old one (a session rooted in a subfolder keeps it).
 * Both sides' separators accepted; the result uses the target's.
 */
export function mapIntoWorktree(sourceCwd: string, sourceTop: string, targetTop: string): string {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const cwd = norm(sourceCwd);
  const top = norm(sourceTop);
  if (cwd === top || !cwd.startsWith(`${top}/`)) return targetTop;
  const rest = cwd.slice(top.length + 1);
  const sep = targetTop.includes('\\') && !targetTop.includes('/') ? '\\' : '/';
  return `${targetTop.replace(/[\\/]+$/, '')}${sep}${rest.split('/').join(sep)}`;
}

/** The folder name a branch's worktree takes under `.worktree/` (a `/` would nest it). */
export function worktreeFolderFor(branch: string): string {
  return branch.replace(/[\\/]+/g, '-');
}

/**
 * Whether "Remove the worktree on <source>" starts ticked: only when the push
 * landed and nothing was left behind after the commit - otherwise the folder
 * may hold the only copy of something.
 */
export function defaultRemoveWorktree(push: { pushed: boolean; clean: boolean } | null): boolean {
  return !!push?.pushed && push.clean;
}
