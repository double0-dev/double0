import type { Task } from '../db/collections';

/**
 * The dock filter over local tasks. A task
 * matches when its title, description or one of its tag names contains the
 * text, case-insensitively - a tag is how people group tasks, so typing
 * `infra` finds the infra-tagged ones even when the word appears nowhere else.
 */
export function taskMatches(task: Task, query: string, tagNames: readonly string[] = []): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    task.title.toLowerCase().includes(q) ||
    task.description.toLowerCase().includes(q) ||
    tagNames.some((name) => name.toLowerCase().includes(q))
  );
}

/** Per-column task counts - the `of 12` a column head shows while searching. */
export function countByColumn(tasks: readonly Task[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of tasks) {
    if (t.columnId == null) continue;
    counts.set(t.columnId, (counts.get(t.columnId) ?? 0) + 1);
  }
  return counts;
}
