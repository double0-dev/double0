import { CloudOff, CloudUpload, Trash2 } from 'lucide-react';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { ContextMenuItem, ContextMenuSeparator } from '@renderer/components/ui/context-menu';
import { useGit } from './git-context';
import { tagOnRemote } from './refs';

/**
 * The items of a tag's context menu,
 * shared by the dock's TAGS rows and the graph's tag pills. Push shows only
 * while the tag is local-only; the two deletes confirm first, and open their
 * dialog on the next tick so the menu releases its body pointer-events lock
 * before a modal mounts (the rule every modal-from-menu here follows).
 */
export function TagMenuItems({ name }: { name: string }) {
  const git = useGit();
  const remote = git.tagRemote;
  const onRemote = tagOnRemote(git.remoteTags, name);
  const busy = git.busy != null;

  const deleteLocal = (): void => {
    setTimeout(async () => {
      const ok = await confirmDialog({
        title: `Delete tag “${name}” locally?`,
        description: onRemote
          ? `The tag stays on ${remote ?? 'the remote'}; the next fetch brings it back.`
          : 'The local tag is removed. The commit it points at stays.',
        confirmLabel: 'Delete tag',
        destructive: true,
      });
      if (ok) void git.deleteTag(name, 'local');
    }, 0);
  };
  const deleteRemote = (): void => {
    setTimeout(async () => {
      const ok = await confirmDialog({
        title: `Delete tag “${name}” from ${remote}?`,
        description: 'Everyone who fetches loses it. Your local tag stays.',
        confirmLabel: `Delete from ${remote}`,
        destructive: true,
      });
      if (ok) void git.deleteTag(name, 'remote');
    }, 0);
  };

  return (
    <>
      {remote && !onRemote && (
        <>
          <ContextMenuItem disabled={busy} onSelect={() => void git.pushTag(name)}>
            <CloudUpload />
            {`Push ${name} to ${remote}`}
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      <ContextMenuItem variant="destructive" disabled={busy} onSelect={deleteLocal}>
        <Trash2 />
        {`Delete ${name} locally…`}
      </ContextMenuItem>
      {remote && onRemote && (
        <ContextMenuItem variant="destructive" disabled={busy} onSelect={deleteRemote}>
          <CloudOff />
          {`Delete ${name} from ${remote}…`}
        </ContextMenuItem>
      )}
    </>
  );
}
