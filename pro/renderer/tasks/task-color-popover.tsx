import { useState, type ReactNode } from 'react';
import { CornerDownLeft } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { TASK_COLORS } from './context';
import { cn } from '@renderer/lib/utils';

/**
 * The small "name + color" creation popover the Tasks tool uses for new tags
 * and new columns: a name input and
 * a swatch row with the first color not yet in use preselected - the user only
 * types a name and hits ↵. Built on DropdownMenu (the app has no popover
 * primitive; see StageBubble for the precedent). Besides the presets the row
 * ends in a rainbow swatch opening the native picker, mirroring the Settings
 * accent-color row.
 */
export function NameColorPopover({
  placeholder,
  usedColors,
  onCreate,
  align = 'start',
  children,
}: {
  placeholder: string;
  /** Colors already taken - the preselected swatch is the first free one. */
  usedColors: string[];
  onCreate: (name: string, color: string) => void;
  align?: 'start' | 'end';
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const defaultColor = TASK_COLORS.find((c) => !usedColors.includes(c)) ?? TASK_COLORS[0];
  const color = picked ?? defaultColor;
  const isPreset = TASK_COLORS.some((c) => c === color);

  const submit = (): void => {
    if (!name.trim()) return;
    onCreate(name.trim(), color);
    setOpen(false);
  };

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setName('');
          setPicked(null);
        }
      }}
    >
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        sideOffset={6}
        className="w-60 rounded-lg border-border-strong bg-surface-elevated p-2"
      >
        <div className="flex items-center gap-1.5 rounded-md border border-border bg-input px-2 py-[5px]">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            // The menu's typeahead/arrow handling would swallow typing - keep
            // every key local except Escape (which should still close).
            onKeyDown={(e) => {
              if (e.key === 'Escape') return;
              e.stopPropagation();
              if (e.key === 'Enter') submit();
            }}
            placeholder={placeholder}
            spellCheck={false}
            autoFocus
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-foreground-subtle"
          />
          <CornerDownLeft className="size-3 shrink-0 text-foreground-subtle" />
        </div>
        <div className="flex items-center gap-1.5 px-0.5 pb-0.5 pt-2">
          {TASK_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Color ${c}`}
              aria-pressed={c === color}
              onClick={() => setPicked(c)}
              style={{ backgroundColor: c }}
              className={cn(
                'size-4 rounded-full transition-shadow',
                c === color && 'ring-2 ring-ring ring-offset-2 ring-offset-surface-elevated',
              )}
            />
          ))}
          <div className="h-4 w-px shrink-0 bg-border" />
          <label
            title="Custom color"
            className={cn(
              'relative size-4 cursor-pointer rounded-full transition-shadow',
              !isPreset && 'ring-2 ring-offset-2 ring-offset-surface-elevated',
            )}
            style={{
              background:
                'conic-gradient(#ef4444, #eab308, #22c55e, #06b6d4, #3b82f6, #a855f7, #ef4444)',
              // The selected ring wears the picked color itself (Settings does
              // the same on its custom accent swatch).
              ...(isPreset ? {} : { '--tw-ring-color': color }),
            }}
          >
            <input
              type="color"
              value={color}
              aria-label="Pick a custom color"
              onChange={(e) => setPicked(e.target.value)}
              className="absolute inset-0 size-full cursor-pointer opacity-0"
            />
          </label>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
