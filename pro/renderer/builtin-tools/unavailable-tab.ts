import { DEVICE_TAB_KIND } from '../devices/device-kind';
import { bootBuiltinTools } from './settings';

// The browser slot's tab kind (browser-slot.ts) - a stored name, never renamed.
const BROWSER_TAB_KIND = 'browser';

/**
 * The placeholder over a saved tab whose tool this window booted with off
 * (Settings › General › Workspace). The tab stays in the layout and comes
 * back when the tool is turned on again.
 */
export function unavailableTabNote(
  kind: string,
): { title: string; description: string } | undefined {
  const tools = bootBuiltinTools();
  if (kind === BROWSER_TAB_KIND && !tools.browser)
    return {
      title: 'Built-in browser is off',
      description:
        'Turn it on in Settings › General › Built-in browser to see this tab again, or close it.',
    };
  if (kind === DEVICE_TAB_KIND && !tools.devices)
    return {
      title: 'Device tab is off',
      description:
        'Turn it on in Settings › General › Device tab to see this tab again, or close it.',
    };
  return undefined;
}
