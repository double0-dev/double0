import { ipcRenderer } from 'electron';
import type { DetectResult } from '../main/commands/commands';

/** Runnable commands a folder declares - the Commands dock's DETECTED tab
 * (pro/main/commands/command-detect.ts). */
export const commandsBridge = {
  detect: (root: string): Promise<DetectResult> => ipcRenderer.invoke('commands:detect', { root }),
};
