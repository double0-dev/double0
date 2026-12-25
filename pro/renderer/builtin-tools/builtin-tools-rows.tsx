import { Button } from '@renderer/components/ui/button';
import { SettingToggleRow } from '@renderer/routes/_app/-components/settings/settings-controls';
import { bootBuiltinTools, updateBuiltinTools, useBuiltinTools } from './settings';

/**
 * Settings › General › Workspace: the built-in browser and the device tab,
 * each on by default. A window registers its tabs when it boots, so a change
 * offers a reload (shells keep running through it). A
 * `RendererExtension.workspaceRows` row.
 */
export function BuiltinToolsRows() {
  const tools = useBuiltinTools();
  const boot = bootBuiltinTools();
  const pending = tools.browser !== boot.browser || tools.devices !== boot.devices;
  return (
    <>
      <SettingToggleRow
        title="Built-in browser"
        description="Open web links and dev servers in browser tabs inside double0, where agents can drive them with d0 browser. Off, links open in your system browser."
        checked={tools.browser}
        onChange={(on) => updateBuiltinTools({ browser: on })}
      />
      <SettingToggleRow
        title="Device tab"
        description="Show iOS simulators and Android devices in a tab, where agents can drive them with d0 device. Off, the tab is gone and run commands no longer target a device."
        checked={tools.devices}
        onChange={(on) => updateBuiltinTools({ devices: on })}
      />
      {pending && (
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground-subtle">
            Applies to each window when it reloads. Reloading keeps every shell running.
          </p>
          <Button
            variant="outline"
            size="sm"
            className="text-[length:calc(13px*var(--ui-font-scale,1))]"
            onClick={() => window.location.reload()}
          >
            Reload now
          </Button>
        </div>
      )}
    </>
  );
}
