import { describe, expect, it } from 'vitest';
import {
  groupToolRuns,
  toolCommand,
  toolDiffs,
  toolGroupSummary,
  toolHeadline,
  toolInput,
} from './tool-view';

describe('tool-view', () => {
  it('headlines with the agent title, else the tool name and its main argument', () => {
    expect(
      toolHeadline('execute', '{"command":"npm test"}', { toolCallId: 't', title: 'Run tests' }),
    ).toBe('Run tests');
    expect(toolHeadline('execute', '{"command":"npm test"}')).toBe('execute npm test');
    expect(toolHeadline('read', '{"file_path":"a.ts"}')).toBe('read a.ts');
    expect(toolHeadline('think', 'not json')).toBe('think');
  });

  it('picks the diff blocks out of the tool content', () => {
    expect(
      toolDiffs({
        toolCallId: 't',
        content: [
          { type: 'content', content: { type: 'text', text: 'x' } },
          { type: 'diff', path: 'a.ts', newText: 'b' },
        ],
      }),
    ).toEqual([{ path: 'a.ts', oldText: '', newText: 'b' }]);
    expect(toolDiffs(undefined)).toEqual([]);
  });

  it('reads the input from the raw input first, else the AG-UI arguments', () => {
    expect(toolInput('{"a":1}', { toolCallId: 't', rawInput: { b: 2 } })).toEqual({ b: 2 });
    expect(toolInput('{"a":1}')).toEqual({ a: 1 });
    expect(toolInput('{}')).toBeNull();
    expect(toolCommand({ command: 'ls' })).toBe('ls');
    expect(toolCommand({ path: 'x' })).toBeNull();
    expect(toolCommand(null)).toBeNull();
  });
});

describe('groupToolRuns', () => {
  type Part = { type: string; id?: string; content?: string };
  const call = (id: string): Part => ({ type: 'tool-call', id });
  const text = (content: string): Part => ({ type: 'text', content });
  const result = (id: string): Part => ({ type: 'tool-result', id });

  it('folds two or more calls in a row, across their results and blank text', () => {
    const parts = [text('Looking.'), call('a'), result('a'), text(' '), call('b'), text('Done.')];
    const shape = groupToolRuns(parts, () => false).map((s) =>
      s.kind === 'tools' ? s.parts.map((p) => p.part.id) : s.part.type,
    );
    expect(shape).toEqual(['text', ['a', 'b'], 'text']);
  });

  it('keeps a lone call, and an edit with its diff, as cards of their own', () => {
    const parts = [call('a'), text('then'), call('edit'), call('b'), call('c')];
    const shape = groupToolRuns(parts, (p) => p.id === 'edit').map((s) =>
      s.kind === 'tools' ? s.parts.map((p) => p.part.id) : (s.part.id ?? s.part.type),
    );
    expect(shape).toEqual(['a', 'text', 'edit', ['b', 'c']]);
  });
});

describe('toolGroupSummary', () => {
  it('says what the run did, the way the terminal does', () => {
    const done = (kind: string) => ({ toolCallId: 'x', kind, status: 'completed' });
    expect(toolGroupSummary([done('execute'), done('execute'), done('read')])).toBe(
      'Ran 2 commands, read 1 file',
    );
    expect(toolGroupSummary([done('search'), { toolCallId: 'y', kind: 'execute' }])).toBe(
      'Searching 1 pattern, running 1 command…',
    );
    expect(toolGroupSummary([done('mcp'), done('mcp')])).toBe('Used 2 tools');
  });
});
