import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ChatComposer } from './chat-composer';

const props = {
  active: false,
  busy: false,
  disabled: false,
  error: null,
  acceptsImages: false,
  onStop: () => {},
};

describe('ChatComposer', () => {
  it('keeps text typed while a send is in flight', async () => {
    let finish!: (ok: boolean) => void;
    const onSend = vi.fn(() => new Promise<boolean>((r) => (finish = r)));
    render(<ChatComposer {...props} commands={[]} onSend={onSend} />);
    const box = screen.getByRole('textbox', { name: 'Message the agent' }) as HTMLTextAreaElement;
    const user = userEvent.setup();
    await user.click(box);
    await user.paste('first');
    await user.keyboard('{Enter}');
    await user.paste(' and more');
    await act(async () => finish(true));
    expect(onSend).toHaveBeenCalledWith('first', []);
    expect(box.value).toBe('first and more');
  });

  it('takes the highlighted command on Enter before sending it', async () => {
    const onSend = vi.fn(async () => true);
    const commands = [{ name: 'compact', description: 'Summarize' }];
    render(<ChatComposer {...props} commands={commands} onSend={onSend} />);
    const box = screen.getByRole('textbox', { name: 'Message the agent' }) as HTMLTextAreaElement;
    const user = userEvent.setup();
    await user.click(box);
    await user.keyboard('/comp{Enter}');
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe('/compact ');
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledWith('/compact', []);
  });

  it("offers the folder's files after @ and inserts the picked one, asking for the files first", async () => {
    const onSend = vi.fn(async () => true);
    const onMention = vi.fn();
    const files = ['src/pipeline/deploy.ts', 'src/pipeline/rename.ts', 'README.md'];
    render(
      <ChatComposer
        {...props}
        commands={[]}
        onSend={onSend}
        mentionFiles={files}
        onMention={onMention}
      />,
    );
    const box = screen.getByRole('textbox', { name: 'Message the agent' }) as HTMLTextAreaElement;
    const user = userEvent.setup();
    await user.click(box);
    await user.paste('Look at @renam');
    expect(onMention).toHaveBeenCalled();
    expect(screen.getByRole('listbox', { name: 'Files' })).toBeTruthy();
    await user.keyboard('{Enter}');
    // Enter took the file; the prompt is not sent yet.
    expect(onSend).not.toHaveBeenCalled();
    expect(box.value).toBe('Look at @src/pipeline/rename.ts ');
    await user.keyboard('{Enter}');
    expect(onSend).toHaveBeenCalledWith('Look at @src/pipeline/rename.ts', []);
  });

  it('searches the earlier prompts on Ctrl+R and gives the draft back on Esc', async () => {
    const onSend = vi.fn(async () => true);
    const history = ['Rename the pipeline', 'Deploy to staging', 'Rename the job'];
    render(<ChatComposer {...props} commands={[]} onSend={onSend} history={history} />);
    const box = screen.getByRole('textbox', { name: 'Message the agent' }) as HTMLTextAreaElement;
    const user = userEvent.setup();
    await user.click(box);
    await user.paste('half a thought');
    await user.keyboard('{Control>}r{/Control}');
    expect(box.value).toBe('');
    await user.paste('rename');
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    // Newest first.
    expect(options).toEqual(['Rename the job', 'Rename the pipeline']);
    await user.keyboard('{Escape}');
    expect(box.value).toBe('half a thought');
    await user.keyboard('{Control>}r{/Control}');
    await user.paste('deploy');
    await user.keyboard('{Enter}');
    expect(box.value).toBe('Deploy to staging');
    expect(onSend).not.toHaveBeenCalled();
  });
});
