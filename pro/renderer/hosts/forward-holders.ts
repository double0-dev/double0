import { agentSessionsCollection } from '@renderer/lib/collections';
import type { ForwardRow } from '../../main/hosts/hosts-ipc';

const SESSION_PTY = /^(?:conversation|setup|commands):([0-9a-f-]{36})(?::|$)/;

/** Who holds a forward, in the user's words: the session behind a terminal where known. */
export function holderText(holder: ForwardRow['holders'][number]): string {
  const sid = holder.ptyId ? SESSION_PTY.exec(holder.ptyId)?.[1] : holder.sessionId;
  const session = sid ? agentSessionsCollection.get(sid) : undefined;
  if (holder.kind === 'manual') return holder.label;
  if (!session) return holder.label;
  return holder.kind === 'agent' ? `${session.label} - agent` : session.label;
}
