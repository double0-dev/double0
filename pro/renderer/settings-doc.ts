import { z } from 'zod';
import type { SettingsDocSection } from '@renderer/lib/extension/types';
import { getUpdateSettings, updateUpdateSettings, type UpdateSettings } from './updates/settings';
import { getTaskSettings, updateTaskSettings, type TaskSettings } from './tasks/settings';
import { DIFF_STYLE_KEY, decodeDiffStyle } from './changes/diff-style';
import { changesFontSettings } from './changes/font';
import {
  DOCK_HEIGHT_KEY,
  LIST_WIDTH_KEY,
  decodeHeight,
  decodeListWidth,
} from './commands/dock-size';
import {
  getNotificationSettings,
  updateNotificationSettings,
  type NotificationSettings,
} from './notifications/settings';
import {
  getDraftSettings,
  updateDraftSettings,
  type DraftSettings,
} from './changes/draft-settings';
import {
  getBuiltinTools,
  updateBuiltinTools,
  type BuiltinToolsSettings,
} from './builtin-tools/settings';
import settingsKeys from './settings-keys.json';

/**
 * Pro's sections of the settings document (Settings › JSON, export / import -
 * core's lib/settings/settings-transfer.ts) and the keys "Reset all settings"
 * clears for it. Each section is optional in a file: absent = keep.
 */
const ready = (): Promise<void> => Promise.resolve();

const read = (key: string): string | null => {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string): void => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Unwritable storage - nothing to apply.
  }
};

export const proSettingsDocSections: readonly SettingsDocSection[] = [
  {
    // Settings › General › Updates: whether the app checks the release feed on its own.
    key: 'updates',
    schema: z.object({ autoCheck: z.boolean() }),
    ensureLoaded: ready,
    collect: getUpdateSettings,
    apply: (value) => updateUpdateSettings(value as Partial<UpdateSettings>),
  },
  {
    // Settings › Tasks: which agent a task card launches. The id is loose (the
    // store falls back to its default for an agent this build doesn't know).
    // Same key and shape as before the split, so older exports import.
    key: 'tasks',
    schema: z.object({ defaultAgentId: z.string(), customCommand: z.string().optional() }),
    ensureLoaded: ready,
    collect: getTaskSettings,
    apply: (value) => updateTaskSettings(value as Partial<TaskSettings>),
  },
  {
    // Settings › Changes: the diff body's font (family + size, null = the
    // built-in size). Same key and shape as before the split.
    key: 'changes',
    schema: z.object({ fontFamily: z.string(), fontSize: z.number().nullable() }),
    ensureLoaded: ready,
    collect: () => changesFontSettings.get(),
    apply: (value) =>
      changesFontSettings.update(value as { fontFamily: string; fontSize: number | null }),
  },
  {
    // The Changes view's diff layout. Each window's view re-reads it on the
    // settings-applied event core fires after an import.
    key: 'changesView',
    schema: z.object({ diffStyle: z.enum(['inline', 'split']) }),
    ensureLoaded: ready,
    collect: () => ({ diffStyle: decodeDiffStyle(read(DIFF_STYLE_KEY)) }),
    apply: (value) => write(DIFF_STYLE_KEY, (value as { diffStyle: string }).diffStyle),
  },
  {
    // The Commands dock's height and command-list width (px).
    key: 'commandsDock',
    schema: z.object({ height: z.number().optional(), listWidth: z.number().optional() }),
    ensureLoaded: ready,
    collect: () => ({
      height: decodeHeight(read(DOCK_HEIGHT_KEY)),
      listWidth: decodeListWidth(read(LIST_WIDTH_KEY)),
    }),
    apply: (value) => {
      const dock = value as { height?: number; listWidth?: number };
      if (dock.height !== undefined) write(DOCK_HEIGHT_KEY, String(dock.height));
      if (dock.listWidth !== undefined) write(LIST_WIDTH_KEY, String(dock.listWidth));
    },
  },
  {
    // Settings › Changes › DRAFTS: the Claude model commit message drafts use
    // ('' = the default; the store drops a name main would refuse).
    key: 'shipDrafts',
    schema: z.object({ model: z.string(), description: z.boolean().optional() }),
    ensureLoaded: ready,
    collect: getDraftSettings,
    apply: (value) => updateDraftSettings(value as Partial<DraftSettings>),
  },
  {
    // Settings › Notifications: desktop alerts + sounds. Same key and shape as
    // before the split, so older exports import; `sound` is loose (the store
    // sanitizes unknown ids back to its default) and the finished-alert fields
    // came later (the store fills defaults for anything missing).
    key: 'notifications',
    schema: z.object({
      enabled: z.boolean(),
      soundEnabled: z.boolean(),
      sound: z.string(),
      finishedNotificationEnabled: z.boolean().optional(),
      finishedSoundEnabled: z.boolean().optional(),
      finishedSound: z.string().optional(),
    }),
    ensureLoaded: ready,
    collect: getNotificationSettings,
    apply: (value) => updateNotificationSettings(value as Partial<NotificationSettings>),
  },
  {
    // Settings › General: the built-in browser and the device tab (each window
    // applies a change when it reloads).
    key: 'builtinTools',
    schema: z.object({ browser: z.boolean().optional(), devices: z.boolean().optional() }),
    ensureLoaded: ready,
    collect: getBuiltinTools,
    apply: (value) => updateBuiltinTools(value as Partial<BuiltinToolsSettings>),
  },
];

export const proSettingsStorageKeys: readonly string[] = settingsKeys.carried;
