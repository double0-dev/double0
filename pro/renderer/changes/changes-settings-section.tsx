import { useEffect, useState } from 'react';
import { FileCode } from 'lucide-react';
import { Input } from '@renderer/components/ui/input';
import { DRAFT_MODEL_RE, updateDraftSettings, useDraftSettings } from './draft-settings';
import { DEFAULT_MODEL_LABEL, useDraftAvailability } from './ship-drafts';
import {
  DEFAULT_MONO_CSS,
  UI_FONT_FAMILIES,
  resolveUiFontCss,
} from '@renderer/lib/settings/ui-font-settings';
import { CHANGES_BASE_FONT_SIZE, changesFontSettings } from './font';
import {
  FontFamilyField,
  FontSizeField,
  SettingToggleRow,
} from '@renderer/routes/_app/-components/settings/settings-controls';

/** Settings → Changes: font for the tool's content, then the hosting accounts. */
export function ChangesSettingsSection() {
  const settings = changesFontSettings.useValue();
  // The Changes content font is independent of the app font (see
  // ui-font-settings): the preview resolves the setting → built-in mono.
  const previewCss = resolveUiFontCss(settings.fontFamily) ?? DEFAULT_MONO_CSS;
  const previewSize = settings.fontSize ?? CHANGES_BASE_FONT_SIZE;

  return (
    <div className="flex flex-col gap-[18px]">
      <section className="flex flex-col gap-3">
        <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
          FONT
        </h3>
        <div className="flex gap-2.5">
          <FontFamilyField
            value={settings.fontFamily}
            options={UI_FONT_FAMILIES}
            defaultLabel="Default"
            onChange={(fontFamily) => changesFontSettings.update({ fontFamily })}
          />
          <FontSizeField
            value={settings.fontSize}
            defaultLabel="Default"
            onChange={(fontSize) => changesFontSettings.update({ fontSize })}
          />
        </div>
        <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-relaxed text-foreground-subtle">
          Sets the font for the diff body only - the code lines in a file diff. Everything else in
          Changes follows the application font from General; “Default” uses the built-in mono.
        </p>
        <div
          className="flex flex-col overflow-hidden rounded-md border border-border"
          style={{ fontFamily: previewCss, fontSize: previewSize }}
        >
          <div className="flex items-center gap-1.5 border-b border-border bg-surface px-2.5 py-1.5">
            <FileCode className="size-3 shrink-0 text-warning" />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              src/routes/app.tsx
            </span>
            <span className="shrink-0 text-[length:calc(1em_-_1px)] font-bold text-warning">M</span>
          </div>
          <div className="flex flex-col bg-background px-2.5 py-1.5">
            <span className="truncate text-[#60a5fa]">{'@@ -12,3 +12,4 @@'}</span>
            <span className="truncate bg-success/[0.08] text-foreground">
              {'+ const next = resolve(path)'}
            </span>
            <span className="truncate bg-destructive/[0.07] text-foreground-muted">
              {'− const next = path'}
            </span>
          </div>
        </div>
      </section>

      <div className="h-px w-full bg-border" />

      <DraftsSettings />
    </div>
  );
}

const HELP =
  'text-[length:calc(11px*var(--ui-font-scale,1))] leading-relaxed text-foreground-subtle';

/** Settings → Changes → DRAFTS: the model the commit panel's Draft button asks. */
function DraftsSettings() {
  const { model, description } = useDraftSettings();
  const availability = useDraftAvailability(null);
  const [value, setValue] = useState(model);
  useEffect(() => setValue(model), [model]);
  const trimmed = value.trim();
  const invalid = trimmed !== '' && !DRAFT_MODEL_RE.test(trimmed);
  const save = (): void => {
    if (!invalid) updateDraftSettings({ model: trimmed });
  };
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
        DRAFTS
      </h3>
      <p className={HELP}>
        The Draft button in the commit panel asks your own Claude Code to write a commit message
        from the staged changes. It runs under the same Claude login as the session&apos;s agent and
        uses a little of that plan; nothing goes to double0&apos;s servers.
      </p>
      {availability === 'not-installed' && (
        <p role="status" className={HELP}>
          <span className="font-medium text-warning">
            Claude Code is not installed on this computer.
          </span>{' '}
          Drafts need it: install it and sign in, then the Draft button turns on. A project on a
          server uses the Claude Code installed there.
        </p>
      )}
      {availability === 'available' && (
        <p role="status" className={HELP}>
          Claude Code is installed on this computer.
        </p>
      )}
      <SettingToggleRow
        title="Write a description"
        description="Drafts get a short description under the summary. Off: the summary line only."
        checked={description}
        onChange={(next) => updateDraftSettings({ description: next })}
      />
      <label className="flex flex-col gap-1.5">
        <span className="text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
          Model
        </span>
        <Input
          aria-label="Draft model"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              save();
            }
          }}
          placeholder={DEFAULT_MODEL_LABEL}
          spellCheck={false}
          className="font-mono"
        />
      </label>
      <p
        className={
          invalid ? 'text-[length:calc(11px*var(--ui-font-scale,1))] text-destructive' : HELP
        }
      >
        {invalid
          ? 'A model name is letters, digits and . : / - only.'
          : `Any model name or alias Claude Code accepts (haiku, sonnet, opus). Empty uses ${DEFAULT_MODEL_LABEL}, which is quick and light on usage.`}
      </p>
    </section>
  );
}
