import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushServersForTests, resetServersForTests } from './servers';
import { addHost, getHosts, removeHost } from '../hosts/hosts-store';
import { TerminalServerChip } from './terminal-server-chip';

// The chip over a terminal that announced a dev server, and over a
// terminal on a remote host whose server main forwards to a local port:
// the chip names the host and its
// port, the button opens the LOCAL URL.

beforeEach(() => resetServersForTests());
afterEach(() => {
  cleanup();
  for (const h of getHosts()) removeHost(h.id);
});

describe('TerminalServerChip', () => {
  it('shows a local server by its origin and opens it', async () => {
    pushServersForTests('p1', ['http://localhost:5173']);
    const onOpen = vi.fn();
    render(<TerminalServerChip ptyId="p1" onOpen={onOpen} />);
    expect(screen.getByText('localhost:5173')).toBeTruthy();
    expect(screen.getByRole('status').getAttribute('title')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Open preview/ }));
    expect(onOpen).toHaveBeenCalledWith('http://localhost:5173');
  });

  it('names the host and port of a forwarded server, and opens its local URL', async () => {
    const host = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    });
    const url = 'http://127.0.0.1:41234';
    pushServersForTests(
      'p1',
      [url],
      [
        {
          url,
          hostId: host.id,
          port: 5173,
          remote: 'localhost:5173',
          open: true,
          remembered: null,
        },
      ],
    );
    const onOpen = vi.fn();
    render(<TerminalServerChip ptyId="p1" onOpen={onOpen} />);
    expect(screen.getByText('build-box:5173')).toBeTruthy();
    expect(screen.getByRole('status').getAttribute('title')).toBe(
      "localhost:5173 on build-box, forwarded to 127.0.0.1:41234 - the server's localhost is build-box",
    );
    await userEvent.click(screen.getByRole('button', { name: /Open preview/ }));
    expect(onOpen).toHaveBeenCalledWith(url);
  });

  it('names a remote server nobody opened yet, and says opening forwards it', async () => {
    const host = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    });
    const url = 'http://localhost:5173';
    pushServersForTests(
      'p1',
      [url],
      [
        {
          url,
          hostId: host.id,
          port: 5173,
          remote: 'localhost:5173',
          open: false,
          remembered: null,
        },
      ],
    );
    const onOpen = vi.fn();
    render(<TerminalServerChip ptyId="p1" onOpen={onOpen} />);
    expect(screen.getByText('build-box:5173')).toBeTruthy();
    expect(screen.getByRole('status').getAttribute('title')).toMatch(/opening it forwards it/);
    // The opener (openBrowser) does the forwarding; the chip hands it the URL.
    await userEvent.click(screen.getByRole('button', { name: /Open preview/ }));
    expect(onOpen).toHaveBeenCalledWith(url);
  });
});
