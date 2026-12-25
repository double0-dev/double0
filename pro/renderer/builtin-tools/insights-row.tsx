import { SettingToggleRow } from '@renderer/routes/_app/-components/settings/settings-controls';
import { updateBuiltinTools, useInsightsEnabled } from './settings';

/**
 * Settings › General › "Usage insights":
 * on by default. Off, main reads no agent log and records nothing, and the
 * costs on sidebar rows, today's spend, the drawer's usage line, budgets and
 * the Overview's Insights are gone - live, no reload. What was indexed
 * before stays on disk (Insights' "Clear recorded history" removes it). A `RendererExtension.generalRows` row.
 */
export function InsightsRow() {
  const on = useInsightsEnabled();
  return (
    <SettingToggleRow
      title="Usage insights"
      description="Read the agents' logs on this computer to show what each session and project costs - on sidebar rows, in the status bar, in budgets and in the Overview's Insights. Off, nothing is read or recorded."
      checked={on}
      onChange={(value) => updateBuiltinTools({ insights: value })}
    />
  );
}
