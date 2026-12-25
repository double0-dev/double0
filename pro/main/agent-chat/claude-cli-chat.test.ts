import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StreamChunk } from '@tanstack/ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentStatus } from '../../../src/main/terminal-modes';
import { CliChats, removeStaleAskDirs } from './claude-cli-chat';
import { chatEpochOf, initialChatState, reduceChatState } from './chat-state';

const TAB = '3f0c5a52-8f1e-4a57-9d36-2b8f1a6c7e10';
const PTY = `conversation:${TAB}`;

const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const prompt = (uuid: string, text: string) => ({
  type: 'user',
  uuid,
  origin: { kind: 'human' },
  message: { role: 'user', content: text },
});
const reply = (uuid: string, text: string) => ({
  type: 'assistant',
  uuid,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const bash = (uuid: string, id: string, command: string) => ({
  type: 'assistant',
  uuid,
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
  },
});

describe('CliChats', () => {
  let dir: string;
  let records: string;
  let transcript: string;
  let chats: CliChats;
  let emitted: Array<{
    chunks: StreamChunk[];
    reset: boolean;
    at?: { epoch: string; from: number };
  }>;
  let terminal: {
    alive: boolean;
    status: AgentStatus | null;
    inputs: string[];
    /** What the tab's screen shows (null = not mirrored). */
    screen: string[] | null;
    /** What a key typed into the tab does to its screen (a TUI's repaint). */
    onInput?: (data: string) => void;
  };
  let livePids: Set<number>;

  const all = () => emitted.flatMap((e) => e.chunks);
  const side = (chunks: StreamChunk[]) => chunks.reduce(reduceChatState, initialChatState());

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'double0-cli-chat-'));
    records = join(dir, 'claude-sessions');
    mkdirSync(records);
    transcript = join(dir, 'conv.jsonl');
    writeFileSync(join(records, `${TAB}.transcript`), transcript);
    writeFileSync(transcript, '');
    emitted = [];
    livePids = new Set();
    terminal = { alive: true, status: 'idle', inputs: [], screen: null };
    chats = new CliChats({
      recordsDir: records,
      pollMs: 60_000, // the tests tick by hand (open / tick)
      configDirs: () => [],
      releaseGraceMs: 20,
      usageFile: () => join(dir, 'usage'),
      pidAlive: (pid) => livePids.has(pid),
      emit: (_id, chunks, reset, at) => emitted.push({ chunks, reset, ...(at ? { at } : {}) }),
      terminal: {
        exists: () => true,
        input: (_id, data) => {
          terminal.inputs.push(data);
          terminal.onInput?.(data);
        },
        foregroundBusy: async () => terminal.alive,
        agentStatus: async () => (terminal.alive ? terminal.status : null),
        mayDrive: () => true,
        screen: () => terminal.screen,
        screenSettled: async () => {},
      },
    });
  });

  afterEach(async () => {
    await chats.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('opens with the conversation so far and follows what Claude appends', async () => {
    appendFileSync(transcript, line(prompt('a', 'hi')) + line(reply('b', 'Hello.')));
    const first = await chats.open(PTY);
    expect(side(first!).state).toBe('running');
    // A half-written line waits for the rest.
    const end = line({ type: 'system', subtype: 'turn_duration', uuid: 'c' });
    appendFileSync(transcript, end.slice(0, 10));
    await chats.open(PTY);
    expect(side(all()).state).toBe('running');
    appendFileSync(transcript, end.slice(10));
    const now = await chats.open(PTY);
    expect(side(now!).state).toBe('ready');
  });

  it("offers Claude's slash commands to the chat's / menu once the folder is known", async () => {
    appendFileSync(transcript, line({ ...prompt('a', 'hi'), cwd: dir }));
    const s = side((await chats.open(PTY))!);
    expect(s.commands.find((c) => c.name === 'compact')).toBeTruthy();
  });

  it('answers null for a tab with no restart-stable id', async () => {
    expect(await chats.open('setup:abc')).toBeNull();
  });

  it('starts over when the tab moves to another conversation (/clear)', async () => {
    appendFileSync(transcript, line(prompt('a', 'old')));
    await chats.open(PTY);
    const next = join(dir, 'next.jsonl');
    writeFileSync(next, line(prompt('n', 'new')));
    writeFileSync(join(records, `${TAB}.transcript`), next);
    const chunks = await chats.open(PTY);
    expect(emitted.some((e) => e.reset)).toBe(true);
    const texts = chunks!.filter((c) => c.type === 'TEXT_MESSAGE_CONTENT');
    expect(texts.map((c) => (c as { delta: string }).delta)).toEqual(['new']);
  });

  it('places every live batch in its conversation, and a start-over opens a new one', async () => {
    appendFileSync(transcript, line(prompt('a', 'old')));
    const first = (await chats.open(PTY))!;
    const epoch = chatEpochOf(first);
    expect(epoch).not.toBeNull();
    // Each batch names where it starts: right after everything before it.
    let at = 1;
    for (const e of emitted.filter((x) => !x.reset)) {
      expect(e.at).toEqual({ epoch, from: at });
      at += e.chunks.length;
    }
    expect(at).toBe(first.length);
    const next = join(dir, 'next.jsonl');
    writeFileSync(next, line(prompt('n', 'new')));
    writeFileSync(join(records, `${TAB}.transcript`), next);
    emitted = [];
    const after = (await chats.open(PTY))!;
    expect(emitted[0]).toMatchObject({ reset: true, chunks: [] });
    const fresh = chatEpochOf(after);
    expect(fresh).not.toBe(epoch);
    expect(emitted[1].at).toEqual({ epoch: fresh, from: 1 });
    // Pages of the former conversation are no longer handed out.
    expect(chats.history(PTY, 0, 1, epoch!)).toBeNull();
    expect(chats.history(PTY, 0, 1, fresh!)).toHaveLength(1);
  });

  it("shows a running subagent's steps in its card until its report lands", async () => {
    appendFileSync(
      transcript,
      line({ ...prompt('a', 'review the pipeline'), cwd: dir }) +
        line({
          type: 'assistant',
          uuid: 'b',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_agent',
                name: 'Agent',
                input: { description: 'Review', prompt: 'x' },
              },
            ],
          },
        }),
    );
    // Claude 2.1.319: <session>/subagents/agent-<id>.jsonl + its .meta.json.
    const subs = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
    mkdirSync(subs, { recursive: true });
    writeFileSync(join(subs, 'agent-a1.meta.json'), JSON.stringify({ toolUseId: 'toolu_agent' }));
    const step = (id: string, name: string, input: object) =>
      line({
        type: 'assistant',
        isSidechain: true,
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
      });
    writeFileSync(
      join(subs, 'agent-a1.jsonl'),
      step('t1', 'Read', { file_path: join(dir, 'deploy.ts') }) +
        step('t2', 'Bash', { command: 'npm test' }),
    );
    const s = side((await chats.open(PTY))!);
    const card = s.tools.toolu_agent;
    expect(JSON.stringify(card)).toContain('• Read deploy.ts');
    expect(JSON.stringify(card)).toContain('npm test');
    // The report replaces the steps.
    appendFileSync(
      transcript,
      line({
        type: 'user',
        uuid: 'c',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'All good.' }],
        },
      }),
    );
    const done = side((await chats.open(PTY))!).tools.toolu_agent;
    expect(JSON.stringify(done)).toContain('All good.');
    expect(JSON.stringify(done)).not.toContain('• Read');
  });

  it('types a prompt into the pty as a bracketed paste, then Enter', async () => {
    await chats.open(PTY);
    expect(await chats.prompt(PTY, 'line one\r\nline two')).toEqual({ ok: true });
    expect(terminal.inputs).toEqual(['\u001b[200~line one\nline two\u001b[201~', '\r']);
    // An ESC inside can't end the paste early or drive the TUI.
    terminal.inputs = [];
    await chats.prompt(PTY, 'a\u001b[201~b\tc');
    expect(terminal.inputs[0]).toBe('\u001b[200~a[201~b\tc\u001b[201~');
  });

  it('refuses to type while Claude is not up, or waits on a dialog', async () => {
    await chats.open(PTY);
    terminal.alive = false;
    expect(await chats.prompt(PTY, 'hi')).toMatchObject({
      error: expect.stringContaining('not running'),
    });
    terminal.alive = true;
    terminal.status = 'needs-input';
    expect(await chats.prompt(PTY, '1')).toMatchObject({
      error: expect.stringContaining('waiting'),
    });
    expect(terminal.inputs).toEqual([]);
  });

  it('types again once the dialog was answered here, though the markers still say needs-input', async () => {
    appendFileSync(transcript, line(prompt('a', 'go')) + line(bash('b', 'toolu_9', 'make')));
    // Viewed, as from a window: unviewed, the refused prompt arms the 20 ms
    // release and a loaded runner drops the watcher - and with it the answer -
    // before the last prompt (v0.5.2's check).
    await chats.open(PTY, '1');
    terminal.status = 'needs-input';
    livePids.add(55);
    writeFileSync(
      join(records, `${TAB}.ask`, '55.req'),
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'make' } }),
    );
    await chats.open(PTY);
    expect(await chats.prompt(PTY, 'next')).toMatchObject({
      error: expect.stringContaining('waiting'),
    });
    expect(await chats.respond(PTY, '55', 'allow')).toBe(true);
    // The tool runs; the markers heal only when it finishes. Queued meanwhile.
    expect(await chats.prompt(PTY, 'next')).toEqual({ ok: true });
  });

  it('shows a dialog no hook reports (new MCP servers) and types nothing into it', async () => {
    const dialog = [
      '────────────────────',
      ' 3 new MCP servers found in this project',
      ' ❯ [✔] acme-linear',
      '   [✔] notion',
      '      Enable selected',
      ' Space to select · Esc to reject all',
    ];
    terminal.screen = dialog;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A permission dialog draws a moment before its hook's request is
      // read: nothing shows on the first sight.
      let s = side((await chats.open(PTY))!);
      expect(s.screenDialog).toBeNull();
      vi.setSystemTime(Date.now() + 2000);
      s = side((await chats.open(PTY))!);
      expect(s.screenDialog?.title).toBe('3 new MCP servers found in this project');
      expect(s.screenDialog?.lines).toContain('❯ [✔] acme-linear');
      // Enter would enable every ticked server: the prompt is refused.
      expect(await chats.prompt(PTY, 'hi')).toMatchObject({
        error: expect.stringContaining('showing a dialog'),
      });
      expect(terminal.inputs).toEqual([]);
      // Answered in the terminal: the card goes, typing works again.
      terminal.screen = ['❯ ', '────', ' ? for shortcuts'];
      s = side((await chats.open(PTY))!);
      expect(s.screenDialog).toBeNull();
      expect(await chats.prompt(PTY, 'hi')).toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("presses a picker's keys from the chat - only ones the dialog on screen takes", async () => {
    const picker = [
      '▔'.repeat(40),
      '   Select model',
      '     1.  Default (recommended)  Opus 5.5',
      '   ❯ 2.  Opus 5.5 ✔             For complex work',
      '     3.  Haiku 5.5              Fastest for quick answers',
      '',
      '   Enter to set as default · s to use this session only · Esc to cancel',
    ];
    terminal.screen = picker;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await chats.open(PTY);
      vi.setSystemTime(Date.now() + 2000);
      const s = side((await chats.open(PTY))!);
      expect(s.screenDialog?.title).toBe('Select model');
      expect(s.screenDialog?.choices.map((c) => c.id)).toEqual([
        'choice:1',
        'choice:2',
        'choice:3',
      ]);
      expect(s.screenDialog?.keys.map((k) => k.id)).toContain('char:s');
      expect(await chats.dialogKey(PTY, 'choice:3')).toEqual({ ok: true });
      expect(await chats.dialogKey(PTY, 'char:s')).toEqual({ ok: true });
      expect(terminal.inputs).toEqual(['3', 's']);
      // Not this dialog's: nothing typed.
      expect(await chats.dialogKey(PTY, 'choice:9')).toMatchObject({ error: expect.any(String) });
      expect(await chats.dialogKey(PTY, 'ctrl+a')).toMatchObject({ error: expect.any(String) });
      // The picker closed: a stale card's press reaches no prompt.
      terminal.screen = ['❯ ', '────', ' ? for shortcuts'];
      expect(await chats.dialogKey(PTY, 'enter')).toMatchObject({ error: expect.any(String) });
      expect(terminal.inputs).toEqual(['3', 's']);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a picker the chat opened the moment it draws, and each key's repaint before answering", async () => {
    // It used to wait out 900 ms (meant for permission dialogs) plus the next
    // 400 ms poll, and every arrow showed a poll later: the card lagged.
    const picker = (selected: number) => [
      '▔'.repeat(40),
      '   Select model',
      ...['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'].map(
        (m, i) => `   ${i + 1 === selected ? '❯' : ' '} ${i + 1}.  ${m}`,
      ),
      '',
      '   Enter to set as default · s to use this session only · Esc to cancel',
    ];
    terminal.screen = ['❯ ', '────', ' ? for shortcuts'];
    await chats.open(PTY, 'w');
    let selected = 1;
    terminal.onInput = (data) => {
      if (data === '\r') terminal.screen = picker(selected);
      if (data === '\u001b[B') terminal.screen = picker(++selected);
    };
    const dialogs = () =>
      all().filter((c) => c.type === 'CUSTOM' && c.name === 'double0.screen-dialog');
    expect(await chats.prompt(PTY, '/model')).toEqual({ ok: true });
    // No poll runs here (60 s): the reveal alone shows it.
    await vi.waitFor(() => expect(dialogs()).toHaveLength(1), { timeout: 1000 });
    expect(side(all()).screenDialog?.choices.find((c) => c.selected)?.id).toBe('choice:1');
    expect(await chats.dialogKey(PTY, 'down')).toEqual({ ok: true });
    // Already published when the press answers.
    expect(side(all()).screenDialog?.choices.find((c) => c.selected)?.id).toBe('choice:2');
  });

  it("takes Claude's queued prompts back to edit them: ↑, then the box cleared line by line", async () => {
    const rule = '─'.repeat(40);
    const box = (...rows: string[]) => [
      '· Working… (6s)',
      rule,
      ...rows,
      rule,
      '  ⏵⏵ auto mode on',
    ];
    appendFileSync(
      transcript,
      line(prompt('a', 'deploy')) +
        line({ type: 'queue-operation', operation: 'enqueue', content: 'Rename the release job' }) +
        line({ type: 'queue-operation', operation: 'enqueue', content: 'then deploy' }),
    );
    // What 2.1.319 does (probed): ↑ pulls every queued prompt into the box;
    // each Ctrl+U deletes a line, or the break before it.
    let rows: string[] = ['Press up to edit queued messages'];
    terminal.screen = box(`❯ ${rows[0]}`);
    terminal.onInput = (data) => {
      if (data === '\u001b[A') rows = ['Rename the release job', 'then deploy'];
      else if (data === '\u0015') rows = rows.slice(0, -1);
      terminal.screen = box(`❯ ${rows[0] ?? ''}`, ...rows.slice(1).map((r) => `  ${r}`));
    };
    await chats.open(PTY, 'w');
    expect(await chats.editQueue(PTY)).toEqual({
      ok: true,
      text: 'Rename the release job\nthen deploy',
    });
    expect(terminal.inputs).toEqual(['\u001b[A', '\u0015', '\u0015']);
  });

  it('never takes the queue back over a draft typed in the terminal', async () => {
    appendFileSync(
      transcript,
      line(prompt('a', 'deploy')) +
        line({ type: 'queue-operation', operation: 'enqueue', content: 'later' }),
    );
    terminal.screen = ['─'.repeat(40), '❯ half a thought', '─'.repeat(40)];
    await chats.open(PTY, 'w');
    expect(await chats.editQueue(PTY)).toMatchObject({ error: expect.stringContaining('in use') });
    expect(terminal.inputs).toEqual([]);
  });

  it('shows the folder trust dialog of a Claude whose hooks have not fired yet', async () => {
    // Untrusted folder: Claude runs, but no marker came - the chat said "not
    // running" over a terminal that waited on the user.
    terminal.status = null;
    terminal.screen = [
      '────────────────────',
      ' Do you trust the files in this folder?',
      ' ❯ 1. Yes, proceed',
      '   2. No, exit',
      ' Enter to confirm · Esc to exit',
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await chats.open(PTY);
      vi.setSystemTime(Date.now() + 2000);
      const s = side((await chats.open(PTY))!);
      expect(s.state).toBe('stopped');
      expect(s.screenDialog?.title).toBe('Do you trust the files in this folder?');
      // Still nothing typed: Claude is not up for the chat.
      expect(await chats.prompt(PTY, 'hi')).toMatchObject({
        error: expect.stringContaining('not running'),
      });
      expect(terminal.inputs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes Claude's mode off its screen and switches it with Shift+Tab", async () => {
    const footer = (f: string) => ['❯ ', '────', f];
    terminal.screen = footer(' ⏸ manual mode on');
    let s = side((await chats.open(PTY))!);
    expect(s.modes).toEqual({
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Ask before edits' },
        { id: 'acceptEdits', name: 'Accept edits' },
        { id: 'plan', name: 'Plan' },
      ],
    });
    // Every Shift+Tab moves the footer one step along the cycle.
    const cycle = [' ⏸ manual mode on', ' ⏵⏵ accept edits on', ' ⏸ plan mode on'];
    let at = 0;
    const input = terminal.inputs;
    terminal.inputs = new Proxy(input, {
      get(target, key, receiver) {
        if (key === 'push') {
          return (data: string) => {
            if (data === '\u001b[Z') terminal.screen = footer(cycle[(at = (at + 1) % 3)]);
            return target.push(data);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    expect(await chats.setMode(PTY, 'plan')).toEqual({ ok: true });
    expect(input).toEqual(['\u001b[Z', '\u001b[Z']);
    s = side(all());
    expect(s.modes?.currentModeId).toBe('plan');
    expect(await chats.setMode(PTY, 'bogus')).toMatchObject({ error: 'Unknown mode.' });
  });

  it('never presses Shift+Tab into an open dialog', async () => {
    terminal.screen = ['❯ ', '────', ' ⏸ manual mode on'];
    await chats.open(PTY);
    terminal.status = 'needs-input';
    expect(await chats.setMode(PTY, 'plan')).toMatchObject({
      error: expect.stringContaining('waiting'),
    });
    expect(await chats.setMode(PTY, 'toString')).toMatchObject({ error: 'Unknown mode.' });
    expect(terminal.inputs).toEqual([]);
  });

  it('presses a plan option once, however often it is clicked', async () => {
    appendFileSync(
      transcript,
      line(prompt('a', 'plan')) +
        line({
          type: 'assistant',
          uuid: 'p',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_p', name: 'ExitPlanMode', input: { plan: 'x' } },
            ],
          },
        }),
    );
    await chats.open(PTY);
    livePids.add(81);
    writeFileSync(
      join(records, `${TAB}.ask`, '81.req'),
      JSON.stringify({ tool_name: 'ExitPlanMode', tool_input: {} }),
    );
    await chats.open(PTY);
    terminal.screen = [
      '❯ 1. Yes, auto-accept edits',
      '  2. Yes, manually approve edits',
      '  3. Tell Claude what to change',
    ];
    expect(await chats.respond(PTY, '81', 'plan-accept-edits')).toBe(true);
    expect(await chats.respond(PTY, '81', 'plan-keep')).toBe(false);
    expect(terminal.inputs).toEqual(['1']);
    expect(side(all()).permissions).toEqual([]);
  });

  it('types nothing while a dialog the hook just filed is unread', async () => {
    await chats.open(PTY);
    livePids.add(82);
    writeFileSync(
      join(records, `${TAB}.ask`, '82.req'),
      JSON.stringify({ tool_name: 'Bash', tool_input: {} }),
    );
    expect(await chats.prompt(PTY, 'hi')).toMatchObject({
      error: expect.stringContaining('waiting'),
    });
    expect(terminal.inputs).toEqual([]);
  });

  it('stops a turn with Esc', async () => {
    await chats.open(PTY);
    expect(await chats.cancel(PTY)).toBe(true);
    expect(terminal.inputs).toEqual(['\u001b']);
  });

  it('tells the view when Claude exits, closing the open turn', async () => {
    appendFileSync(transcript, line(prompt('a', 'go')));
    await chats.open(PTY);
    terminal.alive = false;
    const chunks = await chats.open(PTY);
    expect(side(chunks!).state).toBe('stopped');
    terminal.alive = true;
    expect(side((await chats.open(PTY))!).state).toBe('ready');
  });

  it("files the hook's permission request, matched to its tool call, and writes the answer", async () => {
    appendFileSync(
      transcript,
      line(prompt('a', 'clean')) + line(bash('b', 'toolu_1', 'rm -rf build')),
    );
    await chats.open(PTY);
    const ask = join(records, `${TAB}.ask`);
    expect(existsSync(ask)).toBe(true);
    livePids.add(4242);
    writeFileSync(
      join(ask, '4242.req'),
      JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf build' },
        permission_suggestions: [
          { type: 'addRules', rules: [{ toolName: 'Bash' }] },
          // Not what "Always allow" says: left out.
          { type: 'setMode', mode: 'acceptEdits' },
        ],
      }),
    );
    let s = side((await chats.open(PTY))!);
    expect(s.state).toBe('needs-input');
    expect(s.permissions).toEqual([
      {
        requestId: '4242',
        toolCallId: 'toolu_1',
        title: null,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'always', name: 'Always allow Bash', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    ]);
    expect(await chats.respond(PTY, '4242', 'always')).toBe(true);
    expect(readFileSync(join(ask, '4242.ans'), 'utf8')).toBe(
      'always\n[{"type":"addRules","rules":[{"toolName":"Bash"}]}]\n',
    );
    s = side(all());
    expect(s.permissions).toEqual([]);
    expect(await chats.respond(PTY, '4242', 'allow')).toBe(false);
    // The hook has not taken its request away yet: the card stays answered.
    await chats.open(PTY);
    expect(side(all()).permissions).toEqual([]);
  });

  it('writes no answer for a request whose hook is gone', async () => {
    await chats.open(PTY);
    const ask = join(records, `${TAB}.ask`);
    livePids.add(9);
    writeFileSync(join(ask, '9.req'), JSON.stringify({ tool_name: 'Write', tool_input: {} }));
    vi.useFakeTimers({ toFake: ['Date'] });
    await chats.open(PTY);
    vi.setSystemTime(Date.now() + 5000);
    await chats.open(PTY);
    vi.useRealTimers();
    // The TUI answered between the poll and the click.
    rmSync(join(ask, '9.req'));
    expect(await chats.respond(PTY, '9', 'allow')).toBe(false);
    expect(existsSync(join(ask, '9.ans'))).toBe(false);
  });

  it('drops a request older than any hook waits, even if its pid was reused', async () => {
    await chats.open(PTY);
    const ask = join(records, `${TAB}.ask`);
    livePids.add(9);
    writeFileSync(join(ask, '9.req'), JSON.stringify({ tool_name: 'Write', tool_input: {} }));
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(ask, '9.req'), old, old);
    expect(await chats.prompt(PTY, 'hi')).toEqual({ ok: true });
    await chats.open(PTY);
    expect(existsSync(join(ask, '9.req'))).toBe(false);
  });

  it('refuses to type once the recorded Claude process is gone (killed: no SessionEnd)', async () => {
    writeFileSync(join(records, `${TAB}.pid`), '31337');
    await chats.open(PTY);
    expect(await chats.prompt(PTY, 'hi')).toMatchObject({
      error: expect.stringContaining('not running'),
    });
    livePids.add(31337);
    expect(await chats.prompt(PTY, 'hi')).toEqual({ ok: true });
  });

  it('keeps a character Claude was still writing whole across two reads', async () => {
    const entry = Buffer.from(line(prompt('a', 'café ☕')));
    const cut = entry.indexOf(Buffer.from('☕')) + 1; // inside the 3-byte character
    appendFileSync(transcript, entry.subarray(0, cut));
    await chats.open(PTY);
    appendFileSync(transcript, entry.subarray(cut));
    const chunks = await chats.open(PTY);
    const text = chunks!.find((c) => c.type === 'TEXT_MESSAGE_CONTENT') as { delta: string };
    expect(text.delta).toBe('café ☕');
  });

  it('withdraws a request answered in the terminal, and ignores a dead hook', async () => {
    await chats.open(PTY);
    const ask = join(records, `${TAB}.ask`);
    livePids.add(7);
    writeFileSync(join(ask, '7.req'), JSON.stringify({ tool_name: 'Write', tool_input: {} }));
    writeFileSync(join(ask, '8.req'), JSON.stringify({ tool_name: 'Write', tool_input: {} }));
    // Unmatched: shown after the grace period, with its own detail.
    let s = side((await chats.open(PTY))!);
    expect(s.permissions).toEqual([]); // still waiting for its tool call
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5000);
    s = side((await chats.open(PTY))!);
    vi.useRealTimers();
    expect(s.permissions.map((p) => p.requestId)).toEqual(['7']);
    expect(s.tools['permission-7']).toMatchObject({ name: 'Write' });
    expect(existsSync(join(ask, '8.req'))).toBe(false);
    rmSync(join(ask, '7.req'));
    s = side((await chats.open(PTY))!);
    expect(s.permissions).toEqual([]);
  });

  it('removes the ask folder when it stops following, and stale ones at startup', async () => {
    await chats.open(PTY);
    await chats.close(PTY);
    expect(existsSync(join(records, `${TAB}.ask`))).toBe(false);
    mkdirSync(join(records, 'x.ask'));
    mkdirSync(join(records, `${TAB}.ask`));
    // The tab still runs (a daemon may follow it): its folder stays.
    await removeStaleAskDirs(records, [PTY]);
    expect(existsSync(join(records, 'x.ask'))).toBe(false);
    expect(existsSync(join(records, `${TAB}.ask`))).toBe(true);
    expect(existsSync(join(records, `${TAB}.transcript`))).toBe(true);
  });

  /** File a hook request for `pid` (a live hook) and let the view show it. */
  async function request(pid: number, body: object) {
    livePids.add(pid);
    writeFileSync(join(records, `${TAB}.ask`, `${pid}.req`), JSON.stringify(body));
    return side((await chats.open(PTY))!);
  }

  it("shows Claude's question and passes the answer back as the tool's input", async () => {
    const input = {
      questions: [
        {
          question: 'Which color?',
          header: 'Color',
          multiSelect: false,
          options: [{ label: 'Red', description: 'warm' }, { label: 'Blue' }],
        },
      ],
    };
    appendFileSync(
      transcript,
      line(prompt('a', 'ask me')) +
        line({
          type: 'assistant',
          uuid: 'q',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input }],
          },
        }),
    );
    await chats.open(PTY);
    const s = await request(77, { tool_name: 'AskUserQuestion', tool_input: input });
    expect(s.state).toBe('needs-input');
    expect(s.permissions).toEqual([]);
    expect(s.questions).toEqual([
      {
        requestId: '77',
        toolCallId: 'toolu_q',
        questions: [
          {
            question: 'Which color?',
            header: 'Color',
            multiSelect: false,
            options: [
              { label: 'Red', description: 'warm' },
              { label: 'Blue', description: null },
            ],
          },
        ],
      },
    ]);
    // A question it did not ask, or a permission option, is refused.
    expect(await chats.answer(PTY, '77', { 'Something else?': 'x' })).toBe(false);
    expect(await chats.respond(PTY, '77', 'allow')).toBe(false);
    expect(await chats.answer(PTY, '77', { 'Which color?': 'Blue' })).toBe(true);
    const [verdict, detail] = readFileSync(join(records, `${TAB}.ask`, '77.ans'), 'utf8').split(
      '\n',
    );
    expect(verdict).toBe('answer');
    expect(JSON.parse(detail)).toEqual({ ...input, answers: { 'Which color?': 'Blue' } });
    expect(side(all()).questions).toEqual([]);
  });

  it('offers the plan with the modes to leave plan mode for, answered in the dialog', async () => {
    appendFileSync(
      transcript,
      line(prompt('a', 'plan it')) +
        line({
          type: 'assistant',
          uuid: 'p',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'toolu_p', name: 'ExitPlanMode', input: { plan: '1. Fix' } },
            ],
          },
        }),
    );
    await chats.open(PTY);
    // The request carries no plan (CLI 2.1.289): matched to the open call by name.
    const s = await request(78, { tool_name: 'ExitPlanMode', tool_input: {} });
    expect(s.permissions[0]).toMatchObject({
      toolCallId: 'toolu_p',
      options: [
        { optionId: 'plan-accept-edits', name: 'Yes, auto-accept edits' },
        { optionId: 'plan-ask', name: 'Yes, ask before edits' },
        { optionId: 'plan-keep', name: 'No, keep planning' },
      ],
    });
    expect(s.tools.toolu_p.rawInput).toEqual({ plan: '1. Fix' });
    // Answered in Claude's own dialog (the CLI ignores a hook's answer here):
    // its option's number, read off the screen - no answer file.
    expect(await chats.respond(PTY, '78', 'plan-accept-edits')).toBe(false); // dialog not on screen
    terminal.screen = [
      'Would you like to proceed?',
      '❯ 1. Yes, auto-accept edits',
      '  2. Yes, manually approve edits',
      '  3. Tell Claude what to change',
    ];
    expect(await chats.respond(PTY, '78', 'plan-ask')).toBe(true);
    expect(terminal.inputs).toEqual(['2']);
    expect(existsSync(join(records, `${TAB}.ask`, '78.ans'))).toBe(false);
  });

  it("pastes an image as its file's path on its own, then the text", async () => {
    await chats.open(PTY);
    const data = Buffer.from('png-bytes').toString('base64');
    expect(await chats.prompt(PTY, 'what is this?', [{ mimeType: 'image/png', data }])).toEqual({
      ok: true,
    });
    const [image, text, enter] = terminal.inputs;
    // eslint-disable-next-line no-control-regex
    const path = /^\u001b\[200~(.+\.png)\u001b\[201~$/.exec(image)![1];
    expect(path.startsWith(join(records, `${TAB}.images`))).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe('png-bytes');
    expect(text).toBe('\u001b[200~ what is this?\u001b[201~');
    expect(enter).toBe('\r');
  });

  it('shows the model and context use from the status line capture', async () => {
    writeFileSync(
      join(dir, 'usage'),
      `double0-usage 1\nclaude\n\n/x\n${JSON.stringify({
        model: { display_name: 'Opus 5.5' },
        context_window: { context_window_size: 200000, used_percentage: 25 },
      })}`,
    );
    const s = side((await chats.open(PTY))!);
    expect(s.agent).toMatchObject({ name: 'Claude Code', version: 'Opus 5.5', images: true });
    expect(s.usage).toEqual({ used: 50000, size: 200000, cost: null });
  });

  it('stops following a tab once no window shows it (after a grace)', async () => {
    await chats.open(PTY, '1');
    await chats.open(PTY, '2');
    chats.release(PTY, '1');
    await new Promise((r) => setTimeout(r, 60));
    expect(existsSync(join(records, `${TAB}.ask`))).toBe(true);
    // Shown again within the grace: kept.
    chats.release(PTY, '2');
    await chats.open(PTY, '3');
    await new Promise((r) => setTimeout(r, 60));
    expect(existsSync(join(records, `${TAB}.ask`))).toBe(true);
    // The window closed.
    chats.releaseViewer('3');
    await vi.waitFor(() => expect(existsSync(join(records, `${TAB}.ask`))).toBe(false));
  });
  it('a prompt after the grace makes views reload instead of appending the history again', async () => {
    appendFileSync(transcript, line(prompt('a', 'hi')) + line(reply('b', 'Hello.')));
    await chats.open(PTY, '1');
    chats.release(PTY, '1');
    await vi.waitFor(() => expect(existsSync(join(records, `${TAB}.ask`))).toBe(false));
    emitted = [];
    await chats.prompt(PTY, 'again');
    expect(emitted.some((e) => e.reset)).toBe(true);
  });
});

describe('CliChats over a terminal Codex', () => {
  const CODEX_PID = 7001;
  let dir: string;
  let claudeRecords: string;
  let codexRecords: string;
  let rollout: string;
  let usage: string;
  let chats: CliChats;
  let emitted: Array<{
    chunks: StreamChunk[];
    reset: boolean;
    at?: { epoch: string; from: number };
  }>;
  let terminal: {
    alive: boolean;
    status: AgentStatus | null;
    inputs: string[];
    screen: string[] | null;
  };
  let livePids: Set<number>;

  const all = () => emitted.flatMap((e) => e.chunks);
  const side = (chunks: StreamChunk[]) => chunks.reduce(reduceChatState, initialChatState());
  // Rollout lines as Codex 0.160.0 writes them (codex-rollout.ts has the shapes).
  const rolloutLine = (type: string, payload: object) => line({ timestamp: 't', type, payload });
  // The `codex` shim's usage capture: provider, CODEX_HOME, cwd, its own pid.
  const codexCapture = () => `double0-usage 1\ncodex\n\n${dir}\n${CODEX_PID}\n`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'double0-cli-codex-'));
    claudeRecords = join(dir, 'claude-sessions');
    codexRecords = join(dir, 'codex-sessions');
    mkdirSync(claudeRecords);
    mkdirSync(codexRecords);
    rollout = join(dir, 'rollout-2026-10-05T10-00-00-th1.jsonl');
    usage = join(dir, 'usage');
    writeFileSync(usage, codexCapture());
    emitted = [];
    livePids = new Set([CODEX_PID]);
    // No markers: Codex fires SessionStart at its first prompt, and none at
    // all while its hooks are untrusted.
    // Codex's composer, as its screen shows it between turns.
    terminal = { alive: true, status: null, inputs: [], screen: ['› ', '', '  ? for shortcuts'] };
    chats = new CliChats({
      recordsDir: claudeRecords,
      codexRecordsDir: codexRecords,
      pollMs: 60_000,
      configDirs: () => [],
      releaseGraceMs: 20,
      usageFile: () => usage,
      pidAlive: (pid) => livePids.has(pid),
      emit: (_id, chunks, reset, at) => emitted.push({ chunks, reset, ...(at ? { at } : {}) }),
      terminal: {
        exists: () => true,
        input: (_id, data) => terminal.inputs.push(data),
        foregroundBusy: async () => terminal.alive,
        agentStatus: async () => (terminal.alive ? terminal.status : null),
        mayDrive: () => true,
        screen: () => terminal.screen,
        screenSettled: async () => {},
      },
    });
  });

  afterEach(async () => {
    await chats.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to type while Codex shows its own dialog', async () => {
    await chats.open(PTY);
    // Untrusted hooks: no markers, no requests - only the screen tells.
    terminal.screen = [
      'Would you like to run the following command?',
      '› 1. Yes, proceed',
      '  2. No',
    ];
    expect(await chats.prompt(PTY, 'hi')).toEqual({
      error: 'Codex is showing a dialog. Answer it in the terminal first.',
    });
    terminal.screen = null;
    expect(await chats.prompt(PTY, 'hi')).toMatchObject({ error: expect.any(String) });
    expect(terminal.inputs).toEqual([]);
  });

  it('follows a live Codex before its first prompt and types the prompt in', async () => {
    const s = side((await chats.open(PTY))!);
    expect(s.agent).toMatchObject({ name: 'Codex' });
    expect(s.commands.find((c) => c.name === 'review')).toBeTruthy();
    // Its permission folder is the Codex record's, never the Claude one's.
    expect(existsSync(join(codexRecords, `${TAB}.ask`))).toBe(true);
    expect(existsSync(join(claudeRecords, `${TAB}.ask`))).toBe(false);
    expect(await chats.prompt(PTY, 'list the files')).toEqual({ ok: true });
    expect(terminal.inputs).toEqual(['\u001b[200~list the files\u001b[201~', '\r']);
  });

  it('refuses a prompt once that Codex has exited', async () => {
    await chats.open(PTY);
    livePids.delete(CODEX_PID);
    expect(await chats.prompt(PTY, 'hi')).toEqual({
      error: 'Codex is not running in this terminal. Start it there first.',
    });
    // Still Codex's chat: its conversation stays until another CLI starts.
    await chats.open(PTY);
    expect(emitted.some((e) => e.reset)).toBe(false);
    expect(side(all()).agent).toMatchObject({ name: 'Codex' });
  });

  it('shows the rollout the SessionStart hook recorded', async () => {
    writeFileSync(join(codexRecords, `${TAB}.transcript`), rollout);
    writeFileSync(
      rollout,
      rolloutLine('session_meta', { id: 'th1', cwd: dir, history_mode: 'paginated' }) +
        rolloutLine('event_msg', { type: 'task_started', turn_id: 'u1' }) +
        rolloutLine('event_msg', {
          type: 'item_completed',
          item: { type: 'UserMessage', id: 'i', content: [{ type: 'text', text: 'hi' }] },
        }) +
        rolloutLine('response_item', {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hello.' }],
        }) +
        rolloutLine('event_msg', { type: 'task_complete', turn_id: 'u1' }),
    );
    // A Claude record for the same tab (an earlier `claude` there) is not read.
    writeFileSync(join(claudeRecords, `${TAB}.transcript`), join(dir, 'claude.jsonl'));
    const chunks = (await chats.open(PTY))!;
    const texts = chunks.filter((c) => c.type === 'TEXT_MESSAGE_CONTENT');
    expect(texts.map((c) => (c as { delta: string }).delta)).toEqual(['hi', 'Hello.']);
    expect(side(chunks).state).toBe('ready');
  });

  it('answers a Codex approval with allow or deny, or hands it to the terminal', async () => {
    writeFileSync(join(codexRecords, `${TAB}.transcript`), rollout);
    writeFileSync(
      rollout,
      rolloutLine('event_msg', { type: 'task_started', turn_id: 'u1' }) +
        rolloutLine('event_msg', {
          type: 'item_completed',
          item: { type: 'UserMessage', id: 'i', content: [{ type: 'text', text: 'clean' }] },
        }) +
        rolloutLine('response_item', {
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'rm -rf build' }),
          call_id: 'call_1',
        }),
    );
    await chats.open(PTY);
    const ask = join(codexRecords, `${TAB}.ask`);
    terminal.status = 'needs-input';
    livePids.add(4242);
    // Codex's request: no call id, no permission suggestions.
    writeFileSync(
      join(ask, '4242.req'),
      JSON.stringify({
        hook_event_name: 'PermissionRequest',
        turn_id: 'u1',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf build' },
      }),
    );
    const s = side((await chats.open(PTY))!);
    expect(s.permissions).toEqual([
      {
        requestId: '4242',
        toolCallId: 'call_1',
        title: null,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          { optionId: 'terminal', name: 'More options in the terminal', kind: 'reject_once' },
        ],
      },
    ]);
    // "Always" is Claude's: the Codex hook cannot add permissions.
    expect(await chats.respond(PTY, '4242', 'always')).toBe(false);
    expect(await chats.respond(PTY, '4242', 'allow')).toBe(true);
    expect(readFileSync(join(ask, '4242.ans'), 'utf8')).toBe('allow\n');

    // The next one goes to Codex's own dialog: the request is withdrawn and
    // its hook returns no decision.
    livePids.add(4343);
    writeFileSync(
      join(ask, '4343.req'),
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf dist' } }),
    );
    await chats.open(PTY);
    expect(await chats.respond(PTY, '4343', 'terminal')).toBe(true);
    expect(existsSync(join(ask, '4343.req'))).toBe(false);
    expect(existsSync(join(ask, '4343.ans'))).toBe(false);
    expect(side(all()).permissions).toEqual([]);
    // Codex's dialog is open now: typing would answer it.
    expect(await chats.prompt(PTY, 'hi')).toMatchObject({
      error: expect.stringMatching(/^Codex is waiting/),
    });
  });

  it('starts over on Claude when Codex exits and Claude runs in the tab', async () => {
    await chats.open(PTY);
    emitted = [];
    livePids.delete(CODEX_PID);
    writeFileSync(usage, `double0-usage 1\nclaude\n\n${dir}\n{}`);
    const s = side((await chats.open(PTY))!);
    expect(emitted[0]).toEqual({ chunks: [], reset: true });
    expect(s.agent).toMatchObject({ name: 'Claude Code' });
    // The permission folder moved with it.
    expect(existsSync(join(codexRecords, `${TAB}.ask`))).toBe(false);
    expect(existsSync(join(claudeRecords, `${TAB}.ask`))).toBe(true);
  });
});
