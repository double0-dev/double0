import { Server } from 'lucide-react';
import type { HostsSlot, ProSettingsSection } from '@renderer/lib/extension/types';
import { AppHostDialogs } from './host-dialogs';
import { HostBadge } from './host-badge';
import { HostsSettingsSection } from './hosts-section';
import { MoveSessionItems } from './move-session-items';
import { useHostPlacement } from './new-session-placement';
import { RemoteFolderPicker } from './remote-folder-picker';
import { RunOnPicker } from './run-on-picker';

/**
 * Remote hosts:
 * the store and its dialogs, badges, Run on, the laptop seed, "Move to …".
 */
export const hostsSlot: HostsSlot = {
  statusFeed: () => window.api?.hosts,
  AppDialogs: AppHostDialogs,
  HostBadge,
  SessionMenuItems: MoveSessionItems,
  newSession: { usePlacement: useHostPlacement },
  newProject: { MachinePicker: RunOnPicker, RemoteFolderPicker },
};

/** Settings › Hosts: the servers sessions can run on. */
export const hostsSettingsSection: ProSettingsSection = {
  id: 'hosts',
  label: 'Hosts',
  icon: Server,
  description:
    'Servers your sessions can run on, reached with your own ssh. Sessions there keep running while this computer sleeps.',
  experimental: true,
  Body: HostsSettingsSection,
};
