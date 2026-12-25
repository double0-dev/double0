import { useEffect, useRef, useState } from 'react';
import { MessagesSquare, Sparkles, Terminal } from 'lucide-react';
import { Input } from '@renderer/components/ui/input';
import { Label } from '@renderer/components/ui/label';
import { useHostStatus } from '@renderer/lib/hosts/host-status';
import type { RuntimeChoice, RuntimeChoiceInput } from '@renderer/lib/session/runtime-choice';
import { cn } from '@renderer/lib/utils';
import { ACP_RUNTIME, CHAT_AGENTS, codexOnHostText } from '../../main/agent-chat/agents';
import { ChatAgentPicker } from './chat-agent-picker';
import { CodexKeyField } from './codex-key-field';

/** How the session runs its agent: in a terminal, or as an ACP agent in a chat view. */
type SessionRuntime = 'terminal' | 'chat';

/** The agent label of a command no preset matches. */
const CUSTOM_AGENT_LABEL = 'Custom';

/**
 * The Chat list's first entries: the user's own CLI in a terminal, followed by
 * the chat view - no Agent SDK, no App Server, their own login
 * ("Codex chat
 * over the CLI").
 */
const CLI_CHATS = [
  { id: 'claude-cli', label: 'Claude Code', command: 'claude' },
  { id: 'codex-cli', label: 'Codex', command: 'codex' },
] as const;
type CliChatEntry = (typeof CLI_CHATS)[number];

/**
 * New session's chat runtime:
 * the "Runs in" row, the chat agent list in place of the templates, the agent
 * command in place of the start command. Core's dialog mounts what this
 * returns (lib/session/runtime-choice.ts).
 */
export function useChatRuntimeChoice({
  open,
  edit,
  machineId,
  machineLabel: hostLabel,
  runOnNewTerminal,
  onSwitch,
}: RuntimeChoiceInput): RuntimeChoice {
  const editing = edit !== null;
  const [runtime, setRuntime] = useState<SessionRuntime>('terminal');
  /** The picked chat agent's name - the session's label - and the command it filled in. */
  const [chatPick, setChatPick] = useState<{ name: string; command: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [startCommand, setStartCommand] = useState('');
  const chat = runtime === 'chat';
  /** Chat over the user's own `claude` / `codex` in a terminal - a terminal session underneath. */
  const cliEntry = chat ? (CLI_CHATS.find((c) => c.id === selectedId) ?? null) : null;
  const cliChat = cliEntry !== null;
  // A session on another machine: ACP chat agents run in its daemon once its
  // runtime says so (`chats`) - the picker then shows each
  // agent's state there.
  const remote = !!machineId;
  const hostStatus = useHostStatus(remote ? machineId : null);
  const acpAgents = !remote || !!hostStatus?.caps?.includes('chats');

  const editRef = useRef(edit);
  editRef.current = edit;
  // The dialog rebuilds `edit` on every render: reset on its values only.
  const editKey = edit ? `${edit.runtime}\0${edit.agent}\0${edit.startCommand}` : null;
  useEffect(() => {
    if (!open) return;
    const current = editRef.current;
    if (current) {
      const command = current.startCommand;
      const editingChat = current.runtime === ACP_RUNTIME;
      setRuntime(editingChat ? 'chat' : 'terminal');
      setChatPick(editingChat ? { name: current.agent, command } : null);
      setStartCommand(command);
      setSelectedId(
        editingChat ? (CHAT_AGENTS.find((a) => a.command === command)?.id ?? null) : null,
      );
    } else {
      setRuntime('terminal');
      setChatPick(null);
      setStartCommand('');
      setSelectedId(null);
    }
  }, [open, editKey]);

  function pickCliChat(entry: CliChatEntry) {
    setSelectedId(entry.id);
    setStartCommand(entry.command);
    setChatPick({ name: entry.label, command: entry.command });
  }
  function switchRuntime(next: SessionRuntime) {
    if (next === runtime) return;
    setRuntime(next);
    onSwitch(next === 'chat');
    // Each runtime starts from its first preset: a terminal command means
    // nothing to the chat runtime and vice versa. Claude through its own CLI
    // first: no Agent SDK, the user's own login.
    if (next === 'chat') pickCliChat(CLI_CHATS[0]);
  }
  function editStartCommand(value: string) {
    setStartCommand(value);
    // The CLI stays the pick through an edit (`claude-personal`, flags): it
    // is still that CLI in a terminal.
    if (cliChat) return;
    // Typing over the picked agent's command makes it a custom agent.
    if (chatPick && value !== chatPick.command) {
      setSelectedId(null);
      setChatPick(null);
    }
  }

  // A chat session has no plain-shell fallback: it needs an agent command.
  // An ACP chat on a host would start its agent on this machine:
  // main refuses it, and Create stays off - a CLI chat (a terminal
  // underneath) runs on the host and stays offered.
  // Editing never launches: a rename of such a session stays possible.
  const chatOnHost = !editing && chat && !cliChat && !acpAgents;
  // The Codex chat runs on the user's OpenAI key, which never leaves this
  // computer: not offered on a host.
  const codexOnHost = !editing && remote && chat && !cliChat && /\bcodex-acp\b/.test(startCommand);
  const hasCommand = startCommand.trim().length > 0;

  const row = (
    <div className="flex flex-col gap-1.5">
      <Label className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium">Runs in</Label>
      <div
        role="radiogroup"
        aria-label="Session runtime"
        className="inline-flex w-fit rounded-md border border-border bg-surface p-0.5"
      >
        {(
          [
            ['terminal', 'Terminal', Terminal],
            ['chat', 'Chat', MessagesSquare],
          ] as const
        ).map(([value, label, Icon]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={runtime === value}
            disabled={editing && runtime !== value}
            onClick={() => switchRuntime(value)}
            className={cn(
              'flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[length:calc(13px*var(--ui-font-scale,1))] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50',
              runtime === value
                ? 'bg-accent text-accent-foreground'
                : 'text-foreground-muted hover:text-foreground',
            )}
          >
            <Icon className="size-3.5" />
            {label}
          </button>
        ))}
      </div>
      <p className="text-xs leading-relaxed text-foreground-muted">
        {cliEntry
          ? `Your own ${cliEntry.label} runs in a terminal tab, as always, and the tab opens as a chat that follows it - prompts and approvals work from the chat. Switch between the two from the tab menu.`
          : chat
            ? 'The agent runs over the Agent Client Protocol and the session opens as a chat - answer questions and approve actions right in the app.'
            : 'The agent CLI runs in a terminal tab, exactly as in your shell.'}
      </p>
    </div>
  );

  const agentFields = (
    <div className="flex flex-col gap-1.5">
      <Label className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium">Agent</Label>
      <div className="flex flex-wrap gap-2">
        {CLI_CHATS.map((entry) => {
          const picked = cliEntry?.id === entry.id;
          return (
            <button
              key={entry.id}
              type="button"
              onClick={() => pickCliChat(entry)}
              aria-pressed={picked}
              className={cn(
                'flex w-fit items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[length:calc(13px*var(--ui-font-scale,1))] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40',
                picked
                  ? 'border-primary bg-accent text-accent-foreground'
                  : 'border-border bg-surface text-foreground hover:border-border-strong',
              )}
            >
              <Sparkles className="size-3.5 text-primary" />
              {entry.label}
              <span className="font-normal text-foreground-muted">· your CLI, in a terminal</span>
            </button>
          );
        })}
      </div>
      {acpAgents && (
        <ChatAgentPicker
          hostId={remote ? machineId : null}
          hostLabel={hostLabel}
          selectedId={selectedId}
          onPick={(agent, command) => {
            setSelectedId(agent.id);
            setStartCommand(command ?? '');
            setChatPick({ name: agent.name, command: command ?? '' });
          }}
        />
      )}
      {chatOnHost && (
        <p
          data-testid="new-session-chat-on-host"
          className="text-[length:calc(12px*var(--ui-font-scale,1))] text-warning"
        >
          {hostStatus?.caps
            ? `Update the runtime on ${hostLabel} to run chat agents there`
            : `Connect ${hostLabel} to run chat agents there`}{' '}
          - pick a CLI chat above, or start a terminal session.
        </p>
      )}
      {codexOnHost && (
        <p
          data-testid="new-session-codex-on-host"
          className="text-[length:calc(12px*var(--ui-font-scale,1))] text-warning"
        >
          {codexOnHostText(hostLabel)}
        </p>
      )}
      {!remote && /\bcodex-acp\b/.test(startCommand) && <CodexKeyField />}
      <p className="text-xs text-foreground-muted">
        Pick an agent - it signs in the way its own CLI does. Any other ACP agent works too: type
        its command below.
      </p>
    </div>
  );

  const commandFields = (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <Label
          htmlFor="start-command"
          className="text-[length:calc(13px*var(--ui-font-scale,1))] font-medium"
        >
          {cliChat ? 'Start command' : 'Agent command'}
        </Label>
      </div>
      <Input
        id="start-command"
        value={startCommand}
        onChange={(e) => editStartCommand(e.target.value)}
        placeholder="opencode acp"
        className="font-mono"
      />
      {cliEntry ? (
        <p className="text-xs leading-relaxed text-foreground-muted">
          How you start {cliEntry.label} in a terminal -{' '}
          <span className="font-mono">{cliEntry.command}</span>, or your own alias.
          {cliEntry.id === 'codex-cli' &&
            ' The first time, trust double0’s hooks in Codex (/hooks) so the chat can follow it.'}
        </p>
      ) : (
        <p className="text-xs leading-relaxed text-foreground-muted">
          Starts the agent speaking ACP on stdio, in the session folder. Prefix env vars as in a
          shell - e.g. <span className="font-mono">CLAUDE_CONFIG_DIR=$HOME/.claude-work</span>.
        </p>
      )}
    </div>
  );

  const footer = (
    <>
      <MessagesSquare className="size-3.5" />
      Opens as a chat in the workspace
    </>
  );

  return {
    active: chat,
    row,
    agentFields,
    commandFields,
    footer,
    agentLabel: chatPick?.name ?? CUSTOM_AGENT_LABEL,
    startCommand,
    blocked: !hasCommand || chatOnHost || codexOnHost,
    launch: {
      runtime: chat && !cliChat ? ACP_RUNTIME : null,
      openInView: cliChat,
      runOnNewTerminal: cliChat && hasCommand && runOnNewTerminal,
    },
  };
}
