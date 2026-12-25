import { ipcRenderer } from 'electron';

/**
 * Settings › General › Built-in tools (pro/main/builtin-tools.ts): the browser
 * and device tab switches and usage insights, mirrored into main on boot and on every change so
 * `d0 browser` / `d0 device` and the detected device rows follow them.
 */
export const builtinToolsBridge = {
  set: (value: {
    browser: boolean;
    devices: boolean;
    insights: boolean;
  }): Promise<{ ok?: true; error?: string }> => ipcRenderer.invoke('builtinTools:set', value),
};
