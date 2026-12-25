import { SlotBoundary } from '@renderer/components/slot-boundary';
import { rendererExtension } from '@renderer/lib/extension/registry';

/** Where a session or project runs - the remote hosts' badge (Pro); nothing in an app without extensions, where everything runs on this computer. */
export function HostBadgeSlot(props: { hostId: string | null | undefined; className?: string }) {
  const HostBadge = rendererExtension().hosts?.HostBadge;
  return HostBadge ? (
    <SlotBoundary name="host-badge">
      <HostBadge {...props} />
    </SlotBoundary>
  ) : null;
}
