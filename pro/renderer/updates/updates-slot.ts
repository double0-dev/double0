import type { UpdatesSlot } from '@renderer/lib/extension/types';
import { UpdateBanner } from './update-banner';
import { hasPendingUpdate, useUpdaterState } from './update-store';
import { UpdatesRows } from './updates-row';

/** The updater UI - only where the build updates itself. */
export const updatesSlot: UpdatesSlot = {
  usePending: () => hasPendingUpdate(useUpdaterState()),
  Banner: UpdateBanner,
  SettingsRows: UpdatesRows,
  onOpenSettings: (cb) => window.api.updater.onOpenSettings(cb),
};
