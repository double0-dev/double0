import { useState } from 'react';
import { Loader2, Smartphone } from 'lucide-react';
import { cn } from '@renderer/lib/utils';
import type { DeviceInfoWire } from '../../preload/devices';
import type { DeviceList } from './device-list';

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const TEXT_13 = 'text-[length:calc(13px*var(--ui-font-scale,1))]';

/** A new device tab: pick a simulator, emulator or phone. */
export function DevicePicker({
  devices,
  onPick,
  onActivatePane,
}: {
  devices: DeviceList;
  onPick: (id: string) => void;
  onActivatePane: () => void;
}) {
  const api = window.api?.devices;
  const [booting, setBooting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pick = async (d: DeviceInfoWire): Promise<void> => {
    setError(null);
    if (d.state === 'unauthorized') {
      setError(`Allow USB debugging on ${d.name}, then try again.`);
      return;
    }
    if (d.state !== 'booted') {
      setBooting(d.id);
      const r = await api?.boot(d.id);
      setBooting(null);
      if (r && 'error' in r) {
        setError(r.error);
        return;
      }
    }
    onPick(d.id);
  };

  const groups = [
    { platform: 'ios' as const, title: 'iOS simulators' },
    { platform: 'android' as const, title: 'Android' },
  ];

  return (
    <div
      className="flex size-full justify-center overflow-y-auto bg-background"
      onPointerDown={onActivatePane}
    >
      <div className="flex w-full max-w-md flex-col gap-4 px-6 py-10">
        <div>
          <div className={cn('font-semibold text-foreground', TEXT_13)}>Open a device</div>
          <div className={cn('mt-1 text-foreground-muted', TEXT_12)}>
            A simulator or phone in this tab: use it with the mouse and keyboard, and let agents
            drive it with d0 device.
          </div>
        </div>
        {!devices.loaded && (
          <div className={cn('flex items-center gap-2 text-foreground-muted', TEXT_12)}>
            <Loader2 className="size-3.5 animate-spin" /> Looking for devices…
          </div>
        )}
        {error && (
          <div className={cn('rounded-md bg-muted px-2.5 py-1.5 text-foreground', TEXT_12)}>
            {error}
          </div>
        )}
        {groups.map(({ platform, title }) => {
          const list = devices.list.filter((d) => d.platform === platform);
          const why = devices.unavailable.find((u) => u.platform === platform)?.reason;
          if (!list.length && !why) return null;
          return (
            <section key={platform} className="flex flex-col gap-1">
              <div
                className={cn(
                  'font-medium uppercase tracking-wide text-foreground-subtle',
                  TEXT_11,
                )}
              >
                {title}
              </div>
              {why && !list.length && (
                <div className={cn('text-foreground-muted', TEXT_12)}>{why}</div>
              )}
              {list.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  disabled={booting !== null}
                  onClick={() => void pick(d)}
                  className={cn(
                    'flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-muted disabled:opacity-60',
                    TEXT_12,
                  )}
                >
                  <Smartphone className="size-3.5 shrink-0 text-foreground-subtle" />
                  <span className="flex-1 truncate text-foreground">{d.name}</span>
                  <span className={cn('shrink-0 text-foreground-subtle', TEXT_11)}>
                    {booting === d.id ? (
                      <span className="flex items-center gap-1">
                        <Loader2 className="size-3 animate-spin" /> Starting
                      </span>
                    ) : d.state === 'booted' ? (
                      'Running'
                    ) : d.state === 'unauthorized' ? (
                      'Allow USB debugging'
                    ) : (
                      (d.os ?? '')
                    )}
                  </span>
                </button>
              ))}
            </section>
          );
        })}
        {devices.loaded && !devices.list.length && !devices.unavailable.length && (
          <div className={cn('text-foreground-muted', TEXT_12)}>
            No simulators or devices found. Add a simulator in Xcode, an emulator in Android Studio,
            or connect a phone with USB debugging on.
          </div>
        )}
      </div>
    </div>
  );
}
