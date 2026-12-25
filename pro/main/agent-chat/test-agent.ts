/**
 * Test support (imported by tests only): a scripted ACP agent running
 * in-process over the real SDK, wired to `AcpChat` through its `connect` seam.
 * What it does depends on the prompt text:
 *
 * - `hello`  → "Hi there." and end_turn
 * - `edit`   → a tool call whose input arrives in a status-less update, then a
 *              permission request; allowed → completed + "Edited.", rejected /
 *              cancelled → failed + "Skipped."
 * - `hang`   → waits for session/cancel, then returns `cancelled`
 * - `crash`  → the "process" exits mid-turn
 */
import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentContext,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type CancelNotification,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type SessionNotification,
  type SessionUpdate,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
} from '@agentclientprotocol/sdk/unstable';

type AgentImpl = {
  initialize(p: InitializeRequest): Promise<InitializeResponse>;
  newSession(p: NewSessionRequest): Promise<NewSessionResponse>;
  loadSession(p: LoadSessionRequest): Promise<LoadSessionResponse>;
  authenticate(p: AuthenticateRequest): Promise<AuthenticateResponse>;
  setSessionMode(p: SetSessionModeRequest): Promise<SetSessionModeResponse>;
  setSessionConfigOption(p: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse>;
  cancel(p: CancelNotification): Promise<void>;
  prompt(p: PromptRequest): Promise<PromptResponse>;
};
import type { AgentTransport } from './acp-chat';

export type TestAgentOptions = {
  /** Advertise `loadSession` and replay this history on load. */
  loadSession?: boolean;
  /** Fail `session/new` with this message (e.g. an auth error). */
  newSessionError?: string;
  /** Send `available_commands_update` BEFORE answering `session/new` (some agents do). */
  earlyCommands?: boolean;
  /** Advertise `promptCapabilities.image`. */
  images?: boolean;
};

export type TestAgentHandle = {
  transport: AgentTransport;
  /** Sessions created / loaded, in order. */
  sessions: Array<{ kind: 'new' | 'load'; sessionId: string; cwd: string }>;
  prompts: string[];
  modes: string[];
  /** The content block types of every prompt, in order. */
  blocks: string[][];
  /** `session/set_config_option` calls, as `configId=value`. */
  config: string[];
  killed: () => boolean;
};

export function startTestAgent(opts: TestAgentOptions = {}): TestAgentHandle {
  const toAgent = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  let resolveExit!: (v: { code: number | null; signal: string | null }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => {
    resolveExit = r;
  });
  let killed = false;
  const handle: TestAgentHandle = {
    sessions: [],
    prompts: [],
    modes: [],
    config: [],
    blocks: [],
    killed: () => killed,
    transport: {
      stream: ndJsonStream(toAgent.writable, toClient.readable),
      exited,
      kill: () => {
        killed = true;
        resolveExit({ code: null, signal: 'SIGTERM' });
      },
      stderrTail: () => 'test-agent: stderr tail',
    },
  };
  const cancels = new Map<string, () => void>();
  let model = 'small';
  const configOptions = () => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: model,
      options: [
        { value: 'small', name: 'Small' },
        { value: 'large', name: 'Large' },
      ],
    },
  ];
  let n = 0;

  // The client side of the connection, made below; only used once it exists.
  const conn = {
    sessionUpdate: (p: SessionNotification) => peer.notify('session/update', p),
    requestPermission: (p: RequestPermissionRequest) =>
      peer.request('session/request_permission', p),
  };
  const impl = ((): AgentImpl => {
    const send = (sessionId: string, update: SessionUpdate) =>
      conn.sessionUpdate({ sessionId, update });
    const say = (sessionId: string, text: string) =>
      send(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    return {
      initialize: async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'test-agent', title: 'Test Agent', version: '1.0.0' },
        agentCapabilities: {
          loadSession: opts.loadSession === true,
          promptCapabilities: { image: opts.images === true },
        },
        authMethods: [],
      }),
      newSession: async (params) => {
        if (opts.newSessionError) throw new Error(opts.newSessionError);
        const sessionId = `acp-${++n}`;
        handle.sessions.push({ kind: 'new', sessionId, cwd: params.cwd });
        if (opts.earlyCommands) {
          await send(sessionId, {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'review', description: 'Review the diff' }],
          });
        }
        return {
          sessionId,
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          configOptions: configOptions(),
        };
      },
      loadSession: async (params) => {
        handle.sessions.push({ kind: 'load', sessionId: params.sessionId, cwd: params.cwd });
        // History replay - the host must not log it twice.
        await send(params.sessionId, {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'old prompt' },
        });
        await say(params.sessionId, 'old answer');
        return {};
      },
      authenticate: async () => ({}),
      setSessionMode: async (params) => {
        handle.modes.push(params.modeId);
        return {};
      },
      setSessionConfigOption: async (params) => {
        handle.config.push(`${params.configId}=${String(params.value)}`);
        if (params.configId === 'model' && typeof params.value === 'string') model = params.value;
        return { configOptions: configOptions() };
      },
      cancel: async (params) => {
        cancels.get(params.sessionId)?.();
      },
      prompt: async (params) => {
        const sessionId = params.sessionId;
        const text = params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
        handle.prompts.push(text);
        handle.blocks.push(params.prompt.map((b) => b.type));
        if (text === 'hello') {
          await say(sessionId, 'Hi ');
          await say(sessionId, 'there.');
          return {
            stopReason: 'end_turn',
            usage: { totalTokens: 3, inputTokens: 1, outputTokens: 2 },
          };
        }
        if (text === 'edit') {
          await send(sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            title: 'Edit',
            kind: 'edit',
          });
          await send(sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            rawInput: { file_path: 'a.ts' },
            content: [{ type: 'diff', path: 'a.ts', oldText: 'a', newText: 'b' }],
          });
          const answer = await conn.requestPermission({
            sessionId,
            toolCall: { toolCallId: 't1', title: 'Edit a.ts' },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
            ],
          });
          const allowed =
            answer.outcome.outcome === 'selected' && answer.outcome.optionId === 'allow';
          await send(sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: allowed ? 'completed' : 'failed',
          });
          await say(sessionId, allowed ? 'Edited.' : 'Skipped.');
          return { stopReason: 'end_turn' };
        }
        if (text === 'trailing') {
          // Answers, then one more chunk once the prompt has returned.
          setTimeout(() => void say(sessionId, 'late'), 60);
          await say(sessionId, 'on time');
          return { stopReason: 'end_turn' };
        }
        if (text === 'hang') {
          await say(sessionId, 'Working');
          await new Promise<void>((r) => cancels.set(sessionId, r));
          return { stopReason: 'cancelled' };
        }
        if (text === 'crash') {
          await say(sessionId, 'about to');
          resolveExit({ code: 1, signal: null });
          return new Promise(() => {});
        }
        await say(sessionId, `echo: ${text}`);
        return { stopReason: 'end_turn' };
      },
    };
  })();
  const peer: AgentContext = agent()
    .onRequest('initialize', ({ params }) => impl.initialize(params))
    .onRequest('authenticate', ({ params }) => impl.authenticate(params))
    .onRequest('session/new', ({ params }) => impl.newSession(params))
    .onRequest('session/load', ({ params }) => impl.loadSession(params))
    .onRequest('session/set_mode', ({ params }) => impl.setSessionMode(params))
    .onRequest('session/set_config_option', ({ params }) => impl.setSessionConfigOption(params))
    .onRequest('session/prompt', ({ params }) => impl.prompt(params))
    .onNotification('session/cancel', ({ params }) => impl.cancel(params))
    .connect(ndJsonStream(toClient.writable, toAgent.readable)).client;

  return handle;
}
