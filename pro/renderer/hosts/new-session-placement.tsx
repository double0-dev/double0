import { useEffect, useRef, useState } from 'react';
import { Label } from '@renderer/components/ui/label';
import { hostsEnabled } from '@renderer/lib/hosts/hosts-enabled';
import { getHosts, useHosts } from '@renderer/lib/hosts/host-directory';
import { requestNewProject } from '@renderer/lib/projects/new-project-request';
import { projectsCollection } from '@renderer/lib/collections';
import { linkProject } from '@renderer/lib/project-actions';
import { getProjectScope } from '@renderer/lib/workspace/project-scope';
import type { Placement, PlacementInput } from '@renderer/lib/session/placement';
import { AddHostDialog } from './add-host-dialog';
import { HostBadge } from './host-badge';
import { addHostProject } from './host-projects';
import { LaptopSeedSection } from './laptop-seed-section';
import { RunOnSection } from './run-on-section';
import type { LaptopSeedChoice, RunOnChoice } from './run-on-types';
import {
  initialRunOn,
  readSiblingMemory,
  rememberPick,
  rememberPlainChoice,
  rememberRunOn,
  writeSiblingMemory,
} from './siblings';
import { readRemoteSeed, rememberTicks, writeRemoteSeed } from './remote-seed';

/**
 * New session's placement for the remote hosts: Run on for
 * a local project (a host's copy of this repo, or a plain terminal there), the
 * read-only machine of a host project with "Add a server…", and "Copy from
 * this computer…" under the worktree switch. Core's dialog mounts what this
 * returns and calls `commit` on Launch (lib/session/placement.ts).
 */
export function useHostPlacement({
  open,
  editing,
  projectId,
  projectPath,
  projectHostId: hostId,
  initialRoot,
  root,
  setRoot,
  worktree,
  close,
}: PlacementInput): Placement {
  // Run on for a LOCAL project: a host's copy of this repo. Not in a project
  // window - a session of another project would start its shells from a
  // window that never shows it.
  const hostCount = useHosts().length;
  const offerRunOn =
    hostsEnabled() &&
    !editing &&
    !hostId &&
    !!projectId &&
    !!projectPath &&
    hostCount > 0 &&
    !getProjectScope();
  const [runOnHost, setRunOnHost] = useState<string | null>(null);
  const [runOnChoice, setRunOnChoice] = useState<RunOnChoice | null>(null);
  const [laptopSeed, setLaptopSeed] = useState<LaptopSeedChoice | null>(null);
  const [addingHost, setAddingHost] = useState(false);
  // The machine the session runs on: the project's host, or Run on's pick.
  const sessionHostId = hostId ?? (offerRunOn ? runOnHost : null);
  const remote = hostsEnabled() && !!sessionHostId;
  const hostLabel = useHosts().find((h) => h.id === sessionHostId)?.label ?? 'the server';

  const offerRunOnRef = useRef(offerRunOn);
  offerRunOnRef.current = offerRunOn;
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  // A fresh open: back to the host this project last ran on through Run on.
  useEffect(() => {
    if (!open || editing) return;
    setRunOnHost(
      offerRunOnRef.current
        ? initialRunOn(
            readSiblingMemory(),
            projectIdRef.current,
            getHosts().map((h) => h.id),
          )
        : null,
    );
    setRunOnChoice(null);
    setLaptopSeed(null);
  }, [open, initialRoot, editing]);

  // Run on a host waits for a project there (and for the host itself): never a
  // silent fall back to this computer.
  const runOnTarget = offerRunOn && runOnHost ? (runOnChoice?.target ?? null) : null;
  // "Plain terminal" on a host: a folder there, no git - so no worktree either.
  const runOnPlain = offerRunOn && runOnHost ? (runOnChoice?.plain ?? null) : null;
  const runOnWaiting = offerRunOn && !!runOnHost && !runOnTarget && !runOnPlain;
  const useWorktree = worktree && !runOnPlain;
  // "Copy from this computer…": a worktree cut on a host, from a local
  // project's Run on or on a host project with a local sibling.
  const seedTarget: {
    hostId: string;
    hostProjectId: string;
    source: { projectId: string; root: string } | null;
    remoteFolder: string;
  } | null =
    !hostsEnabled() || editing || !useWorktree
      ? null
      : runOnTarget && runOnHost && projectId && runOnChoice?.sourceRoot
        ? {
            hostId: runOnHost,
            hostProjectId: runOnTarget.projectId,
            source: { projectId, root: runOnChoice.sourceRoot },
            remoteFolder: runOnTarget.repoPath ?? runOnTarget.path,
          }
        : hostId && projectId && projectPath
          ? { hostId, hostProjectId: projectId, source: null, remoteFolder: root ?? projectPath }
          : null;
  const seed = seedTarget ? laptopSeed : null;

  function commit(): ReturnType<Placement['commit']> {
    // A plain terminal on a host runs under a project for that folder there.
    let plainProject: string | null = null;
    if (runOnPlain && runOnHost) {
      const added = addHostProject(runOnHost, runOnPlain.folder, {
        name: runOnPlain.name,
        linkedTo: projectId,
      });
      if ('error' in added) return { error: added.error };
      plainProject = added.projectId;
    }
    // A host project Run on picked that serves no other project yet is
    // listed under this one from now on (lib/projects/linked.ts).
    if (runOnTarget && projectId) {
      const row = projectsCollection.get(runOnTarget.projectId);
      if (row && !row.linkedProjectId) linkProject(runOnTarget.projectId, projectId);
    }
    if (offerRunOn && projectId) {
      let memory = rememberRunOn(
        readSiblingMemory(),
        projectId,
        runOnTarget || runOnPlain ? runOnHost : null,
      );
      if (runOnHost && (runOnTarget || runOnPlain)) {
        memory = rememberPlainChoice(memory, projectId, runOnHost, !!runOnPlain);
      }
      if (runOnTarget && runOnHost && runOnChoice?.several) {
        memory = rememberPick(memory, projectId, runOnHost, runOnTarget.projectId);
      }
      writeSiblingMemory(memory);
    }
    // The pair's ticks, remembered for next time - an empty list too.
    if (seedTarget && seed) {
      writeRemoteSeed(
        rememberTicks(readRemoteSeed(), seed.sourceProjectId, seedTarget.hostProjectId, seed.paths),
      );
    }
    return {
      launch: {
        ...(seedTarget && seed && seed.paths.length > 0
          ? { localSeed: { sourceRoot: seed.sourceRoot, paths: seed.paths } }
          : {}),
        ...(runOnTarget && runOnHost
          ? {
              underProject: {
                hostId: runOnHost,
                projectId: runOnTarget.projectId,
                projectPath: runOnTarget.path,
                rootPath: runOnTarget.repoPath,
              },
            }
          : plainProject && runOnPlain && runOnHost
            ? {
                underProject: {
                  hostId: runOnHost,
                  projectId: plainProject,
                  projectPath: runOnPlain.folder,
                  rootPath: null,
                },
              }
            : {}),
      },
    };
  }

  const top = (
    <>
      {offerRunOn && projectId && projectPath && (
        <RunOnSection
          projectId={projectId}
          sourceFolder={root ?? projectPath}
          hostId={runOnHost}
          onHostChange={setRunOnHost}
          onChoice={setRunOnChoice}
          onPickRoot={setRoot}
        />
      )}
      {hostsEnabled() && hostId && (
        <div className="flex flex-col gap-1.5" data-testid="new-session-run-on">
          <Label className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium">
            Run on
          </Label>
          <div className="flex items-center gap-2">
            <HostBadge hostId={hostId} />
            <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
              Sessions run where their project lives.
            </span>
          </div>
          <button
            type="button"
            onClick={() => setAddingHost(true)}
            className="self-start text-[length:calc(11px*var(--ui-font-scale,1))] text-primary hover:underline"
          >
            Add a server…
          </button>
        </div>
      )}
    </>
  );

  const worktreeFields = (
    <>
      {!editing && useWorktree && runOnTarget && (
        <p className="text-xs leading-relaxed text-foreground-muted">
          The worktree is cut on {hostLabel} from {runOnTarget.name}, and that project&rsquo;s own
          worktree setup runs there.
        </p>
      )}
      {seedTarget && (
        <LaptopSeedSection
          key={`${seedTarget.hostProjectId}:${seedTarget.source?.root ?? seedTarget.remoteFolder}`}
          hostId={seedTarget.hostId}
          hostLabel={hostLabel}
          hostProjectId={seedTarget.hostProjectId}
          source={seedTarget.source}
          remoteFolder={seedTarget.remoteFolder}
          onChange={setLaptopSeed}
        />
      )}
    </>
  );

  const dialogs = (
    <AddHostDialog
      open={addingHost}
      onOpenChange={setAddingHost}
      variant="session"
      onAddProject={(id) => {
        close();
        requestNewProject(id);
      }}
    />
  );

  return {
    machineId: remote ? sessionHostId : null,
    machineLabel: hostLabel,
    noRepo: !!runOnPlain,
    blocked: runOnWaiting || !!seed?.overCap,
    ownSetup: !!runOnTarget,
    top,
    worktreeFields,
    dialogs,
    commit,
  };
}
