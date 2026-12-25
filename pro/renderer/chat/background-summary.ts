import type { ChatBackgroundKind, ChatBackgroundTask } from '../../main/agent-chat/chat-state';

const NOUNS: Record<ChatBackgroundKind, [string, string]> = {
  agent: ['background agent', 'background agents'],
  shell: ['shell', 'shells'],
  monitor: ['monitor', 'monitors'],
  task: ['background task', 'background tasks'],
};
const ORDER: ChatBackgroundKind[] = ['agent', 'shell', 'monitor', 'task'];

/**
 * The background strip's one line (background-panel.tsx): what runs, by kind -
 * `1 background agent · 2 shells running`. With the turn over and only agents
 * left it reads as the terminal does: `Waiting for 1 background agent to
 * finish` (the agent picks up again when they report). Empty for no tasks.
 */
export function backgroundSummary(tasks: readonly ChatBackgroundTask[], idle: boolean): string {
  const counts = new Map<ChatBackgroundKind, number>();
  for (const t of tasks) counts.set(t.kind, (counts.get(t.kind) ?? 0) + 1);
  const parts = ORDER.flatMap((kind) => {
    const n = counts.get(kind) ?? 0;
    return n > 0 ? [`${n} ${NOUNS[kind][n === 1 ? 0 : 1]}`] : [];
  });
  if (parts.length === 0) return '';
  if (idle && counts.size === 1 && counts.has('agent')) return `Waiting for ${parts[0]} to finish`;
  return `${parts.join(' · ')} running`;
}
