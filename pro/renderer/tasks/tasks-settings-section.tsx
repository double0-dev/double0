import { CircleCheck, GitBranch, Sparkles, SquareCode, SquareTerminal } from 'lucide-react';
import {
  CUSTOM_COMMAND_MAX,
  CUSTOM_TASK_AGENT_ID,
  TASK_AGENTS,
  customTaskAgent,
  resolveTaskAgent,
  taskLaunchLine,
  updateTaskSettings,
  useTaskSettings,
} from './settings';
import { Input } from '@renderer/components/ui/input';
import { cn } from '@renderer/lib/utils';

/** The sample card the preview launches. */
const SAMPLE_PROMPT =
  'Fix login redirect loop\nUsers land back on /login after signing in - the redirect drops the returnTo param.';

/**
 * Settings → Tasks: which agent CLI a task
 * card launches. Nothing in that flow asks before it runs - the card's "Create
 * session" spawns the shell straight away - so the preview spells out the exact
 * command, prompt quoting and all. "Custom command" runs any other harness:
 * the user's own launch line, the prompt where `{prompt}` stands or appended.
 */
export function TasksSettingsSection() {
  const { defaultAgentId, customCommand } = useTaskSettings();
  const customPicked = defaultAgentId === CUSTOM_TASK_AGENT_ID;
  const custom = customTaskAgent(customCommand);
  // What a card launches right now - a blank custom command falls back.
  const agent = customPicked ? (custom ?? TASK_AGENTS[0]) : resolveTaskAgent(defaultAgentId);
  const line = taskLaunchLine(agent.command, SAMPLE_PROMPT);
  const breakAt = line.indexOf('\n');

  return (
    <div className="flex flex-col gap-[18px]">
      <section className="flex flex-col gap-3">
        <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
          DEFAULT AGENT
        </h3>
        <p className="text-xs leading-relaxed text-foreground-subtle">
          Creating a session from a task card starts this agent, and hands it the card’s title,
          description and attached images as the first prompt.
        </p>
        <div className="grid grid-cols-2 gap-2.5">
          {TASK_AGENTS.map((a) => {
            const selected = !customPicked && a.id === agent.id;
            // The same glyphs the workspace tabs use for these sessions.
            const Icon = a.id === 'claude-code' ? Sparkles : SquareTerminal;
            return (
              <button
                key={a.id}
                type="button"
                aria-pressed={selected}
                onClick={() => updateTaskSettings({ defaultAgentId: a.id })}
                className={cn(
                  'flex flex-col items-start gap-2 rounded-md border bg-surface p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40',
                  selected ? 'border-primary' : 'border-border hover:border-border-strong',
                )}
              >
                <span className="flex w-full items-center gap-[7px]">
                  <Icon
                    className={cn(
                      'size-[15px] shrink-0',
                      selected ? 'text-primary' : 'text-foreground-muted',
                    )}
                  />
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground',
                      selected ? 'font-semibold' : 'font-medium',
                    )}
                  >
                    {a.name}
                  </span>
                  {selected && <CircleCheck className="size-[15px] shrink-0 text-primary" />}
                </span>
                <span className="rounded-sm bg-muted px-1.5 py-[3px] font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                  {a.command}
                </span>
                <span className="text-xs leading-relaxed text-foreground-subtle">
                  {a.description}
                </span>
              </button>
            );
          })}
          <div
            className={cn(
              'col-span-2 flex flex-col gap-2 rounded-md border bg-surface p-3 transition-colors',
              customPicked ? 'border-primary' : 'border-border hover:border-border-strong',
            )}
          >
            <button
              type="button"
              aria-pressed={customPicked}
              onClick={() => updateTaskSettings({ defaultAgentId: CUSTOM_TASK_AGENT_ID })}
              className="flex w-full flex-col items-start gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="flex w-full items-center gap-[7px]">
                <SquareCode
                  className={cn(
                    'size-[15px] shrink-0',
                    customPicked ? 'text-primary' : 'text-foreground-muted',
                  )}
                />
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate text-[length:calc(13px*var(--ui-font-scale,1))] text-foreground',
                    customPicked ? 'font-semibold' : 'font-medium',
                  )}
                >
                  Custom command
                </span>
                {customPicked && <CircleCheck className="size-[15px] shrink-0 text-primary" />}
              </span>
              <span className="text-xs leading-relaxed text-foreground-subtle">
                Any other agent CLI. The prompt goes where{' '}
                <code className="font-mono text-foreground-muted">{'{prompt}'}</code> stands,
                otherwise it is added as the last argument.
              </span>
            </button>
            <Input
              aria-label="Custom command"
              value={customCommand}
              maxLength={CUSTOM_COMMAND_MAX}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder="my-agent --model fast {prompt}"
              onFocus={() => {
                if (!customPicked) updateTaskSettings({ defaultAgentId: CUSTOM_TASK_AGENT_ID });
              }}
              onChange={(e) =>
                updateTaskSettings({
                  defaultAgentId: CUSTOM_TASK_AGENT_ID,
                  customCommand: e.target.value,
                })
              }
              className="h-8 font-mono text-[length:calc(12px*var(--ui-font-scale,1))]"
            />
            {customPicked && !custom && (
              <span className="text-xs leading-relaxed text-warning">
                Enter a command - until then cards start {TASK_AGENTS[0].name}.
              </span>
            )}
          </div>
        </div>
      </section>

      <div className="h-px w-full bg-border" />

      <section className="flex flex-col gap-3">
        <h3 className="text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold tracking-[0.8px] text-foreground-subtle">
          WHAT LAUNCHES
        </h3>
        <div className="flex flex-col overflow-hidden rounded-md border border-border bg-background">
          <div className="flex items-center gap-1.5 border-b border-border bg-surface px-2.5 py-1.5">
            <GitBranch className="size-3 shrink-0 text-foreground-subtle" />
            <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
              .worktree/fix-login-redirect
            </span>
          </div>
          <div className="flex gap-[7px] px-3 py-2.5 font-mono text-[length:calc(12px*var(--ui-font-scale,1))] leading-relaxed">
            <span className="shrink-0 text-primary">$</span>
            <span className="flex min-w-0 flex-1 flex-col break-words">
              <span className="text-foreground">{breakAt < 0 ? line : line.slice(0, breakAt)}</span>
              {breakAt >= 0 && (
                <span className="text-foreground-muted">{line.slice(breakAt + 1)}</span>
              )}
            </span>
          </div>
        </div>
      </section>

      <p className="text-xs leading-relaxed text-foreground-subtle">
        Only affects new sessions - a session keeps the agent it was created with. Sessions started
        from the sidebar still use the template you pick in the New session dialog.
      </p>
    </div>
  );
}
