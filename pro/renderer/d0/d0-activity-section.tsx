import { useCallback, useEffect, useMemo, useState } from 'react';
import type { D0ActivityItem } from '../../main/d0/d0-ipc';
import {
  ACTIVITY_PAGE,
  activityLine,
  orderActivity,
  subscribeActivityFeed,
  undoActivity,
} from './d0-activity';

const SECTION_LABEL =
  'text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle';

/**
 * Settings › Agent tools › Recent activity:
 * what agents did through `d0`, per project or all, the ones
 * that can still be undone first, with Undo on each. Main says which can
 * (the row an add made is still there and still the agent's, the one a
 * remove took is still gone).
 */
export function D0ActivitySection({ projectNames }: { projectNames: Map<string, string> }) {
  const [items, setItems] = useState<D0ActivityItem[] | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [project, setProject] = useState('');
  const [shown, setShown] = useState(ACTIVITY_PAGE);
  const load = useCallback(() => {
    const api = window.api?.d0;
    if (!api) return;
    void api.activityList(project || undefined).then((list) => {
      setItems(Array.isArray(list) ? list : []);
    });
  }, [project]);
  useEffect(() => {
    load();
    return subscribeActivityFeed(() => load());
  }, [load]);
  const ordered = useMemo(() => orderActivity(items ?? []), [items]);
  const projectOptions = useMemo(() => [...projectNames.entries()], [projectNames]);

  return (
    <section className="flex flex-col gap-3" aria-label="Recent activity">
      <div className="flex items-center justify-between gap-3">
        <h3 className={SECTION_LABEL}>RECENT ACTIVITY</h3>
        <select
          aria-label="Project"
          value={project}
          onChange={(e) => {
            setProject(e.target.value);
            setShown(ACTIVITY_PAGE);
          }}
          className="rounded border border-border bg-surface px-2 py-0.5 text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground"
        >
          <option value="">All projects</option>
          {projectOptions.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </div>
      {items === null ? null : ordered.length === 0 ? (
        <p className="text-xs text-foreground-subtle">Nothing yet.</p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-surface">
            {ordered.slice(0, shown).map((e) => (
              <li key={e.id} className="flex items-start gap-3 px-4 py-2.5">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="break-words text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
                    {activityLine(e, 'An agent')}
                  </span>
                  <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
                    {[
                      projectNames.get(e.projectId) ?? 'a removed project',
                      new Date(e.at).toLocaleString(),
                      e.undoneAt ? 'undone' : '',
                    ]
                      .filter(Boolean)
                      .join(' - ')}
                  </span>
                  {errors[e.id] && (
                    <span className="text-[length:calc(11px*var(--ui-font-scale,1))] text-destructive">
                      {errors[e.id]}
                    </span>
                  )}
                </div>
                {e.canUndo && (
                  <button
                    type="button"
                    onClick={() => {
                      void undoActivity(e.id).then((err) => {
                        if (err) setErrors((prev) => ({ ...prev, [e.id]: err }));
                        load();
                      });
                    }}
                    className="shrink-0 rounded px-2 py-0.5 text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-primary hover:bg-primary/15"
                  >
                    Undo
                  </button>
                )}
              </li>
            ))}
          </ul>
          {ordered.length > shown && (
            <button
              type="button"
              onClick={() => setShown((n) => n + ACTIVITY_PAGE)}
              className="self-start rounded px-2 py-0.5 text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-primary hover:bg-primary/15"
            >
              Show more ({ordered.length - shown})
            </button>
          )}
        </>
      )}
    </section>
  );
}
