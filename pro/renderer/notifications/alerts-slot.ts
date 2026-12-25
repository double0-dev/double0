import { Bell } from 'lucide-react';
import type { AlertsSlot, ProSettingsSection } from '@renderer/lib/extension/types';
import {
  primeNotificationPermission,
  setSessionActivator,
  signalStatusChange,
} from './notifications';
import { NotificationsSettingsSection } from './notifications-section';

/**
 * Session alerts (core's `alerts` slot): an OS notification and a sound when a
 * session starts waiting on you or finishes while you are away. An app without extensions
 * has neither - its sessions show their status on the row, the tab dot and the
 * dock badge only.
 */
export const alertsSlot: AlertsSlot = {
  statusChanged: signalStatusChange,
  attach(activate) {
    primeNotificationPermission();
    setSessionActivator(activate);
    return () => setSessionActivator(null);
  },
};

/** Settings › Notifications: the alerts' switches and sounds. */
export const notificationsSettingsSection: ProSettingsSection = {
  id: 'notifications',
  label: 'Notifications',
  icon: Bell,
  description: 'Desktop alerts and sounds when a session needs you.',
  Body: NotificationsSettingsSection,
};
