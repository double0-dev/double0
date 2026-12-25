import { ArchiveRestore, PackageOpen, Trash2 } from 'lucide-react';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { ContextMenuItem, ContextMenuSeparator } from '@renderer/components/ui/context-menu';
import { useGit } from './git-context';
import { stashRefName } from './stash';
import type { GitStash } from '@renderer/lib/git/types';

/**
 * The items of a stash's context menu,
 * shared by the dock's STASHES rows and the graph's
 * stash nodes. Apply keeps the stash, Pop drops it once restored, Drop deletes
 * it after a confirm - opened on the next tick so the menu releases its body
 * pointer-events lock before the modal mounts.
 */
export function StashMenuItems({ stash }: { stash: GitStash }) {
  const git = useGit();
  const busy = git.busy != null;

  const drop = (): void => {
    setTimeout(async () => {
      const ok = await confirmDialog({
        title: `Drop ${stashRefName(stash)}?`,
        description: `“${stash.message}” is deleted. Its changes are gone unless you applied them.`,
        confirmLabel: 'Drop stash',
        destructive: true,
      });
      if (ok) void git.stashDrop(stash.index);
    }, 0);
  };

  return (
    <>
      <ContextMenuItem disabled={busy} onSelect={() => void git.stashApply(stash.index)}>
        <ArchiveRestore />
        Apply stash
      </ContextMenuItem>
      <ContextMenuItem disabled={busy} onSelect={() => void git.stashPop(stash.index)}>
        <PackageOpen />
        Pop stash
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem variant="destructive" disabled={busy} onSelect={drop}>
        <Trash2 />
        Drop stash…
      </ContextMenuItem>
    </>
  );
}
