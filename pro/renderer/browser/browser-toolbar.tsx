import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  ChevronDown,
  CircleX,
  EllipsisVertical,
  File as FileIcon,
  Globe,
  Laptop,
  Monitor,
  RotateCw,
  Smartphone,
  SquareDashedMousePointer,
  Tablet,
  X,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { addressParts } from '@renderer/lib/url';
import { DEVICE_PRESETS, type DevicePreset } from './devices';
import { isMac } from '@renderer/lib/settings/keyboard-shortcuts';
import { cn } from '@renderer/lib/utils';

// The browser tab's toolbar:
// back / forward / reload, the address (origin bright, path dim; editable on
// focus), the device menu, then Select element, Screenshot, the console badge
// and More.

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

const MOD = isMac ? '⌘' : 'Ctrl+';
const SHIFT = isMac ? '⇧' : 'Shift+';

const DEVICE_ICONS = { smartphone: Smartphone, tablet: Tablet, laptop: Laptop, monitor: Monitor };

function IconButton({
  label,
  title,
  onClick,
  disabled,
  lit,
  children,
}: {
  label: string;
  title?: string;
  onClick?: (e: React.MouseEvent) => void;
  disabled?: boolean;
  lit?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={lit}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors disabled:opacity-40',
        lit
          ? 'bg-muted text-primary'
          : 'text-foreground-muted hover:bg-muted hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

export type ToolbarProps = {
  url: string;
  /**
   * Shown in place of the URL's origin: a forwarded server's `build-box:5173`
   * (its page loads from `127.0.0.1:<local port>`, which editing still shows).
   */
  originLabel?: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** A web page (not the new-tab page or a file) - device, picker and console apply. */
  isPage: boolean;
  device: DevicePreset | null;
  picking: boolean;
  errorCount: number;
  focusAddressToken: number;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
  onNavigate: (input: string) => boolean;
  onDevice: (id: string | null) => void;
  onRotate: () => void;
  onTogglePick: () => void;
  onScreenshot: (copyOnly: boolean) => void;
  onConsole: () => void;
  onDevTools: () => void;
  onOpenExternal: () => void;
  onCopyUrl: () => void;
  onClearData: () => void;
};

export function BrowserToolbar(p: ToolbarProps) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(p.url);
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // ⌘L (and a new, empty tab) put the caret in the address - once per
  // request: a navigation or the tab coming back into view must not pull
  // focus out of the page (review, 2026-10-06).
  const handledToken = useRef(0);
  useEffect(() => {
    if (p.focusAddressToken === 0 || p.focusAddressToken === handledToken.current) return;
    handledToken.current = p.focusAddressToken;
    setText(p.url);
    setEditing(true);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    // The url is read when asked, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.focusAddressToken]);

  useEffect(() => {
    if (!editing) setText(p.url);
  }, [p.url, editing]);

  const parts = addressParts(p.url);
  const isFile = p.url.startsWith('d0-preview:');
  const DeviceIcon = p.device ? DEVICE_ICONS[p.device.icon] : Monitor;

  return (
    // A container: in a narrow pane the device chip drops its name, so the
    // address keeps room to show and type a URL (it was squeezed to nothing).
    <div className="@container flex h-10 shrink-0 items-center gap-1 border-b border-border bg-surface px-2">
      <div className="flex items-center gap-0.5">
        <IconButton label="Back" onClick={p.onBack} disabled={!p.canGoBack}>
          <ArrowLeft className="size-[15px]" />
        </IconButton>
        <IconButton label="Forward" onClick={p.onForward} disabled={!p.canGoForward}>
          <ArrowRight className="size-[15px]" />
        </IconButton>
        {p.loading ? (
          <IconButton label="Stop" onClick={p.onStop}>
            <X className="size-[15px]" />
          </IconButton>
        ) : (
          <IconButton
            label="Reload"
            title={`Reload (${MOD}R)`}
            onClick={p.onReload}
            disabled={!p.url}
          >
            <RotateCw className="size-[15px]" />
          </IconButton>
        )}
      </div>

      <div
        className={cn(
          'flex h-7 min-w-24 flex-1 items-center gap-2 overflow-hidden rounded-md bg-muted px-2.5',
          editing && 'ring-1 ring-ring',
          invalid && 'ring-1 ring-destructive',
        )}
        onClick={() => {
          if (editing) return;
          setEditing(true);
          requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
          });
        }}
      >
        {isFile ? (
          <FileIcon className="size-[13px] shrink-0 text-foreground-subtle" />
        ) : (
          <Globe className="size-[13px] shrink-0 text-foreground-subtle" />
        )}
        {editing ? (
          <input
            ref={inputRef}
            // Mounted only while editing: it takes the caret itself - a
            // focus scheduled before it rendered found nothing (⌘L missed).
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Address"
            value={text}
            spellCheck={false}
            placeholder="localhost:5173"
            onChange={(e) => {
              setText(e.target.value);
              setInvalid(false);
            }}
            onBlur={() => {
              setEditing(false);
              setInvalid(false);
            }}
            onKeyDown={(e) => {
              // ⌘R reloads from here too (the tab's handler is above).
              const mod = isMac ? e.metaKey : e.ctrlKey;
              if (!(mod && !e.shiftKey && !e.altKey && e.code === 'KeyR')) e.stopPropagation();
              if (e.key === 'Enter') {
                if (p.onNavigate(text)) {
                  setEditing(false);
                  inputRef.current?.blur();
                } else setInvalid(true);
              } else if (e.key === 'Escape') {
                setEditing(false);
                inputRef.current?.blur();
              }
            }}
            className={cn(
              'min-w-0 flex-1 bg-transparent font-mono text-foreground outline-none placeholder:text-foreground-subtle',
              TEXT_12,
            )}
          />
        ) : (
          <span
            className={cn('min-w-0 flex-1 truncate font-mono', TEXT_12)}
            title={
              p.originLabel ? `${p.originLabel}, forwarded to ${parts.origin}${parts.path}` : p.url
            }
          >
            {p.url ? (
              <>
                <span className="text-foreground">{p.originLabel || parts.origin}</span>
                <span className={parts.origin ? 'text-foreground-subtle' : 'text-foreground'}>
                  {parts.path}
                </span>
              </>
            ) : (
              <span className="text-foreground-subtle">localhost:5173</span>
            )}
          </span>
        )}
      </div>

      {p.isPage && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Device size"
              title={p.device ? `Device size: ${p.device.label}` : 'Device size'}
              className={cn(
                'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-foreground-muted transition-colors hover:bg-muted hover:text-foreground',
                p.device && 'bg-muted text-foreground',
              )}
            >
              <DeviceIcon className="size-[14px]" />
              {p.device && (
                <>
                  <span className={cn('hidden whitespace-nowrap font-medium @lg:inline', TEXT_12)}>
                    {p.device.label}
                  </span>
                </>
              )}
              <ChevronDown className="size-3 text-foreground-subtle" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[240px]">
            <DeviceItem
              label="Responsive"
              size="fits the pane"
              checked={!p.device}
              onSelect={() => p.onDevice(null)}
            />
            {DEVICE_PRESETS.map((d) => (
              <DeviceItem
                key={d.id}
                label={d.label}
                size={`${d.width} × ${d.height}`}
                checked={p.device?.id === d.id}
                onSelect={() => p.onDevice(d.id)}
              />
            ))}
            {p.device && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={p.onRotate}>Rotate</DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      <div className="flex items-center px-1">
        <div className="h-4 w-px bg-border" />
      </div>
      <IconButton
        label="Select element"
        title={`Select an element to send to the agent (${MOD}${SHIFT}C)`}
        lit={p.picking}
        disabled={!p.isPage}
        onClick={p.onTogglePick}
      >
        <SquareDashedMousePointer className="size-[15px]" />
      </IconButton>
      <IconButton
        label="Screenshot"
        title={`Add a screenshot to the review (${isMac ? '⌥' : 'Alt'}-click copies it)`}
        disabled={!p.url}
        onClick={(e) => p.onScreenshot(e.altKey)}
      >
        <Camera className="size-[15px]" />
      </IconButton>
      {p.errorCount > 0 && (
        <button
          type="button"
          onClick={p.onConsole}
          title={`${p.errorCount} console error${p.errorCount === 1 ? '' : 's'} since this page loaded`}
          className="flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 text-destructive transition-colors hover:bg-muted"
        >
          <CircleX className="size-[13px]" />
          <span className={cn('font-mono font-semibold', TEXT_11)}>
            {p.errorCount > 99 ? '99+' : p.errorCount}
          </span>
        </button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="More"
            title="More"
            className="flex size-6 shrink-0 items-center justify-center rounded-sm text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
          >
            <EllipsisVertical className="size-[15px]" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[200px]">
          <DropdownMenuItem disabled={!p.url} onSelect={p.onDevTools}>
            DevTools
            <span className={cn('ml-auto font-mono text-foreground-subtle', TEXT_11)}>
              {isMac ? '⌥⌘I' : 'Ctrl+Shift+I'}
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!/^https?:/.test(p.url)} onSelect={p.onOpenExternal}>
            Open in system browser
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!p.url} onSelect={p.onCopyUrl}>
            Copy URL
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className={cn('text-foreground-subtle', TEXT_11)}>
            Every browser tab
          </DropdownMenuLabel>
          <DropdownMenuItem onSelect={p.onClearData}>Clear site data</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function DeviceItem({
  label,
  size,
  checked,
  onSelect,
}: {
  label: string;
  size: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem onSelect={onSelect} className={cn(checked && 'bg-muted')}>
      <Check className={cn('size-3.5', checked ? 'text-primary' : 'opacity-0')} />
      <span className="flex-1">{label}</span>
      <span className={cn('font-mono text-foreground-subtle', TEXT_11)}>{size}</span>
    </DropdownMenuItem>
  );
}
