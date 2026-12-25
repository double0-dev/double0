import type { PluginOption } from 'vite';

export const PRO_MAIN_BUNDLED_DEPS: string[];
export function mainPlugins(root: string): PluginOption[];
export function mainEntries(root: string): Record<string, string>;
export const NOTICE_DIRS: string[];
