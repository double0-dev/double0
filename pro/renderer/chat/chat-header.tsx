import { ChevronDown, SquareTerminal } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { chatActions } from './chat-store';
import { cn } from '@renderer/lib/utils';
import type {
  ChatConfigOption,
  ChatLiveState,
  ChatSideState,
} from '../../main/agent-chat/chat-state';

const STATE_LABEL: Record<ChatLiveState, string> = {
  starting: 'Starting',
  ready: 'Ready',
  running: 'Working',
  'needs-input': 'Needs you',
  error: 'Failed',
  stopped: 'Stopped',
};

const STATE_DOT: Record<ChatLiveState, string> = {
  starting: 'bg-foreground-subtle animate-pulse',
  ready: 'bg-success',
  running: 'bg-primary animate-pulse',
  'needs-input': 'bg-warning',
  error: 'bg-destructive',
  stopped: 'bg-foreground-subtle',
};

/** Agent identity, live state, mode picker and context usage. */
export function ChatHeader({
  sessionId,
  side,
  onShowTerminal,
}: {
  sessionId: string;
  side: ChatSideState;
  /** The chat view over a terminal tab's `claude`: a button back to the terminal. */
  onShowTerminal?: () => void;
}) {
  const agent = side.agent;
  const usage = side.usage;
  const usedPct = usage && usage.size > 0 ? Math.round((usage.used / usage.size) * 100) : null;
  // Pickers talk to a live agent: none while it starts, failed or stopped.
  const connected =
    side.state === 'ready' || side.state === 'running' || side.state === 'needs-input';
  // A dialog the terminal's Claude shows (new MCP servers, the folder's
  // trust) waits on the user as much as a permission does.
  const shown =
    side.screenDialog && (side.state === 'ready' || side.state === 'stopped')
      ? 'needs-input'
      : side.state;
  return (
    <div className="flex h-9 shrink-0 items-center gap-3 border-b border-border bg-muted/40 px-4 text-xs">
      <span className="flex items-center gap-1.5 font-medium text-foreground">
        <span className={cn('size-2 rounded-full', STATE_DOT[shown])} />
        {agent?.title ?? agent?.name ?? (onShowTerminal ? 'Claude Code' : 'Agent')}
        {agent?.version &&
          (onShowTerminal && agent.title === 'Claude Code' && connected ? (
            // The terminal's Claude names its model here: a click opens its own
            // `/model` picker, which the chat shows as a dialog card to answer.
            <button
              type="button"
              title="Change the model"
              className="inline-flex items-center gap-0.5 rounded font-normal text-foreground-subtle hover:text-foreground"
              onClick={() => void chatActions.prompt(sessionId, '/model')}
            >
              {agent.version}
              <ChevronDown className="size-3" />
            </button>
          ) : (
            <span className="font-normal text-foreground-subtle">{agent.version}</span>
          ))}
      </span>
      <span className="text-foreground-muted">{STATE_LABEL[shown]}</span>
      <div className="flex-1" />
      {usedPct !== null && (
        <span
          className="text-foreground-muted"
          title={`${usage!.used.toLocaleString()} of ${usage!.size.toLocaleString()} tokens in context`}
        >
          Context {usedPct}%
          {usage!.cost && ` · ${usage!.cost.amount.toFixed(2)} ${usage!.cost.currency}`}
        </span>
      )}
      {connected &&
        side.configOptions
          // An agent that reports modes gets the mode picker; skip its mirror here.
          .filter((o) => !(side.modes && o.category === 'mode'))
          .map((o) => <ConfigPicker key={o.id} sessionId={sessionId} option={o} />)}
      {connected && side.modes && side.modes.availableModes.length > 1 && (
        <DropdownMenu>
          <DropdownMenuTrigger className="flex items-center gap-1 rounded px-1.5 py-0.5 text-foreground-muted outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring">
            Mode:{' '}
            <span className="font-medium text-foreground">
              {side.modes.availableModes.find((m) => m.id === side.modes!.currentModeId)?.name ??
                side.modes.currentModeId}
            </span>
            <ChevronDown className="size-3" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup
              value={side.modes.currentModeId}
              onValueChange={(modeId) => void chatActions.setMode(sessionId, modeId)}
            >
              {side.modes.availableModes.map((m) => (
                <DropdownMenuRadioItem key={m.id} value={m.id} title={m.description ?? undefined}>
                  {m.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {onShowTerminal && (
        <button
          type="button"
          onClick={onShowTerminal}
          title="Show the terminal this chat follows"
          className={TRIGGER}
        >
          <SquareTerminal className="size-3.5" />
          Terminal
        </button>
      )}
    </div>
  );
}

const TRIGGER =
  'flex items-center gap-1 rounded px-1.5 py-0.5 text-foreground-muted outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring';

/** One agent config option (model, effort, ...): a select, or a toggle. */
function ConfigPicker({ sessionId, option }: { sessionId: string; option: ChatConfigOption }) {
  if (option.type === 'boolean') {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger className={TRIGGER} title={option.description ?? undefined}>
          {option.name}:{' '}
          <span className="font-medium text-foreground">{option.currentValue ? 'On' : 'Off'}</span>
          <ChevronDown className="size-3" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuCheckboxItem
            checked={option.currentValue}
            onCheckedChange={(v) => void chatActions.setConfig(sessionId, option.id, v === true)}
          >
            {option.name}
          </DropdownMenuCheckboxItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }
  // Options come flat or in named groups; both render as one radio list.
  const groups =
    option.options.length > 0 && 'group' in option.options[0]
      ? (option.options as Array<{ group: string; name: string; options: FlatOption[] }>)
      : [{ group: '', name: '', options: option.options as FlatOption[] }];
  const current = groups.flatMap((g) => g.options).find((o) => o.value === option.currentValue);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={TRIGGER} title={option.description ?? undefined}>
        {option.name}:{' '}
        <span className="max-w-[160px] truncate font-medium text-foreground">
          {current?.name ?? option.currentValue}
        </span>
        <ChevronDown className="size-3" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[60vh] overflow-y-auto">
        <DropdownMenuRadioGroup
          value={option.currentValue}
          onValueChange={(value) => void chatActions.setConfig(sessionId, option.id, value)}
        >
          {groups.map((g) => (
            <div key={g.group}>
              {g.name && <DropdownMenuLabel>{g.name}</DropdownMenuLabel>}
              {g.options.map((o) => (
                <DropdownMenuRadioItem
                  key={o.value}
                  value={o.value}
                  title={o.description ?? undefined}
                >
                  {o.name}
                </DropdownMenuRadioItem>
              ))}
            </div>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type FlatOption = { value: string; name: string; description?: string | null };
