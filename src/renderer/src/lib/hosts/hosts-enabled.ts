import { rendererExtension } from '@renderer/lib/extension/registry';

/** Whether this build has remote hosts (Pro) - an app without extensions' sessions all run on this computer. */
export function hostsEnabled(): boolean {
  return rendererExtension().hosts !== undefined;
}
