import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fakeLayoutContext, withLayout } from '@renderer/test-support';
import { DiffBlock, ToolCard } from './tool-card';

describe('DiffBlock', () => {
  const diff = { path: '/repo/src/math.js', oldText: 'a\nb\n', newText: 'a\nB\n' };

  it('shows the change git-style with its stats', () => {
    render(<DiffBlock diff={diff} />);
    expect(screen.getByText('+1')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();
    expect(screen.getByText('B')).toBeTruthy();
  });

  it('opens the file in an editor tab from the workspace', async () => {
    const ctx = fakeLayoutContext();
    const user = userEvent.setup();
    render(<DiffBlock diff={diff} />, { wrapper: withLayout(ctx) });
    await user.click(screen.getByRole('button', { name: /Open/ }));
    expect(ctx.openFile).toHaveBeenCalledWith('/repo/src/math.js');
  });

  it('offers no Open outside a workspace or for a relative path', () => {
    const { unmount } = render(<DiffBlock diff={diff} />);
    expect(screen.queryByRole('button', { name: /Open/ })).toBeNull();
    unmount();
    render(<DiffBlock diff={{ ...diff, path: 'src/math.js' }} />, {
      wrapper: withLayout(fakeLayoutContext()),
    });
    expect(screen.queryByRole('button', { name: /Open/ })).toBeNull();
  });
});

describe('ToolCard', () => {
  it('headlines with the agent title and expands to the command and output', async () => {
    const user = userEvent.setup();
    render(
      <ToolCard
        id="t1"
        name="execute"
        args='{"command":"npm test"}'
        detail={{ toolCallId: 't1', title: 'Run the tests', kind: 'execute', status: 'failed' }}
        output="1 failing"
      />,
    );
    expect(screen.getByText('Run the tests')).toBeTruthy();
    expect(screen.getByLabelText('Failed')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Run the tests/ }));
    expect(screen.getByText('$ npm test')).toBeTruthy();
    expect(screen.getByText('1 failing')).toBeTruthy();
  });

  it("shows an edit's diff at once, as the terminal does", () => {
    render(
      <ToolCard
        id="t2"
        name="Edit"
        args="{}"
        detail={{
          toolCallId: 't2',
          title: 'Edit src/math.js',
          kind: 'edit',
          status: 'completed',
          content: [
            { type: 'diff', path: '/repo/src/math.js', oldText: 'a\nb\n', newText: 'a\nB\n' },
          ],
        }}
        output={null}
      />,
    );
    // Not folded: the changed line is there without a click.
    expect(screen.getByText('B')).toBeTruthy();
    expect(screen.getByText('/repo/src/math.js')).toBeTruthy();
  });
});

describe('ToolCard output', () => {
  const open = async (name: RegExp) => {
    await userEvent.setup().click(screen.getByRole('button', { name }));
  };

  it("shows a command's git diff as a diff per file", async () => {
    render(
      <ToolCard
        id="t3"
        name="Bash"
        args='{"command":"git diff"}'
        detail={{ toolCallId: 't3', title: 'git diff', kind: 'execute', status: 'completed' }}
        output={
          'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const x = 1;\n+const x = 2;\n'
        }
      />,
    );
    await open(/git diff/);
    expect(screen.getByText('a.ts')).toBeTruthy();
    // The marker is its own cell, so the text row carries no `+` / `-`.
    const added = screen.getByText('+', { selector: 'span.w-4' }).closest('div');
    expect(added?.className).toContain('bg-success/20');
    expect(added?.textContent).toContain('const x = 2;');
  });

  it("colors a Read's text with its line numbers", async () => {
    render(
      <ToolCard
        id="t4"
        name="Read"
        args="{}"
        detail={{
          toolCallId: 't4',
          title: 'Read a.ts',
          kind: 'read',
          status: 'completed',
          locations: [{ path: '/repo/a.ts' }],
        }}
        output={'1\tconst x = 1;\n'}
      />,
    );
    await open(/Read a\.ts/);
    expect(screen.getByText('const').className).toContain('th-');
    expect(screen.queryByText(/1\tconst/)).toBeNull();
  });

  it('keeps a failed read plain', async () => {
    render(
      <ToolCard
        id="t5"
        name="Read"
        args="{}"
        detail={{
          toolCallId: 't5',
          title: 'Read a.ts',
          kind: 'read',
          status: 'failed',
          locations: [{ path: '/repo/a.ts' }],
        }}
        output="File does not exist."
      />,
    );
    await open(/Read a\.ts/);
    expect(screen.getByText('File does not exist.').tagName).toBe('PRE');
  });
});
