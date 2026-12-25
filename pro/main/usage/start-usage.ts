import type { StatusLineContext, StatusLineStarted } from '@main/extension';
import { forgetUsageCapture, prepareUsageCapture, registerAgentUsageIpc } from './agent-usage';
import { usageStatusLine } from './status-line';
import { USAGE_CAP, USAGE_EVENTS } from '../../daemon/usage-protocol';

const isUsageEvent = (type: string): boolean => (USAGE_EVENTS as readonly string[]).includes(type);

/**
 * The plan usage popover's main side as
 * `MainExtension.statusLine`: the Claude Code status line every launch here
 * gets (status-line.ts, a capture per tab in `<userData>/agent-usage/`) and
 * the accounts read from the captures, served as `usage:*` (agent-usage.ts).
 * A host's accounts come from its daemon: it watches the captures there and
 * asks the host's own CLIs.
 */
export function startUsage(ctx: StatusLineContext): StatusLineStarted {
  const { hosts } = ctx;
  const dispose = registerAgentUsageIpc({
    ipc: ctx.ipcFor('usage'),
    windows: ctx.windows,
    // Captures of ptys the daemon kept alive stay; the rest are swept.
    liveTerminalIds: ctx.liveTerminalIds,
    hosts: {
      onEvent: (listener) =>
        hosts.onOpEvent((hostId, ev) => {
          if (isUsageEvent((ev as { type: string }).type)) listener(hostId, ev);
        }),
      onAttached: (listener) => hosts.onAttached(listener),
      onRemoved: (listener) => hosts.onHostRemoved(listener),
      state: (hostId) =>
        hosts.status(hostId)?.state !== 'connected'
          ? 'down'
          : hosts.supports(hostId, USAGE_CAP)
            ? 'usage'
            : 'old',
      list: (hostId) => hosts.call(hostId, 'usageList', {}),
      ask: (hostId, args) => hosts.call(hostId, 'usageAsk', args),
      label: (hostId) => hosts.label(hostId) ?? 'the server',
      home: (hostId) => hosts.status(hostId)?.facts?.home ?? null,
    },
  });
  return {
    statusLine: { ...usageStatusLine(prepareUsageCapture), forget: forgetUsageCapture },
    dispose,
  };
}
