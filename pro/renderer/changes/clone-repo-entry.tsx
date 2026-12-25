import { useContext, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Download, Plug, Plus } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import {
  CloneRepoContext,
  cloneEntryFor,
  cloneOutcome,
  defaultCloneFolder,
  folderName,
  type CloneEntry,
  type CloneRepoTarget,
} from './clone-repo';
import { useGit } from './git-context';
import { GIT_REPO_TOOL, useRepoChoiceContext } from '@renderer/lib/git/repo-choice';
import { useIntegrationStates } from '../integrations/state';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { features } from '../hosts/features';
import { createProject } from '@renderer/lib/project-actions';
import { requestOpenSettings } from '@renderer/lib/settings/open-settings';
import { getProjectScope } from '@renderer/lib/workspace/project-scope';
import { CloneRepoDialog } from './clone-repo-dialog';

/**
 * Clone a repository from a connected GitHub / GitLab account,
 * from two places: the Changes empty
 * state's way out of "not a git repository" (`CloneRepoEntry`) and the `+`
 * in the dock header (`CloneRepoHeaderButton`), for a view that already shows
 * a repo. Without an account each one leads to Settings › Integrations
 * instead. Only the full workspace chrome provides a target - a torn-off
 * window has no router, Settings or projects to land a clone in.
 */
export function CloneRepoEntry() {
  const target = useContext(CloneRepoContext);
  return target ? <CloneFlow target={target} place="empty" /> : null;
}

export function CloneRepoHeaderButton() {
  const target = useContext(CloneRepoContext);
  return target ? <CloneFlow target={target} place="header" /> : null;
}

function CloneFlow({ target, place }: { target: CloneRepoTarget; place: 'empty' | 'header' }) {
  const git = useGit();
  const states = useIntegrationStates();
  const repoChoice = useRepoChoiceContext(GIT_REPO_TOOL);
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  const entry = cloneEntryFor({
    target,
    gitError: git.error != null,
    states,
    place,
    remoteClones: features.remoteSessions,
  });
  if (!entry) return null;

  const defaultFolder = defaultCloneFolder({
    target,
    folderIsRepo: git.status?.repo === true,
    hasChildRepos: repoChoice.repos.length > 0,
  });

  function landed(path: string, hostId: string | null): void {
    // On another machine than the project's: always a project of its own there.
    const sameMachine = (hostId ?? null) === (target.hostId ?? null);
    const outcome = sameMachine ? cloneOutcome(path, target) : 'new-project';
    if (outcome === 'refresh') {
      git.refresh();
      return;
    }
    if (outcome === 'child') {
      // The picker lists child repos once per folder; re-list, then pick the
      // new one by the path main made (it is the one the listing names).
      repoChoice.reload();
      repoChoice.select(path);
      return;
    }
    const projectId = createProject({
      name: folderName(path),
      description: null,
      path,
      ...(hostId ? { hostId } : {}),
      ownerId: LOCAL_OWNER,
    });
    if (!projectId) return;
    // A project window shows its own project only - the main window opens it.
    if (getProjectScope()) window.api?.project?.openInMain(projectId);
    else void navigate({ to: '/workspace/$projectId', params: { projectId } });
  }

  return (
    <>
      {place === 'header' ? (
        <HeaderButton entry={entry} onClone={() => setOpen(true)} />
      ) : entry.kind === 'connect' ? (
        <Button variant="outline" size="xs" onClick={() => requestOpenSettings('integrations')}>
          <Plug className="size-3.5" />
          Connect GitHub or GitLab to clone
        </Button>
      ) : (
        <Button size="xs" onClick={() => setOpen(true)}>
          <Download className="size-3.5" />
          Clone repository
        </Button>
      )}
      {entry.kind === 'clone' ? (
        <CloneRepoDialog
          open={open}
          onOpenChange={setOpen}
          providers={entry.providers}
          defaultFolder={defaultFolder}
          defaultHostId={target.hostId ?? null}
          onCloned={landed}
        />
      ) : null}
    </>
  );
}

/** The dock header's `+`, styled like its Fetch / New branch neighbours. */
function HeaderButton({ entry, onClone }: { entry: NonNullable<CloneEntry>; onClone: () => void }) {
  const label = entry.kind === 'clone' ? 'Clone repository' : 'Connect GitHub or GitLab to clone';
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={entry.kind === 'clone' ? onClone : () => requestOpenSettings('integrations')}
      className="text-foreground-muted transition-colors hover:text-foreground"
    >
      <Plus className="size-3.5" />
    </button>
  );
}
