import { describe, expect, it } from 'vitest';
import { StreamProcessor, type StreamChunk } from '@tanstack/ai';
import { CodexRolloutTranslator, codexOutput, codexToolCall, parsePatch } from './codex-rollout';
import { initialChatState, reduceChatState } from './chat-state';

const CWD = '/Users/emma/repo';

function translator() {
  let n = 0;
  return new CodexRolloutTranslator({ threadId: 't', genId: () => `id${++n}`, now: () => 1 });
}

function render(chunks: StreamChunk[]) {
  const p = new StreamProcessor();
  for (const c of chunks) p.processChunk(c);
  p.finalizeStream();
  return p.getMessages().map((m) => ({
    role: m.role,
    parts: m.parts.map((part) => {
      if (part.type === 'text' || part.type === 'thinking') return `${part.type}:${part.content}`;
      if (part.type === 'tool-call') return `tool-call:${part.name}`;
      if (part.type === 'tool-result') return `tool-result:${String(part.content)}`;
      return part.type;
    }),
  }));
}

const side = (chunks: StreamChunk[]) => chunks.reduce(reduceChatState, initialChatState());
const feedAll = (t: CodexRolloutTranslator, lines: unknown[]) => lines.flatMap((l) => t.feed(l));

// Line shapes as Codex 0.160.0 writes them (protocol/src/models.rs, protocol.rs, items.rs).
const line = (type: string, payload: Record<string, unknown>) => ({
  timestamp: '2026-10-05T10:00:00.000Z',
  type,
  payload,
});
const meta = (mode: 'legacy' | 'paginated') =>
  line('session_meta', { id: 'th1', cwd: CWD, source: 'cli', history_mode: mode });
const started = () => line('event_msg', { type: 'task_started', turn_id: 'turn1' });
const context = (model = 'gpt-5.5-codex') =>
  line('turn_context', { turn_id: 'turn1', cwd: CWD, model, approval_policy: 'on-request' });
// The user-role response item: injected context AND the prompt - never read.
const userItem = (text: string) =>
  line('response_item', {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  });
const userLegacy = (message: string) =>
  line('event_msg', { type: 'user_message', message, images: [], local_images: [] });
const userPaginated = (text: string) =>
  line('event_msg', {
    type: 'item_completed',
    thread_id: 'th1',
    turn_id: 'turn1',
    item: { type: 'UserMessage', id: 'i1', content: [{ type: 'text', text, text_elements: [] }] },
  });
const say = (text: string, phase = 'final_answer') =>
  line('response_item', {
    type: 'message',
    role: 'assistant',
    phase,
    content: [{ type: 'output_text', text }],
  });
const exec = (callId: string, cmd: string) =>
  line('response_item', {
    type: 'function_call',
    name: 'exec_command',
    arguments: JSON.stringify({ cmd, workdir: CWD }),
    call_id: callId,
  });
const execOut = (callId: string, code: number, output: string) =>
  line('response_item', {
    type: 'function_call_output',
    call_id: callId,
    output: `Chunk ID: 1a2b\nWall time: 0.0123 seconds\nProcess exited with code ${code}\nOriginal token count: 4\nOutput:\n${output}`,
  });
const done = () =>
  line('event_msg', { type: 'task_complete', turn_id: 'turn1', last_agent_message: null });

describe('CodexRolloutTranslator', () => {
  it('shows a paginated turn: the prompt once, reasoning, a command and the answer', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      context(),
      userItem('<environment_context>\n  <cwd>/Users/emma/repo</cwd>\n</environment_context>'),
      userItem('list the files'),
      userPaginated('list the files'),
      line('response_item', {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Listing the folder.' }],
        encrypted_content: 'x',
      }),
      line('event_msg', {
        type: 'item_completed',
        item: { type: 'Reasoning', id: 'r1', summary_text: ['Listing the folder.'] },
      }),
      exec('call_1', 'ls'),
      execOut('call_1', 0, 'a.txt\nb.txt\n'),
      line('event_msg', {
        type: 'item_completed',
        item: { type: 'CommandExecution', id: 'call_1', command: ['ls'], status: 'completed' },
      }),
      say('Two files.'),
      line('event_msg', {
        type: 'item_completed',
        item: { type: 'AgentMessage', id: 'm1', content: [{ type: 'Text', text: 'Two files.' }] },
      }),
      done(),
    ]);
    // The user-role response items and the duplicate item_completed copies stay out.
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:list the files'] },
      {
        role: 'assistant',
        parts: [
          'thinking:Listing the folder.',
          'tool-call:exec_command',
          'tool-result:a.txt\nb.txt',
          'text:Two files.',
        ],
      },
    ]);
    const s = side(chunks);
    expect(s.tools.call_1).toMatchObject({ title: 'ls', kind: 'execute', status: 'completed' });
    expect(s.agent).toMatchObject({ name: 'Codex', version: 'gpt-5.5-codex' });
    expect(t.inTurn).toBe(false);
  });

  it('shows a legacy turn from its user_message event', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('legacy'),
      started(),
      userItem('hello'),
      userLegacy('hello'),
      say('Hi.'),
      line('event_msg', { type: 'agent_message', message: 'Hi.' }),
      done(),
    ]);
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:hello'] },
      { role: 'assistant', parts: ['text:Hi.'] },
    ]);
  });

  it('marks a command with a non-zero exit as failed', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('run the tests'),
      exec('call_1', 'npm test'),
      execOut('call_1', 1, '1 failing'),
    ]);
    expect(side(chunks).tools.call_1).toMatchObject({ status: 'failed' });
  });

  it('ends an interrupted turn as cancelled, with the aborted call failed', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('sleep'),
      exec('call_1', 'sleep 100'),
      line('response_item', {
        type: 'function_call_output',
        call_id: 'call_1',
        output: 'aborted by user after 2.1s',
      }),
      // The model-visible marker Codex adds - a user-role item, never shown.
      userItem(
        '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>',
      ),
      line('event_msg', { type: 'turn_aborted', turn_id: 'turn1', reason: 'interrupted' }),
    ]);
    expect(side(chunks).tools.call_1).toMatchObject({ status: 'failed' });
    const turn = chunks.find(
      (c) => c.type === 'CUSTOM' && (c as { name: string }).name === 'double0.turn',
    ) as { value: { stopReason: string } } | undefined;
    expect(turn?.value.stopReason).toBe('cancelled');
    expect(t.inTurn).toBe(false);
  });

  it('shows a second prompt in the same turn as a steer, not a new turn', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('write a script'),
      say('Working on it.', 'commentary'),
      userPaginated('use python'),
      say('Done in python.'),
      done(),
    ]);
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:write a script'] },
      { role: 'assistant', parts: ['text:Working on it.'] },
      { role: 'user', parts: ['text:use python'] },
      { role: 'assistant', parts: ['text:Done in python.'] },
    ]);
    // One run for the whole Codex turn.
    expect(chunks.filter((c) => c.type === 'RUN_STARTED')).toHaveLength(1);
  });

  it('shows a patch as per-file diffs and keeps them on the result', () => {
    const t = translator();
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@ function a',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 3;',
      '*** Add File: notes.md',
      '+# Notes',
      '+hello',
      '*** End Patch',
      '',
    ].join('\n');
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('fix it'),
      line('response_item', {
        type: 'custom_tool_call',
        status: 'completed',
        call_id: 'call_p',
        name: 'apply_patch',
        input: patch,
      }),
      line('response_item', {
        type: 'custom_tool_call_output',
        call_id: 'call_p',
        output: 'Success. Updated the following files:\nM src/a.ts\nA notes.md',
      }),
    ]);
    const tool = side(chunks).tools.call_p;
    expect(tool).toMatchObject({ title: 'Edit 2 files', kind: 'edit', status: 'completed' });
    expect(tool.content?.filter((c) => c.type === 'diff')).toEqual([
      {
        type: 'diff',
        path: `${CWD}/src/a.ts`,
        oldText: 'const x = 1;\nconst y = 2;',
        newText: 'const x = 1;\nconst y = 3;',
      },
      { type: 'diff', path: `${CWD}/notes.md`, oldText: null, newText: '# Notes\nhello' },
    ]);
  });

  it('turns update_plan into the plan', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('plan it'),
      line('response_item', {
        type: 'function_call',
        name: 'update_plan',
        call_id: 'call_plan',
        arguments: JSON.stringify({
          plan: [
            { step: 'Read the code', status: 'completed' },
            { step: 'Fix the bug', status: 'in_progress' },
            { step: 'Test', status: 'pending' },
          ],
        }),
      }),
    ]);
    expect(side(chunks).plan).toEqual([
      { content: 'Read the code', status: 'completed', priority: 'medium' },
      { content: 'Fix the bug', status: 'in_progress', priority: 'medium' },
      { content: 'Test', status: 'pending', priority: 'medium' },
    ]);
  });

  it('shows Plan mode’s proposed plan once, from its own item', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('plan the refactor'),
      say('Here it is.\n<proposed_plan>\n1. Split the file\n</proposed_plan>'),
      line('event_msg', {
        type: 'item_completed',
        item: { type: 'Plan', id: 'turn1-plan', text: '1. Split the file' },
      }),
      done(),
    ]);
    // One text part, the plan set apart from the message before it.
    expect(render(chunks)[1].parts).toEqual([
      'text:Here it is.\n\n**Proposed plan**\n\n1. Split the file',
    ]);
  });

  it('reports context use from token_count, only when it moved', () => {
    const t = translator();
    const count = (total: number) =>
      line('event_msg', {
        type: 'token_count',
        info: {
          total_token_usage: { total_tokens: total * 3 },
          last_token_usage: { total_tokens: total },
          model_context_window: 258400,
        },
      });
    const chunks = feedAll(t, [meta('paginated'), count(1200), count(1200), count(5000)]);
    const usage = chunks.filter(
      (c) => c.type === 'CUSTOM' && (c as { name: string }).name === 'double0.usage',
    );
    expect(usage).toHaveLength(2);
    expect(side(chunks).usage).toMatchObject({ used: 5000, size: 258400 });
  });

  it('names MCP calls by server and tool', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('look it up'),
      line('response_item', {
        type: 'function_call',
        namespace: 'mcp__docs',
        name: 'search',
        arguments: '{"q":"x"}',
        call_id: 'call_m',
      }),
    ]);
    expect(side(chunks).tools.call_m).toMatchObject({ title: 'docs: search' });
    expect(t.pendingToolCall('mcp__docs__search', { q: 'x' })).toBe('call_m');
  });

  it('matches a permission request to its open call by command text', () => {
    const t = translator();
    feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('go'),
      exec('call_1', 'git status'),
      exec('call_2', 'curl https://example.com'),
    ]);
    // The request names `Bash` + `command`, never the call id.
    expect(t.pendingToolCall('Bash', { command: 'git status' })).toBe('call_1');
    expect(
      t.pendingToolCall('Bash', {
        command: 'curl https://example.com',
        description: 'network-access example.com',
      }),
    ).toBe('call_2');
    // An unknown command falls back to the latest open command.
    expect(t.pendingToolCall('Bash', { command: 'other' })).toBe('call_2');
    t.feed(execOut('call_2', 0, ''));
    t.feed(execOut('call_1', 0, ''));
    expect(t.pendingToolCall('Bash', { command: 'git status' })).toBeNull();
  });

  it('matches a patch approval by its patch text', () => {
    const t = translator();
    const patch = '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch\n';
    feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('go'),
      line('response_item', {
        type: 'custom_tool_call',
        call_id: 'call_p',
        name: 'apply_patch',
        input: patch,
      }),
    ]);
    expect(t.pendingToolCall('apply_patch', { command: patch })).toBe('call_p');
  });

  it('sets a second message apart from the one before it', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('go'),
      say('Looking.', 'commentary'),
      say('Found it.'),
      done(),
    ]);
    expect(render(chunks)[1].parts).toEqual(['text:Looking.\n\nFound it.']);
  });

  it('closes a failed turn with its error', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('go'),
      line('event_msg', {
        type: 'task_complete',
        turn_id: 'turn1',
        last_agent_message: null,
        error: { message: 'Usage limit reached' },
      }),
    ]);
    expect(side(chunks).error).toBe('Usage limit reached');
    expect(t.inTurn).toBe(false);
  });

  it('skips lines it does not know and malformed payloads', () => {
    const t = translator();
    expect(
      feedAll(t, [
        line('world_state', { full: true }),
        line('response_item', { type: 'function_call' }),
        line('event_msg', { type: 'item_completed' }),
        { nonsense: true },
        null,
      ]),
    ).toEqual([]);
  });
});

describe('parsePatch', () => {
  it('reads updates, moves, adds and deletes', () => {
    const files = parsePatch(
      [
        '*** Begin Patch',
        '*** Update File: a.ts',
        '*** Move to: b.ts',
        '@@',
        '-old',
        '+new',
        '@@ second',
        ' keep',
        '+added',
        '*** End of File',
        '*** Delete File: gone.ts',
        '*** End Patch',
      ].join('\n'),
    );
    expect(files).toEqual([
      {
        path: 'a.ts',
        kind: 'update',
        movePath: 'b.ts',
        hunks: [
          { oldText: 'old', newText: 'new' },
          { oldText: 'keep', newText: 'keep\nadded' },
        ],
      },
      { path: 'gone.ts', kind: 'delete', movePath: null, hunks: [] },
    ]);
  });
});

describe('codexOutput', () => {
  it('strips the command header and reads the exit code', () => {
    expect(
      codexOutput(
        'Chunk ID: 9\nWall time: 1.0 seconds\nProcess exited with code 2\nOutput:\nboom\n',
      ),
    ).toEqual({ text: 'boom', failed: true });
  });

  it('unwraps the older JSON output', () => {
    expect(
      codexOutput(
        JSON.stringify({ output: 'ok', metadata: { exit_code: 0, duration_seconds: 1 } }),
      ),
    ).toEqual({ text: 'ok', failed: false });
  });

  it('reads content-item outputs', () => {
    expect(
      codexOutput([
        { type: 'input_text', text: 'see' },
        { type: 'input_image', image_url: 'data:image/png;base64,AA' },
      ]),
    ).toEqual({ text: 'see\n[image]', failed: false });
  });
});

describe('codexToolCall', () => {
  it('titles a permission request’s command', () => {
    expect(codexToolCall('p', 'Bash', { command: 'rm -rf build' }, CWD)).toMatchObject({
      title: 'rm -rf build',
      kind: 'execute',
    });
  });

  it('reads Windows paths: a drive path is absolute, a relative one joins the cwd', () => {
    // `C:\…` once counted as relative and came out `C:\repo/C:\repo\a.png`.
    const cwd = 'C:\\Users\\emma\\repo';
    expect(
      codexToolCall('v', 'view_image', { path: 'C:\\Users\\emma\\repo\\docs\\a.png' }, cwd),
    ).toMatchObject({
      title: 'View docs\\a.png',
      locations: [{ path: 'C:\\Users\\emma\\repo\\docs\\a.png' }],
    });
    expect(codexToolCall('w', 'view_image', { path: 'b.png' }, cwd)).toMatchObject({
      title: 'View b.png',
      locations: [{ path: 'C:\\Users\\emma\\repo\\b.png' }],
    });
  });

  it('joins a relative path onto a UNC or forward-slash cwd with that cwd’s separator', () => {
    // A UNC cwd came out `\\server\share\repo/b.png` (review, 2026-10-29).
    expect(
      codexToolCall('u', 'view_image', { path: 'b.png' }, '\\\\server\\share\\repo'),
    ).toMatchObject({
      locations: [{ path: '\\\\server\\share\\repo\\b.png' }],
    });
    expect(codexToolCall('f', 'view_image', { path: 'b.png' }, 'C:/Users/emma/repo')).toMatchObject(
      {
        locations: [{ path: 'C:/Users/emma/repo/b.png' }],
      },
    );
  });
});

describe('CodexRolloutTranslator - background work', () => {
  // Shapes read off the 0.165.0 source (core/src/tools/context.rs › response_header,
  // unified_exec/async_watcher.rs, protocol/src/items.rs, agent/control.rs) - not
  // yet seen in a live rollout.
  const lists = (chunks: StreamChunk[]) =>
    chunks
      .filter((c) => c.type === 'CUSTOM' && c.name === 'double0.background')
      .map((c) =>
        (
          c as { value: { tasks: Array<{ id: string; kind: string; title: string }> } }
        ).value.tasks.map((t) => `${t.kind}:${t.id}:${t.title}`),
      );
  const runningOut = (callId: string, session: number) =>
    line('response_item', {
      type: 'function_call_output',
      call_id: callId,
      output: `Chunk ID: 9f\nWall time: 10.0021 seconds\nProcess running with session ID ${session}\nOriginal token count: 12\nOutput:\nready on http://localhost:5173`,
    });
  const call = (callId: string, name: string, args: Record<string, unknown>) =>
    line('response_item', {
      type: 'function_call',
      name,
      arguments: JSON.stringify(args),
      call_id: callId,
    });
  const out = (callId: string, output: string) =>
    line('response_item', { type: 'function_call_output', call_id: callId, output });
  const completed = (item: Record<string, unknown>) =>
    line('event_msg', { type: 'item_completed', thread_id: 'th1', turn_id: 'turn1', item });

  it('lists a command still running when its call returned, until its exit is written - after the turn too', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      userPaginated('start the dev server'),
      exec('call_1', 'pnpm dev'),
      runningOut('call_1', 1000),
      // A command that finished inside its call is never listed.
      exec('call_2', 'ls'),
      execOut('call_2', 0, 'src'),
      done(),
      completed({
        type: 'CommandExecution',
        id: 'call_1',
        process_id: '1000',
        command: ['pnpm', 'dev'],
        status: 'failed',
        exit_code: 1,
      }),
    ]);
    expect(lists(chunks)).toEqual([['shell:call_1:pnpm dev'], []]);
  });

  it('ends a running command when a poll of its session reads its exit (legacy rollouts write no exit item)', () => {
    const t = translator();
    const chunks = feedAll(t, [
      meta('legacy'),
      started(),
      exec('call_1', 'pnpm test'),
      runningOut('call_1', 7),
      call('call_2', 'write_stdin', { session_id: 7, chars: '' }),
      out('call_2', 'Chunk ID: 2\nWall time: 3.1 seconds\nProcess exited with code 0\nOutput:\nok'),
    ]);
    expect(lists(chunks)).toEqual([['shell:call_1:pnpm test'], []]);
  });

  it('lists a v1 subagent from its spawn until the notification of its final status', () => {
    const t = translator();
    const notification = (status: unknown) =>
      line('response_item', {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: `<subagent_notification>\n${JSON.stringify({ agent_path: 'th-child', status })}\n</subagent_notification>`,
          },
        ],
      });
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      call('call_s', 'spawn_agent', { message: 'Review the diff', fork_context: false }),
      out('call_s', JSON.stringify({ agent_id: 'th-child', nickname: 'Ada' })),
      done(),
      notification('running'),
      notification({ completed: 'looks fine' }),
    ]);
    expect(lists(chunks)).toEqual([['agent:th-child:Review the diff'], []]);
    // The notification is Codex's context, never the user's prompt.
    expect(render(chunks).filter((m) => m.role === 'user')).toEqual([]);
  });

  it('lists a v2 subagent between its started and completed activity, and again when woken', () => {
    const t = translator();
    const activity = (kind: string, id: string) =>
      completed({
        type: 'SubAgentActivity',
        id,
        kind,
        agent_thread_id: 'th-2',
        agent_path: '/root/review',
      });
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      call('call_v2', 'spawn_agent', { message: 'Review the diff', task_name: 'review' }),
      out('call_v2', JSON.stringify({ task_name: '/root/review', nickname: 'Ada' })),
      activity('started', 'call_v2'),
      activity('completed', 'subagent-completed-turn9'),
      // A follow-up wakes it under the title it had, not the follow-up call's.
      call('call_f', 'followup_task', { target: '/root/review', message: 'and the tests' }),
      activity('interacted', 'call_f'),
    ]);
    expect(lists(chunks)).toEqual([
      ['agent:/root/review:Review the diff'],
      [],
      ['agent:/root/review:Review the diff'],
    ]);
  });

  it('ends a v2 subagent by its final mail, and forgets everything when Codex exits', () => {
    const t = translator();
    const spawn = [
      call('call_v2', 'spawn_agent', { message: 'Fix the build', task_name: 'build' }),
      out('call_v2', JSON.stringify({ task_name: '/root/build' })),
    ];
    const chunks = feedAll(t, [
      meta('paginated'),
      started(),
      ...spawn,
      line('response_item', {
        type: 'agent_message',
        author: '/root/build',
        recipient: '/root',
        content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nPayload:\ndone' }],
      }),
    ]);
    expect(lists(chunks)).toEqual([['agent:/root/build:Fix the build'], []]);
    feedAll(t, [call('call_x', 'exec_command', { cmd: 'pnpm dev' }), runningOut('call_x', 3)]);
    t.agentExited();
    // A command started after the exit is listed alone: the old one went with Codex.
    const after = feedAll(t, [exec('call_y', 'pnpm test'), runningOut('call_y', 4)]);
    expect(lists(after)).toEqual([['shell:call_y:pnpm test']]);
  });
});
