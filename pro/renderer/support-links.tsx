import { SettingActionRow } from '@renderer/routes/_app/-components/settings/settings-controls';
import { PRIVACY_URL, SUPPORT_EMAIL, openExternal, openSupportMail } from './support';

/** The support address as a link that opens a mail draft. */
export function SupportLink({ className }: { className?: string }): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={openSupportMail}
      className={
        className ??
        'text-foreground-muted underline-offset-2 hover:text-foreground hover:underline'
      }
    >
      {SUPPORT_EMAIL}
    </button>
  );
}

/** Settings › General › Support - a `RendererExtension.generalRows` row. */
export function SupportRow(): React.JSX.Element {
  return (
    <SettingActionRow
      title="Support"
      description={
        <>
          A question or a bug to report - write to{' '}
          <SupportLink className="text-primary underline-offset-2 hover:underline" />. No analytics,
          no crash reports - see the{' '}
          <button
            type="button"
            onClick={() => openExternal(PRIVACY_URL)}
            className="text-primary underline-offset-2 hover:underline"
          >
            Privacy Policy
          </button>
          .
        </>
      }
      buttonLabel="Email us…"
      onClick={openSupportMail}
    />
  );
}
