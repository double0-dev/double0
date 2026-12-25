import { useEffect, useState } from 'react';
import type { SessionOutcome } from '../../main/usage-insights/outcomes';

/** One session's outcomes, asked once per mount (git and the open request are read on demand). */
export function useSessionOutcomes(sessionIds: string[]): Record<string, SessionOutcome> {
  const [out, setOut] = useState<Record<string, SessionOutcome>>({});
  const key = sessionIds.join(',');
  useEffect(() => {
    const bridge = window.api?.insights;
    if (!bridge || !key) return;
    let alive = true;
    void bridge.outcomes(key.split(',')).then((reply) => {
      if (alive && reply && 'outcomes' in reply) setOut(reply.outcomes);
    });
    return () => {
      alive = false;
    };
  }, [key]);
  return out;
}

/**
 * `12 commits · +340 -20 · #241 open` - only the parts that say something:
 * no commits and no changed lines read as nothing, never "0 commits".
 */
export function outcomeText(o: SessionOutcome | undefined): string | null {
  if (!o) return null;
  const parts: string[] = [];
  if (o.commits) parts.push(`${o.commits} commit${o.commits === 1 ? '' : 's'}`);
  if (o.added != null && o.removed != null && o.added + o.removed > 0)
    parts.push(`+${o.added} -${o.removed}`);
  if (o.request) parts.push(`#${o.request.number} ${o.request.draft ? 'draft' : 'open'}`);
  return parts.length ? parts.join(' · ') : null;
}
