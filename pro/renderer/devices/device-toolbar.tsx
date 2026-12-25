import { Fragment, useEffect, useState, type ComponentType } from 'react';
import { AppWindow, EllipsisVertical, SlidersHorizontal } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { cn } from '@renderer/lib/utils';
import { fitTools } from './device-tools-fit';

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';

/** A toolbar button; `apps` and `settings` are menus of their own. */
export type DeviceTool = {
  key: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  onClick?: () => void;
  disabled?: boolean;
  lit?: boolean;
  menu?: 'apps' | 'settings';
};

const BUTTON =
  'flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors disabled:opacity-40';

function ToolButton({ tool }: { tool: DeviceTool }) {
  const Icon = tool.icon;
  return (
    <button
      type="button"
      aria-label={tool.label}
      aria-pressed={tool.lit}
      title={tool.label}
      disabled={tool.disabled}
      onClick={tool.onClick}
      className={cn(
        BUTTON,
        tool.lit
          ? 'bg-muted text-primary'
          : 'text-foreground-muted hover:bg-muted hover:text-foreground',
      )}
    >
      <Icon className="size-[14px]" />
    </button>
  );
}

/**
 * The device tab's buttons: as many as the toolbar has room for (its
 * `width`), the rest behind "⋮" - Apps and Device settings as submenus there.
 */
export function DeviceTools({
  tools,
  priority,
  width,
  deviceId,
  flash,
}: {
  tools: readonly DeviceTool[];
  priority: readonly string[];
  width: number;
  deviceId: string;
  flash: (text: string) => void;
}) {
  const { shown, overflow } = fitTools(
    tools.map((t) => t.key),
    priority,
    width,
  );
  const byKey = new Map(tools.map((t) => [t.key, t]));
  return (
    <>
      {shown.map((k) => {
        const t = byKey.get(k) as DeviceTool;
        if (t.menu === 'apps') return <AppsMenu key={k} deviceId={deviceId} onError={flash} />;
        if (t.menu === 'settings')
          return <SettingsMenu key={k} deviceId={deviceId} onDone={flash} />;
        return <ToolButton key={k} tool={t} />;
      })}
      {overflow.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="More"
              title="More"
              className={cn(BUTTON, 'text-foreground-muted hover:bg-muted hover:text-foreground')}
            >
              <EllipsisVertical className="size-[14px]" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[200px]">
            {overflow.map((k) => {
              const t = byKey.get(k) as DeviceTool;
              const Icon = t.icon;
              if (t.menu)
                return (
                  <DropdownMenuSub key={k}>
                    <DropdownMenuSubTrigger>
                      <Icon className="size-3.5 text-foreground-muted" />
                      {t.label}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-h-[60vh] min-w-[220px] overflow-y-auto">
                      {t.menu === 'apps' ? (
                        <AppsItems deviceId={deviceId} onError={flash} />
                      ) : (
                        <SettingsItems deviceId={deviceId} onDone={flash} />
                      )}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                );
              return (
                <DropdownMenuItem
                  key={k}
                  disabled={t.disabled}
                  // Out of the menu first: an action that opens UI must not
                  // race the menu closing (CLAUDE.md › Radix).
                  onSelect={() => window.setTimeout(() => t.onClick?.(), 0)}
                >
                  <Icon
                    className={cn('size-3.5', t.lit ? 'text-primary' : 'text-foreground-muted')}
                  />
                  {t.label}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}

/** The device's apps (loaded when shown): launching one also makes the log panel follow it. */
function AppsItems({ deviceId, onError }: { deviceId: string; onError: (t: string) => void }) {
  const api = window.api?.devices;
  const [apps, setApps] = useState<{ id: string; name: string; system?: boolean }[] | null>(null);
  useEffect(() => {
    let live = true;
    void api?.apps(deviceId).then((r) => {
      if (!live) return;
      if ('error' in r) {
        onError(r.error);
        setApps([]);
      } else setApps(r.apps);
    });
    return () => {
      live = false;
    };
  }, [api, deviceId, onError]);
  return (
    <>
      <DropdownMenuLabel className="text-foreground-subtle">Launch</DropdownMenuLabel>
      {apps === null ? (
        <DropdownMenuItem disabled>Loading…</DropdownMenuItem>
      ) : apps.length === 0 ? (
        <DropdownMenuItem disabled>No apps installed yet</DropdownMenuItem>
      ) : (
        apps.map((a, i) => (
          <Fragment key={a.id}>
            {a.system && !apps[i - 1]?.system && (
              <DropdownMenuLabel className="text-foreground-subtle">System apps</DropdownMenuLabel>
            )}
            <DropdownMenuItem
              onSelect={() =>
                void api?.launch(deviceId, a.id).then((r) => 'error' in r && onError(r.error))
              }
            >
              <span className="flex-1 truncate">{a.name}</span>
              <span className={cn('truncate text-foreground-subtle', TEXT_11)}>{a.id}</span>
            </DropdownMenuItem>
          </Fragment>
        ))
      )}
    </>
  );
}

function AppsMenu({ deviceId, onError }: { deviceId: string; onError: (t: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Apps"
          title="Apps"
          className={cn(BUTTON, 'text-foreground-muted hover:bg-muted hover:text-foreground')}
        >
          <AppWindow className="size-[14px]" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[60vh] min-w-[220px] overflow-y-auto">
        <AppsItems deviceId={deviceId} onError={onError} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const TEXT_SIZE_LABELS: [string, string][] = [
  ['small', 'Small'],
  ['default', 'Default'],
  ['large', 'Large'],
  ['larger', 'Larger'],
  ['largest', 'Largest'],
];

/** The settings an app is tested under: appearance, text size, a clean status bar. */
function SettingsItems({ deviceId, onDone }: { deviceId: string; onDone: (t: string) => void }) {
  const api = window.api?.devices;
  const set = (kind: string, value: string, done: string): void => {
    void api?.configure(deviceId, kind, value).then((r) => onDone('error' in r ? r.error : done));
  };
  return (
    <>
      <DropdownMenuLabel className="text-foreground-subtle">Appearance</DropdownMenuLabel>
      <DropdownMenuItem onSelect={() => set('appearance', 'light', 'Light appearance')}>
        Light
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => set('appearance', 'dark', 'Dark appearance')}>
        Dark
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-foreground-subtle">Text size</DropdownMenuLabel>
      {TEXT_SIZE_LABELS.map(([value, label]) => (
        <DropdownMenuItem
          key={value}
          onSelect={() => set('text-size', value, `Text size: ${label}`)}
        >
          {label}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-foreground-subtle">Status bar</DropdownMenuLabel>
      <DropdownMenuItem onSelect={() => set('status-bar', 'clean', 'Clean status bar')}>
        Clean (for screenshots)
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => set('status-bar', 'reset', 'Status bar reset')}>
        Reset
      </DropdownMenuItem>
    </>
  );
}

function SettingsMenu({ deviceId, onDone }: { deviceId: string; onDone: (t: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Device settings"
          title="Device settings"
          className={cn(BUTTON, 'text-foreground-muted hover:bg-muted hover:text-foreground')}
        >
          <SlidersHorizontal className="size-[14px]" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[200px]">
        <SettingsItems deviceId={deviceId} onDone={onDone} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
