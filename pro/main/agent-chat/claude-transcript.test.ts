import { describe, expect, it } from 'vitest';
import { StreamProcessor, type StreamChunk } from '@tanstack/ai';
import {
  ClaudeTranscriptTranslator,
  claudeToolCall,
  editDiff,
  rewriteTranscriptCwd,
  unwrapPastes,
} from './claude-transcript';
import { initialChatState, reduceChatState } from './chat-state';

const CWD = '/Users/emma/repo';

function translator() {
  let n = 0;
  return new ClaudeTranscriptTranslator({
    threadId: 't',
    genId: () => `id${++n}`,
    cwd: CWD,
    now: () => 1,
  });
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

let uuid = 0;
// Entry shapes as Claude Code 2.1.288 writes them, trimmed to what is read.
const prompt = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'user',
  uuid: `u${++uuid}`,
  isSidechain: false,
  origin: { kind: 'human' },
  message: { role: 'user', content: text },
  ...extra,
});
const assistant = (block: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'assistant',
  uuid: `u${++uuid}`,
  isSidechain: false,
  message: { id: 'msg_1', role: 'assistant', content: [block] },
  ...extra,
});
const result = (
  id: string,
  content: unknown,
  extra: Record<string, unknown> = {},
  isError = false,
) => ({
  type: 'user',
  uuid: `u${++uuid}`,
  isSidechain: false,
  message: {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) },
    ],
  },
  ...extra,
});
const turnEnd = () => ({ type: 'system', subtype: 'turn_duration', uuid: `u${++uuid}` });

describe('ClaudeTranscriptTranslator', () => {
  it('replays a turn as one user + one assistant message, ending at turn_duration', () => {
    const t = translator();
    const chunks = [
      prompt('run the tests'),
      assistant({ type: 'thinking', thinking: '', signature: 'x' }),
      assistant({ type: 'text', text: 'Running them.' }),
      assistant({ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'pnpm test' } }),
      result('toolu_1', 'All 12 passed'),
      assistant({ type: 'text', text: 'All green.' }),
      { type: 'system', subtype: 'stop_hook_summary', uuid: 'x1' },
      turnEnd(),
    ].flatMap((e) => t.feed(e));
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:run the tests'] },
      {
        role: 'assistant',
        parts: [
          'text:Running them.',
          'tool-call:Bash',
          'tool-result:All 12 passed',
          'text:All green.',
        ],
      },
    ]);
    const s = side(chunks);
    expect(s.state).toBe('ready');
    expect(s.tools.toolu_1).toMatchObject({
      kind: 'execute',
      title: 'pnpm test',
      status: 'completed',
    });
    expect(t.inTurn).toBe(false);
  });

  it('leaves the last turn open while Claude works on it', () => {
    const t = translator();
    const chunks = [prompt('go'), assistant({ type: 'text', text: 'On it.' })].flatMap((e) =>
      t.feed(e),
    );
    expect(t.inTurn).toBe(true);
    expect(side(chunks).state).toBe('running');
    // The watcher closes it once Claude is gone.
    expect(side([...chunks, ...t.closeTurn()]).state).toBe('ready');
  });

  it('shows an edit as the whole-file diff once the result carries the original', () => {
    const t = translator();
    const input = { file_path: `${CWD}/src/a.ts`, old_string: 'b', new_string: 'B' };
    const chunks = [
      prompt('capitalise b'),
      assistant({ type: 'tool_use', id: 'toolu_2', name: 'Edit', input }),
    ].flatMap((e) => t.feed(e));
    // Before the result: the fragment from the input.
    expect(side(chunks).tools.toolu_2).toMatchObject({
      title: 'Edit src/a.ts',
      kind: 'edit',
      content: [{ type: 'diff', path: `${CWD}/src/a.ts`, oldText: 'b', newText: 'B' }],
      locations: [{ path: `${CWD}/src/a.ts`, line: null }],
    });
    const done = t.feed(
      result('toolu_2', 'The file has been updated.', {
        toolUseResult: { filePath: `${CWD}/src/a.ts`, originalFile: 'a\nb\nc\n' },
      }),
    );
    const tool = side([...chunks, ...done]).tools.toolu_2;
    expect(tool.status).toBe('completed');
    expect(tool.content?.[0]).toEqual({
      type: 'diff',
      path: `${CWD}/src/a.ts`,
      oldText: 'a\nb\nc\n',
      newText: 'a\nB\nc\n',
    });
  });

  it('marks a failed tool call failed', () => {
    const t = translator();
    const chunks = [
      prompt('read it'),
      assistant({ type: 'tool_use', id: 'toolu_3', name: 'Read', input: { file_path: '/etc/x' } }),
      result('toolu_3', 'File does not exist.', {}, true),
    ].flatMap((e) => t.feed(e));
    expect(side(chunks).tools.toolu_3).toMatchObject({ status: 'failed', title: 'Read /etc/x' });
  });

  it('closes the turn as cancelled when the user interrupts', () => {
    const t = translator();
    const chunks = [
      prompt('long task'),
      assistant({ type: 'tool_use', id: 'toolu_4', name: 'Bash', input: { command: 'sleep 99' } }),
      {
        type: 'user',
        uuid: 'int',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_4', content: 'Interrupted', is_error: true },
            { type: 'text', text: '[Request interrupted by user for tool use]' },
          ],
        },
      },
    ].flatMap((e) => t.feed(e));
    expect(t.inTurn).toBe(false);
    const turn = chunks.find((c) => c.type === 'CUSTOM' && c.name === 'double0.turn');
    expect((turn as { value: { stopReason: string } }).value.stopReason).toBe('cancelled');
  });

  it('skips what the user never sees: meta, sidechain, compact summary, task notifications', () => {
    const t = translator();
    const chunks = [
      prompt('caveat', { isMeta: true }),
      prompt('subagent prompt', { isSidechain: true }),
      prompt('summary of before', { isCompactSummary: true }),
      prompt('<task-notification>done</task-notification>', {
        origin: { kind: 'task-notification' },
      }),
      { type: 'queue-operation', operation: 'enqueue' },
      { type: 'attachment', uuid: 'att' },
    ].flatMap((e) => t.feed(e));
    expect(render(chunks)).toEqual([]);
  });

  it("says when a background task the turn left running finished, as a notice - never as the user's prompt", () => {
    const t = translator();
    const note = (status: string, summary: string) =>
      prompt(
        `<task-notification>\n<task-id>bl2</task-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`,
        { origin: { kind: 'task-notification', producer: 'session-task' } },
      );
    const chunks = [
      note('completed', 'Background command "npm test" completed (exit code 0)'),
      note('failed', 'Background command "deploy" failed (exit code 1)'),
    ].flatMap((e) => t.feed(e));
    const notices = chunks.filter((c) => c.type === 'CUSTOM' && c.name === 'double0.notice');
    expect(notices.map((c) => (c as { value: unknown }).value)).toEqual([
      {
        severity: 'info',
        title: 'Background command "npm test" completed (exit code 0)',
        description: null,
      },
      {
        severity: 'warning',
        title: 'Background command "deploy" failed (exit code 1)',
        description: null,
      },
    ]);
    expect(render(chunks)).toEqual([]);
  });

  it('shows a slash command and its output as a finished turn', () => {
    const t = translator();
    const chunks = [
      {
        type: 'system',
        subtype: 'local_command',
        uuid: 'c1',
        content: '<command-name>/model</command-name>\n<command-args>opus</command-args>',
      },
      {
        type: 'system',
        subtype: 'local_command',
        uuid: 'c2',
        content:
          '<local-command-stdout>Set model to \u001b[1mOpus\u001b[22m</local-command-stdout>',
      },
    ].flatMap((e) => t.feed(e));
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:/model opus'] },
      { role: 'assistant', parts: ['text:Set model to Opus'] },
    ]);
    expect(t.inTurn).toBe(false);
  });

  it('carries pasted images with the prompt', () => {
    const t = translator();
    const chunks = t.feed({
      type: 'user',
      uuid: 'img',
      origin: { kind: 'human' },
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
          { type: 'text', text: 'what is this?' },
        ],
      },
    });
    expect(render(chunks)).toEqual([{ role: 'user', parts: ['text:what is this?'] }]);
    expect(Object.values(side(chunks).attachments)).toEqual([
      [{ mimeType: 'image/png', data: 'iVBOR' }],
    ]);
  });

  it('turns TodoWrite into the plan and an ai-title into the title', () => {
    const t = translator();
    const chunks = [
      prompt('plan it'),
      assistant({
        type: 'tool_use',
        id: 'toolu_5',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'Write the test', status: 'completed', activeForm: 'Writing' },
            { content: 'Fix the bug', status: 'in_progress', activeForm: 'Fixing' },
          ],
        },
      }),
      { type: 'ai-title', aiTitle: 'Fix the flaky test' },
    ].flatMap((e) => t.feed(e));
    const s = side(chunks);
    expect(s.plan.map((p) => [p.content, p.status])).toEqual([
      ['Write the test', 'completed'],
      ['Fix the bug', 'in_progress'],
    ]);
    expect(s.title).toBe('Fix the flaky test');
  });

  it('ignores an entry it has already seen', () => {
    const t = translator();
    const entry = prompt('once');
    expect(t.feed(entry).length).toBeGreaterThan(0);
    expect(t.feed(entry)).toEqual([]);
  });

  it('finds the open tool call a permission request is about', () => {
    const t = translator();
    const input = { command: 'rm -rf build' };
    [prompt('clean'), assistant({ type: 'tool_use', id: 'toolu_6', name: 'Bash', input })].forEach(
      (e) => t.feed(e),
    );
    expect(t.pendingToolCall('Bash', { command: 'rm -rf build' })).toBe('toolu_6');
    expect(t.pendingToolCall('Bash', { command: 'ls' })).toBeNull();
    t.feed(result('toolu_6', 'ok'));
    expect(t.pendingToolCall('Bash', input)).toBeNull();
  });
});

describe('pasted text in a prompt', () => {
  // Claude Code records a paste wrapped in `<pasted_content id="…">` tags
  // (the closing tag repeats the id); the chat showed them around a pasted
  // link, though the user typed none of it.
  const pasted = (id: string, body: string) =>
    `<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">`;

  it('shows a pasted prompt without the wrapper, the text around it kept', () => {
    const t = translator();
    const text = `\n\n${pasted('5d98', 'https://example.com/p/acme\n\nwrite the page')}\n\nand ${pasted('ab12', 'one more')} too`;
    const chunks = t.feed(prompt(text));
    expect(render(chunks)).toEqual([
      {
        role: 'user',
        parts: ['text:https://example.com/p/acme\n\nwrite the page\n\nand one more too'],
      },
    ]);
  });

  it('unwraps a paste in a prompt sent with an image and in one queued mid-turn', () => {
    const t = translator();
    const chunks = [
      prompt([
        { type: 'text', text: pasted('aa11', 'see the link') },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
      ] as unknown as string),
      {
        type: 'attachment',
        uuid: 'qp',
        attachment: {
          type: 'queued_command',
          prompt: pasted('bb22', 'also this'),
          origin: { kind: 'human' },
        },
      },
    ].flatMap((e) => t.feed(e));
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:see the link'] },
      { role: 'user', parts: ['text:also this'] },
    ]);
  });

  it('lists a queued paste without the wrapper', () => {
    const t = translator();
    t.feed(prompt('long task'));
    t.feed({
      type: 'queue-operation',
      operation: 'enqueue',
      content: pasted('cc33', 'queued link'),
    });
    expect(t.queued()).toEqual(['queued link']);
    // `remove` names the raw entry: it still finds it.
    t.feed({
      type: 'queue-operation',
      operation: 'remove',
      content: pasted('cc33', 'queued link'),
    });
    expect(t.queued()).toEqual([]);
  });

  it('keeps text that only mentions the tag', () => {
    expect(unwrapPastes('what does <pasted_content> mean?')).toBe(
      'what does <pasted_content> mean?',
    );
  });
});

describe('ClaudeTranscriptTranslator - the input queue', () => {
  const op = (operation: string, content?: string) => ({
    type: 'queue-operation',
    operation,
    ...(content !== undefined ? { content } : {}),
  });

  it("follows Claude's queue: typed while it works, taken at the next turn", () => {
    const t = translator();
    const chunks = [
      prompt('long task'),
      op('enqueue', 'and add tests'),
      op('enqueue', 'then commit'),
      op('dequeue'),
      op('remove', 'then commit'),
    ].flatMap((e) => t.feed(e));
    const queues = chunks
      .filter((c) => c.type === 'CUSTOM' && c.name === 'double0.queue')
      .map((c) => (c as { value: { items: string[] } }).value.items);
    expect(queues).toEqual([
      ['and add tests'],
      ['and add tests', 'then commit'],
      ['then commit'],
      [],
    ]);
    expect(side(chunks).queue).toEqual([]);
  });

  it("never lists Claude's own hand-backs as queued prompts", () => {
    // 2.1.321 queues a subagent's report and its task's notification while a
    // turn runs; shown, the raw `<task-notification>` XML sat above the
    // input as QUEUED. They still count for `dequeue`, which takes the oldest.
    const t = translator();
    const note =
      '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>';
    const chunks = [
      prompt('long task'),
      op('enqueue', '<agent-message from="a1">\n[Subagent hand-back] done'),
      op('enqueue', note),
      op('enqueue', 'and add tests'),
      op('dequeue'),
      op('remove', note),
      op('remove', 'and add tests'),
    ].flatMap((e) => t.feed(e));
    const queues = chunks
      .filter((c) => c.type === 'CUSTOM' && c.name === 'double0.queue')
      .map((c) => (c as { value: { items: string[] } }).value.items);
    expect(queues).toEqual([['and add tests'], []]);
    t.feed(op('enqueue', note));
    expect(t.queued()).toEqual([]);
  });

  it('shows a prompt taken in mid-turn where it landed, the turn running on', () => {
    const t = translator();
    const chunks = [
      prompt('refactor'),
      assistant({ type: 'tool_use', id: 'toolu_m', name: 'Bash', input: { command: 'ls' } }),
      {
        type: 'attachment',
        uuid: 'qc',
        attachment: { type: 'queued_command', prompt: 'also fix lint', origin: { kind: 'human' } },
      },
      result('toolu_m', 'a b'),
      assistant({ type: 'text', text: 'Fixed lint too.' }),
      turnEnd(),
    ].flatMap((e) => t.feed(e));
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:refactor'] },
      { role: 'assistant', parts: ['tool-call:Bash', 'tool-result:a b'] },
      { role: 'user', parts: ['text:also fix lint'] },
      { role: 'assistant', parts: ['text:Fixed lint too.'] },
    ]);
    expect(side(chunks).tools.toolu_m.status).toBe('completed');
  });

  it('shows a prompt with a pasted image taken in mid-turn', () => {
    // Its `prompt` is content blocks, not a string: read as a string it was
    // dropped, and the chat never showed the message (CLI 2.1.319).
    const t = translator();
    const chunks = [
      prompt('refactor'),
      assistant({ type: 'tool_use', id: 'toolu_m', name: 'Bash', input: { command: 'ls' } }),
      {
        type: 'attachment',
        uuid: 'qi',
        attachment: {
          type: 'queued_command',
          prompt: [
            { type: 'text', text: '[Image #6] the current screen' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
          ],
          origin: { kind: 'human' },
        },
      },
      result('toolu_m', 'a b'),
      assistant({ type: 'text', text: 'Looking at it.' }),
    ].flatMap((e) => t.feed(e));
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:refactor'] },
      { role: 'assistant', parts: ['tool-call:Bash', 'tool-result:a b'] },
      { role: 'user', parts: ['text:[Image #6] the current screen'] },
      { role: 'assistant', parts: ['text:Looking at it.'] },
    ]);
    expect(Object.values(side(chunks).attachments)).toEqual([
      [{ mimeType: 'image/png', data: 'iVBOR' }],
    ]);
  });
});

describe('claudeToolCall', () => {
  it('names the tool by what it does', () => {
    expect(claudeToolCall('a', 'Grep', { pattern: 'TODO' }, CWD)).toMatchObject({
      kind: 'search',
      title: 'Search TODO',
    });
    expect(
      claudeToolCall('b', 'Write', { file_path: `${CWD}/n.md`, content: 'hi' }, CWD),
    ).toMatchObject({
      kind: 'edit',
      title: 'Write n.md',
      content: [{ type: 'diff', path: `${CWD}/n.md`, oldText: null, newText: 'hi' }],
    });
    expect(claudeToolCall('c', 'mcp__github__get_issue', {}, CWD).title).toBe('github: get_issue');
    // A skill by its name, as the terminal shows `Skill(verify)`.
    expect(claudeToolCall('d', 'Skill', { skill: 'verify' }, CWD).title).toBe('Skill: verify');
    expect(claudeToolCall('e', 'Skill', {}, CWD).title).toBe('Skill');
  });

  it('titles a Windows file path relative to the session folder', () => {
    // Claude on Windows reports `C:\…` paths; a `/`-only check showed them whole.
    const cwd = 'C:\\Users\\emma\\repo';
    expect(
      claudeToolCall('d', 'Read', { file_path: 'C:\\Users\\emma\\repo\\src\\a.ts' }, cwd).title,
    ).toBe('Read src\\a.ts');
    expect(
      claudeToolCall('e', 'Read', { file_path: 'C:\\Users\\emma\\repo-docs\\a.md' }, cwd).title,
    ).toBe('Read C:\\Users\\emma\\repo-docs\\a.md');
  });
});

describe('editDiff', () => {
  it('applies every MultiEdit edit, and gives up when an edit does not apply', () => {
    const input = {
      file_path: '/f',
      edits: [
        { old_string: 'one', new_string: '1' },
        { old_string: 'two', new_string: '2', replace_all: true },
      ],
    };
    expect(editDiff('MultiEdit', input, { originalFile: 'one two two' })).toEqual({
      type: 'diff',
      path: '/f',
      oldText: 'one two two',
      newText: '1 2 2',
    });
    expect(editDiff('MultiEdit', input, { originalFile: 'nothing here' })).toBeNull();
    // A `$` in the new text is literal, not a replacement pattern.
    expect(
      editDiff(
        'Edit',
        { file_path: '/f', old_string: '$&', new_string: '$$' },
        {
          originalFile: 'a $& b',
        },
      ),
    ).toMatchObject({ newText: 'a $$ b' });
  });
});

describe('rewriteTranscriptCwd', () => {
  const A = '/Users/emmaw/acme';
  const B = '/home/emmaw/acme/.worktree/login-fix';

  it('moves every entry to the new folder and keeps the rest of the line', () => {
    const lines = [
      { type: 'user', cwd: A, sessionId: 's1', message: { role: 'user', content: 'fix it' } },
      {
        type: 'assistant',
        cwd: A,
        message: {
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${A}/auth.ts` } }],
        },
      },
    ];
    const out = rewriteTranscriptCwd(`${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, B)
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(out.map((l) => l.cwd)).toEqual([B, B]);
    // An absolute path the agent read stays as it was: the handover moves the
    // conversation, it does not pretend the old files lived elsewhere.
    expect(out[1].message.content[0].input.file_path).toBe(`${A}/auth.ts`);
    expect(out[0].sessionId).toBe('s1');
  });

  it('keeps blank, torn and non-object lines byte for byte, and the trailing newline', () => {
    const text = `{"type":"user","cwd":"${A}"}\n\n{"cwd":"${A}" torn\n["cwd"]\n{"type":"summary"}\n`;
    const out = rewriteTranscriptCwd(text, B);
    expect(out.split('\n')).toEqual([
      JSON.stringify({ type: 'user', cwd: B }),
      '',
      `{"cwd":"${A}" torn`,
      '["cwd"]',
      '{"type":"summary"}',
      '',
    ]);
  });

  it('only rewrites a top-level string cwd', () => {
    const nested = JSON.stringify({ type: 'x', data: { cwd: A } });
    const numeric = JSON.stringify({ type: 'x', cwd: 3 });
    expect(rewriteTranscriptCwd(`${nested}\n${numeric}`, B)).toBe(`${nested}\n${numeric}`);
  });
});

describe('ClaudeTranscriptTranslator - background work', () => {
  // Shapes as Claude Code 2.1.3xx writes them (read off real transcripts).
  const notification = (id: string, status: string | null, summary: string, note = '') =>
    prompt(
      `<task-notification>\n<task-id>${id}</task-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>${summary}</summary>\n${note ? `<note>${note}</note>\n` : ''}</task-notification>`,
      { origin: { kind: 'task-notification', producer: 'session-task' } },
    );
  const lists = (chunks: StreamChunk[]) =>
    chunks
      .filter((c) => c.type === 'CUSTOM' && c.name === 'double0.background')
      .map((c) =>
        (
          c as { value: { tasks: Array<{ id: string; kind: string; title: string }> } }
        ).value.tasks.map((t) => `${t.kind}:${t.id}:${t.title}`),
      );
  const startShell = (toolId: string, taskId: string, description: string) => [
    assistant({
      type: 'tool_use',
      id: toolId,
      name: 'Bash',
      input: { command: 'pnpm dev', description, run_in_background: true },
    }),
    result(toolId, `Command running in background with ID: ${taskId}.`, {
      toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: taskId },
    }),
  ];
  const startAgent = (toolId: string, agentId: string, description: string) => [
    assistant({
      type: 'tool_use',
      id: toolId,
      name: 'Agent',
      input: { description, prompt: 'look around', run_in_background: true },
    }),
    result(toolId, [{ type: 'text', text: 'Async agent launched successfully.' }], {
      toolUseResult: { isAsync: true, status: 'async_launched', agentId, description },
    }),
  ];

  it('lists a background command and agent until their notifications end them', () => {
    const t = translator();
    const chunks = [
      prompt('start the server and review'),
      ...startShell('toolu_b1', 'bk1', 'Start the dev server'),
      ...startAgent('toolu_a1', 'ag1', 'Review the diff'),
      turnEnd(),
      notification('ag1', 'completed', 'Agent "Review the diff" finished'),
      notification(
        'bk1',
        'failed',
        'Background command "Start the dev server" failed (exit code 1)',
      ),
    ].flatMap((e) => t.feed(e));
    expect(lists(chunks)).toEqual([
      ['shell:bk1:Start the dev server'],
      ['shell:bk1:Start the dev server', 'agent:ag1:Review the diff'],
      ['shell:bk1:Start the dev server'],
      [],
    ]);
    expect(side(chunks).background).toEqual([]);
  });

  it('ends an agent whose notification landed mid-turn as a queued command', () => {
    // 2.1.321 writes a notification that arrives while Claude is busy as a
    // `queued_command` attachment, not a `user` entry. Skipped as a non-human
    // prompt, the finished agent stayed listed while the terminal showed none.
    const t = translator();
    const chunks = [
      prompt('review it'),
      ...startAgent('toolu_a3', 'ag3', 'Review the plan'),
      assistant({ type: 'tool_use', id: 'toolu_q', name: 'Bash', input: { command: 'ls' } }),
      {
        type: 'attachment',
        uuid: 'qn',
        attachment: {
          type: 'queued_command',
          prompt:
            '<task-notification>\n<task-id>ag3</task-id>\n<status>completed</status>\n<summary>Agent "Review the plan" finished</summary>\n</task-notification>',
          commandMode: 'task-notification',
          origin: { kind: 'task-notification', producer: 'session-task' },
        },
      },
      result('toolu_q', 'a b'),
    ].flatMap((e) => t.feed(e));
    expect(lists(chunks)).toEqual([['agent:ag3:Review the plan'], []]);
    expect(side(chunks).background).toEqual([]);
    // Read as a notice, never as a message the user typed.
    expect(render(chunks).filter((m) => m.role === 'user')).toEqual([
      { role: 'user', parts: ['text:review it'] },
    ]);
  });

  it('never lists an agent that ran in the foreground, though its result names it too', () => {
    const t = translator();
    const chunks = [
      prompt('look'),
      assistant({ type: 'tool_use', id: 'toolu_f', name: 'Agent', input: { description: 'Look' } }),
      result('toolu_f', 'found it', {
        toolUseResult: { status: 'completed', agentId: 'ag-fg', description: 'Look' },
      }),
    ].flatMap((e) => t.feed(e));
    expect(lists(chunks)).toEqual([]);
  });

  it('keeps an agent whose notification says its own background work still runs', () => {
    const t = translator();
    const chunks = [
      prompt('go'),
      ...startAgent('toolu_a2', 'ag2', 'Fix the blink'),
      notification(
        'ag2',
        'completed',
        'Agent "Fix the blink" is waiting on its own background work',
        'This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.',
      ),
    ].flatMap((e) => t.feed(e));
    expect(side(chunks).background.map((x) => x.id)).toEqual(['ag2']);
  });

  it('keeps a monitor through its events (no status) and ends it with its stream', () => {
    const t = translator();
    const events = [
      prompt('watch the release'),
      assistant({
        type: 'tool_use',
        id: 'toolu_m',
        name: 'Monitor',
        input: { description: 'Release jobs', command: 'gh run watch' },
      }),
      result('toolu_m', 'Monitor started', {
        toolUseResult: { taskId: 'mon1', persistent: false },
      }),
      notification('mon1', null, 'Monitor event: "Release jobs"'),
    ];
    const running = events.flatMap((e) => t.feed(e));
    expect(side(running).background).toEqual([
      { id: 'mon1', kind: 'monitor', title: 'Release jobs' },
    ]);
    const ended = t.feed(notification('mon1', 'completed', 'Monitor "Release jobs" stream ended'));
    expect(lists(ended)).toEqual([[]]);
  });

  it('lists an MCP tool moved to the background after its timeout, and TaskStop ends it', () => {
    const t = translator();
    const chunks = [
      prompt('screenshot'),
      assistant({
        type: 'tool_use',
        id: 'toolu_p',
        name: 'mcp__devtools__take_screenshot',
        input: {},
      }),
      result('toolu_p', [
        {
          type: 'text',
          text: 'MCP tool "devtools/take_screenshot" is still running after 120s. It was moved to the background as task kd2h5 and keeps running.',
        },
      ]),
      assistant({ type: 'tool_use', id: 'toolu_s', name: 'TaskStop', input: { task_id: 'kd2h5' } }),
      result('toolu_s', 'stopped', {
        toolUseResult: { message: 'stopped', task_id: 'kd2h5', task_type: 'mcp_task' },
      }),
    ].flatMap((e) => t.feed(e));
    expect(lists(chunks)).toEqual([['task:kd2h5:devtools: take_screenshot'], []]);
  });

  it('lists an agent SendMessage woke again under its earlier title', () => {
    const t = translator();
    const chunks = [
      prompt('go'),
      ...startAgent('toolu_a3', 'ag3', 'Write the spec'),
      notification('ag3', 'completed', 'Agent "Write the spec" finished'),
      assistant({ type: 'tool_use', id: 'toolu_sm', name: 'SendMessage', input: { to: 'ag3' } }),
      result('toolu_sm', '{"success":true}', {
        toolUseResult: { success: true, message: 'Resuming agent ag3', resumedAgentId: 'ag3' },
      }),
    ].flatMap((e) => t.feed(e));
    expect(lists(chunks).at(-1)).toEqual(['agent:ag3:Write the spec']);
  });

  it('drops everything a previous Claude process left running when a new one starts on the conversation', () => {
    // Background commands die with their process and leave no notification:
    // without this a resumed conversation listed them for good.
    const t = translator();
    const hook = (hookName: string) => ({
      type: 'attachment',
      uuid: `u${++uuid}`,
      attachment: { type: 'hook_success', hookName, hookEvent: 'SessionStart', content: '' },
    });
    const before = [prompt('serve'), ...startShell('toolu_b2', 'bk2', 'Serve')].flatMap((e) =>
      t.feed(e),
    );
    expect(side(before).background).toHaveLength(1);
    // A compaction keeps the process (and its tasks).
    expect(lists(t.feed(hook('SessionStart:compact')))).toEqual([]);
    expect(lists(t.feed(hook('SessionStart:resume')))).toEqual([[]]);
  });

  it('takes a task a compaction restates, and forgets the list when Claude exits', () => {
    const t = translator();
    const chunks = t.feed({
      type: 'attachment',
      uuid: `u${++uuid}`,
      attachment: {
        type: 'task_status',
        taskId: 'ag4',
        taskType: 'local_agent',
        description: 'Implement M1',
        status: 'running',
      },
    });
    expect(lists(chunks)).toEqual([['agent:ag4:Implement M1']]);
    t.agentExited();
    // The same task restated after the exit is news again for the view, which cleared its list.
    const again = t.feed({
      type: 'attachment',
      uuid: `u${++uuid}`,
      attachment: {
        type: 'task_status',
        taskId: 'ag4',
        taskType: 'local_agent',
        description: 'Implement M1',
        status: 'running',
      },
    });
    expect(lists(again)).toEqual([['agent:ag4:Implement M1']]);
  });
});
