import { useRunningCommands } from './commands-running';

/** The rail's play button: a green dot while any of the session's commands
 * runs, the panel open or not - drawn like the Changes tab's unpushed dot. */
export function CommandsRailBadge({ sessionId }: { sessionId: string | null }) {
  const count = useRunningCommands(sessionId);
  if (count === 0) return null;
  const label = `${count} command${count === 1 ? '' : 's'} running`;
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className="absolute left-[25px] top-[3px] size-2 rounded-full bg-success ring-[1.5px] ring-surface"
    />
  );
}
