import { useState } from 'react';
import { ArrowUpRight, ChevronDown, Play } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import {
  NOTIFICATION_SOUNDS,
  updateNotificationSettings,
  useNotificationSettings,
  type NotificationSoundId,
} from './settings';
import {
  previewNotificationAlert,
  playNotificationSound,
  openSystemNotificationSettings,
} from './notifications';
import { cn } from '@renderer/lib/utils';
import { SettingToggleRow } from '@renderer/routes/_app/-components/settings/settings-controls';

/**
 * Settings → Notifications:
 * toggle desktop alerts + sounds per alert (needs input / finished),
 * and pick the sounds. The alerts themselves are fired from
 * notifications.ts on session status changes.
 */
export function NotificationsSettingsSection() {
  const settings = useNotificationSettings();
  /** Set when a test alert never reached the OS, or the system settings
   * couldn't be opened - shown in place of the hint. */
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-[18px]">
      <section className="flex flex-col gap-3">
        <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
          WHEN A SESSION NEEDS INPUT
        </h3>
        <SettingToggleRow
          title="Desktop notification"
          description="Show a system notification when a session needs your input."
          checked={settings.enabled}
          onChange={(enabled) => updateNotificationSettings({ enabled })}
        />
        <SettingToggleRow
          title="Sound"
          description="Play a sound when a session needs your input."
          checked={settings.soundEnabled}
          onChange={(soundEnabled) => updateNotificationSettings({ soundEnabled })}
        />
        <div className={cn('flex items-center gap-4', !settings.soundEnabled && 'opacity-60')}>
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
              Alert sound
            </p>
            <p className="text-xs leading-relaxed text-foreground-subtle">
              Played when a session needs your input.
            </p>
          </div>
          <SoundSelect
            value={settings.sound}
            onChange={(sound) => {
              updateNotificationSettings({ sound });
              playNotificationSound(sound);
            }}
          />
        </div>
      </section>

      <div className="h-px w-full bg-border" />

      <section className="flex flex-col gap-3">
        <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
          WHEN A SESSION FINISHES
        </h3>
        <SettingToggleRow
          title="Desktop notification"
          description="Show a system notification when a session finishes and is waiting on you."
          checked={settings.finishedNotificationEnabled}
          onChange={(finishedNotificationEnabled) =>
            updateNotificationSettings({ finishedNotificationEnabled })
          }
        />
        <SettingToggleRow
          title="Sound"
          description="Play a sound when a session finishes a task and is waiting for your reply."
          checked={settings.finishedSoundEnabled}
          onChange={(finishedSoundEnabled) => updateNotificationSettings({ finishedSoundEnabled })}
        />
        <div
          className={cn('flex items-center gap-4', !settings.finishedSoundEnabled && 'opacity-60')}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
              Finished sound
            </p>
            <p className="text-xs leading-relaxed text-foreground-subtle">
              Played when a session is done and waiting on you.
            </p>
          </div>
          <SoundSelect
            value={settings.finishedSound}
            onChange={(finishedSound) => {
              updateNotificationSettings({ finishedSound });
              playNotificationSound(finishedSound);
            }}
          />
        </div>
      </section>

      <div className="h-px w-full bg-border" />

      <section className="flex flex-col gap-3">
        <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
          TEST
        </h3>
        <div className="flex items-center gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <p className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium text-foreground">
              Send a test alert
            </p>
            <p className="text-xs leading-relaxed text-foreground-subtle">
              Uses the settings above - a desktop notification, the alert sound, or both.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={!settings.enabled && !settings.soundEnabled}
            onClick={() => {
              void previewNotificationAlert(settings.sound).then((r) => setNotice(r.error ?? null));
            }}
            className="gap-1.5 text-[length:calc(13px*var(--ui-font-scale,1))]"
          >
            <Play className="size-3.5" />
            Test
          </Button>
        </div>
        {/* The alert reaching the OS is all we can observe - every desktop
            withholds banners under its own rules (a Focus / Do Not Disturb
            mode, a shared screen) and reports nothing back, so point at the
            system settings rather than claim the test succeeded. A failed
            hand-off, or a system with no settings URL to open, replaces the
            hint. */}
        <div className="flex items-center gap-4">
          <p
            className={cn(
              'min-w-0 flex-1 text-xs leading-relaxed',
              notice ? 'text-destructive' : 'text-foreground-subtle',
            )}
          >
            {notice ??
              'Not seeing alerts? Your system can mute them during Focus or Do Not Disturb, or while your screen is shared.'}
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void openSystemNotificationSettings().then((r) => setNotice(r.error ?? null));
            }}
            className="gap-1.5 text-[length:calc(13px*var(--ui-font-scale,1))]"
          >
            Open system settings
            <ArrowUpRight className="size-3.5" />
          </Button>
        </div>
      </section>
    </div>
  );
}

/** Native select for the alert sound, styled to match the font selects. */
function SoundSelect({
  value,
  onChange,
}: {
  value: NotificationSoundId;
  onChange: (value: NotificationSoundId) => void;
}) {
  return (
    <div className="relative w-[130px]">
      <select
        value={value}
        aria-label="Alert sound"
        onChange={(e) => onChange(e.target.value as NotificationSoundId)}
        className="h-8 w-full appearance-none rounded-md border border-border bg-input pl-2.5 pr-8 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
      >
        {NOTIFICATION_SOUNDS.map((s) => (
          <option key={s.id} value={s.id}>
            {s.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-muted" />
    </div>
  );
}
