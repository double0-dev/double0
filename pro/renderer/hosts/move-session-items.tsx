import { ArrowRightLeft } from 'lucide-react';
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu';
import { agentSessionsCollection, projectsCollection } from '@renderer/lib/collections';
import { useHostStatuses } from '@renderer/lib/hosts/host-status';
import { MENU_ITEM_CLASS as ITEM_CLASS } from '@renderer/routes/_app/-components/workspace/session-menu-style';
import { openHandoverDialog } from './handover-dialog';
import { moveLabel, moveTargets } from './handover-plan';
import { useHosts } from './hosts-store';

/**
 * "Move to …": one item per other
 * machine this computer knows that has a project - this computer from a
 * remote session, each host from a local one. Whether the repo has a project
 * there, the agent is idle and both ends are connected is checked by the
 * dialog, which says what stands in the way. Opened on a later tick, as every
 * dialog from a menu item is (Radix's body pointer-events lock).
 */
export function MoveSessionItems({ sessionId }: { sessionId: string }) {
  const hosts = useHosts();
  const statuses = useHostStatuses();
  const session = agentSessionsCollection.get(sessionId);
  // Handover stays terminal-only (user decision U7): an ACP chat's log and
  // agent session are not moved in Phase 2.
  if (!session || session.runtime === 'acp') return null;
  const projects = projectsCollection.toArray;
  const sourceHostId =
    (session.projectId ? projects.find((p) => p.id === session.projectId)?.hostId : null) ?? null;
  const targets = moveTargets(
    sourceHostId,
    [
      { hostId: null, label: 'This computer', connected: true },
      ...hosts.map((h) => ({
        hostId: h.id,
        label: h.label,
        connected: statuses[h.id]?.state === 'connected',
      })),
    ],
    projects.map((p) => p.hostId ?? null),
  );
  if (targets.length === 0) return null;
  return (
    <>
      {targets.map((t) => (
        <DropdownMenuItem
          key={t.hostId ?? 'local'}
          onSelect={() =>
            setTimeout(() => {
              void openHandoverDialog(session, t.hostId).then((id) => {
                if (id) window.location.hash = `#/sessions/${id}`;
              });
            }, 0)
          }
          className={ITEM_CLASS}
        >
          <ArrowRightLeft className="size-3.5 text-foreground-muted" />
          {moveLabel(t)}
        </DropdownMenuItem>
      ))}
    </>
  );
}
