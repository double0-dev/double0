import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TextPart } from '@tanstack/ai-react/ui';
import { fakeLayoutContext, stubApi, withLayout } from '@renderer/test-support';
import { chatMarkdownComponents, localImagePath } from './chat-markdown';

describe('localImagePath', () => {
  it('reads an absolute image path as a file', () => {
    expect(localImagePath('/tmp/shots/footer.png', null)).toBe('/tmp/shots/footer.png');
  });

  it('resolves a relative path in the agent folder, and none without one', () => {
    expect(localImagePath('./shots/a.jpg', '/repo')).toBe('/repo/shots/a.jpg');
    expect(localImagePath('shots/a.jpg', '/repo')).toBe('/repo/shots/a.jpg');
    expect(localImagePath('../a.webp', '/repo/app')).toBe('/repo/app/../a.webp');
    expect(localImagePath('shots/a.jpg', null)).toBeNull();
  });

  it('decodes escaped spaces', () => {
    expect(localImagePath('/tmp/my%20shot.png', null)).toBe('/tmp/my shot.png');
    expect(localImagePath('/tmp/100%.png', null)).toBe('/tmp/100%.png');
  });

  it('leaves web and inline images alone, and refuses what is no image', () => {
    expect(localImagePath('https://example.com/a.png', '/repo')).toBeNull();
    expect(localImagePath('//cdn.example.com/a.png', '/repo')).toBeNull();
    expect(localImagePath('', '/repo')).toBeNull();
    expect(localImagePath('/repo/.env', '/repo')).toBeNull();
    expect(localImagePath('/repo/logo.svg', '/repo')).toBeNull();
  });
});

describe('a chat reply with a Markdown image', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  let readFileBinary: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    readFileBinary = vi.fn(async (path: string) =>
      path === '/tmp/footer.png' ? { bytes: PNG } : { error: 'missing', code: 'ENOENT' },
    );
    stubApi({ fs: { readFileBinary } });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:shot') }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const reply = (md: string, cwd: string | null = '/repo') => (
    <TextPart content={md} components={chatMarkdownComponents(cwd)} />
  );

  // The bug: the page read `/tmp/footer.png` as a path on its own origin and
  // drew Chromium's broken-image icon.
  it('shows a screenshot the agent took from its file', async () => {
    render(reply('Done:\n\n![Filter column footer](/tmp/footer.png)'));
    const img = await screen.findByRole('img', { name: 'Filter column footer' });
    expect(img.getAttribute('src')).toBe('blob:shot');
    expect(readFileBinary).toHaveBeenCalledWith('/tmp/footer.png');
  });

  it('opens the file in a tab on a click in the workspace', async () => {
    const ctx = fakeLayoutContext();
    const user = userEvent.setup();
    render(reply('![Footer](/tmp/footer.png)'), { wrapper: withLayout(ctx) });
    await user.click(await screen.findByRole('img', { name: 'Footer' }));
    expect(ctx.openFile).toHaveBeenCalledWith('/tmp/footer.png');
  });

  it('names a file it cannot read instead of a broken image', async () => {
    render(reply('![Old shot](/tmp/gone.png)'));
    await waitFor(() => expect(screen.getByText('Old shot')).toBeTruthy());
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByTitle('Could not read /tmp/gone.png')).toBeTruthy();
  });

  it('loads a web image as is', () => {
    render(reply('![Badge](https://example.com/badge.png)'));
    expect(screen.getByRole('img', { name: 'Badge' }).getAttribute('src')).toBe(
      'https://example.com/badge.png',
    );
    expect(readFileBinary).not.toHaveBeenCalled();
  });

  it('keeps one components object per folder, so images are not remounted', () => {
    expect(chatMarkdownComponents('/repo')).toBe(chatMarkdownComponents('/repo'));
  });
});
