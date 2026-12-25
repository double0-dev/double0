import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dismissServer,
  forwardedAddress,
  getServers,
  getServerForward,
  isDismissedForTests,
  needsForward,
  openForwardAt,
  resolveServerUrl,
  restoredServerFor,
  pushServersForTests,
  resetServersForTests,
  sessionServers,
  subscribeServers,
  trackServers,
} from './servers';
import { stubApi } from '@renderer/test-support';

beforeEach(() => resetServersForTests());

describe('servers store', () => {
  it('seeds a terminal once from main and follows its pushes', async () => {
    const serverList = vi.fn(async () => [{ id: 'p1', urls: ['http://localhost:5173'] }]);
    let push: ((id: string, urls: string[]) => void) | undefined;
    stubApi({
      terminal: {
        serverList,
        onServers: (cb: (id: string, urls: string[]) => void) => {
          push = cb;
          return () => {};
        },
      },
    });
    trackServers(['p1']);
    trackServers(['p1']);
    await Promise.resolve();
    await Promise.resolve();
    expect(serverList).toHaveBeenCalledTimes(1);
    expect(getServers().get('p1')).toEqual(['http://localhost:5173']);
    push?.('p1', []);
    expect(getServers().has('p1')).toBe(false);
  });

  it('notifies only on a real change', () => {
    const listener = vi.fn();
    const off = subscribeServers(listener);
    pushServersForTests('p1', ['http://localhost:5173']);
    pushServersForTests('p1', ['http://localhost:5173']);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('forgets a dismissal once the server goes away', () => {
    const listener = vi.fn();
    subscribeServers(listener);
    pushServersForTests('p1', ['http://localhost:5173']);
    dismissServer('p1', 'http://localhost:5173/x');
    pushServersForTests('p1', []);
    pushServersForTests('p1', ['http://localhost:5173']);
    // Three pushes and a dismissal - all distinct states.
    expect(listener).toHaveBeenCalledTimes(4);
  });
});

describe('sessionServers', () => {
  it('lists a session’s servers once per origin, including its command shells', () => {
    const map = new Map<string, readonly string[]>([
      ['conversation:s1', ['http://localhost:5173']],
      ['pty-2', ['http://localhost:5173/other', 'http://localhost:6006']],
      ['commands:s1:dev', ['http://localhost:4321']],
      ['commands:s2:dev', ['http://localhost:9999']],
    ]);
    expect(sessionServers(map, ['conversation:s1', 'pty-2'], 's1')).toEqual([
      { url: 'http://localhost:5173', ptyId: 'conversation:s1' },
      { url: 'http://localhost:6006', ptyId: 'pty-2' },
      { url: 'http://localhost:4321', ptyId: 'commands:s1:dev' },
    ]);
  });
});

// Remote sessions: a remote terminal's server is announced as
// printed until the user opens it; opening goes through main's forward:open,
// after which main announces the local URL. The store keeps where each URL
// really runs, over every terminal that announces it.
describe('servers of a remote host', () => {
  const pending = {
    url: 'http://localhost:5173',
    hostId: 'build-box',
    port: 5173,
    remote: 'localhost:5173',
    open: false,
    remembered: null,
  };
  const opened = { ...pending, url: 'http://127.0.0.1:41234', open: true };

  it('keeps where each announced URL runs, and drops it once no terminal announces it', () => {
    pushServersForTests('p1', [opened.url], [opened]);
    expect(getServerForward(opened.url)).toMatchObject(opened);
    pushServersForTests('p1', []);
    expect(getServerForward(opened.url)).toBeNull();
  });

  it('ignores an entry for a URL the terminal does not announce', () => {
    pushServersForTests('p1', [], [opened]);
    expect(getServerForward(opened.url)).toBeNull();
  });

  // Review finding: two terminals on one URL - one stopping must not take the
  // other's label with it.
  it('keeps the label while another terminal still announces the URL', () => {
    pushServersForTests('p1', [opened.url], [opened]);
    pushServersForTests('p2', [opened.url], [opened]);
    pushServersForTests('p1', []);
    expect(getServerForward(opened.url)).toMatchObject(opened);
    pushServersForTests('p2', []);
    expect(getServerForward(opened.url)).toBeNull();
  });

  it('notices a changed entry even when the URL list is the same', () => {
    pushServersForTests('p1', [opened.url], [opened]);
    pushServersForTests('p1', [opened.url], [{ ...opened, port: 5174, remote: 'localhost:5174' }]);
    expect(getServerForward(opened.url)?.port).toBe(5174);
  });

  it('forwards a server nobody opened through main, and opens a local or open one as is', async () => {
    const openForward = vi.fn(async () => ({ url: 'http://127.0.0.1:41234' }));
    stubApi({ hosts: { openForward } });
    pushServersForTests('p1', [pending.url], [pending]);
    expect(needsForward(pending.url)).toBe(true);
    expect(await resolveServerUrl('http://localhost:5173')).toBe('http://127.0.0.1:41234');
    expect(openForward).toHaveBeenCalledWith('p1', 5173);
    // A deep link keeps its path, query and hash.
    pushServersForTests(
      'p1',
      ['http://localhost:5173/app?x=1'],
      [{ ...pending, url: 'http://localhost:5173/app?x=1' }],
    );
    expect(await resolveServerUrl('http://localhost:5173/app?x=1')).toBe(
      'http://127.0.0.1:41234/app?x=1',
    );
    openForward.mockClear();
    pushServersForTests('p1', [opened.url], [opened]);
    expect(needsForward(opened.url)).toBe(false);
    expect(await resolveServerUrl(opened.url)).toBe(opened.url);
    expect(await resolveServerUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(openForward).not.toHaveBeenCalled();
  });

  it('opens nothing when main refuses', async () => {
    stubApi({ hosts: { openForward: vi.fn(async () => ({ error: 'gone', code: 'ENOENT' })) } });
    pushServersForTests('p1', [pending.url], [pending]);
    expect(await resolveServerUrl(pending.url)).toBeNull();
  });

  it('finds the server a restored tab on its remembered local port belongs to', () => {
    pushServersForTests('p1', [pending.url], [{ ...pending, remembered: 51234 }]);
    expect(restoredServerFor('http://127.0.0.1:51234/app')?.port).toBe(5173);
    expect(restoredServerFor('http://127.0.0.1:51235/')).toBeNull();
    expect(restoredServerFor('http://localhost:51234/')).toBeNull();
  });

  it('keeps a dismissal when the opened server comes back as its local URL', () => {
    pushServersForTests('p1', [pending.url], [pending]);
    dismissServer('p1', pending.url);
    pushServersForTests('p1', [opened.url], [opened]);
    expect(getServers().get('p1')).toEqual([opened.url]);
    expect(isDismissedForTests('p1', opened.url)).toBe(true);
  });

  // After a Stop in Settings › Hosts › Forwards
  // the server is announced as printed again - and so is its chip, which the
  // open had dismissed under the same host-and-port key (it stayed hidden
  // until the server restarted).
  it('announces the chip again once the user stops an opened forward', () => {
    const listener = vi.fn();
    subscribeServers(listener);
    pushServersForTests('p1', [pending.url], [pending]);
    dismissServer('p1', pending.url);
    pushServersForTests('p1', [opened.url], [opened]);
    expect(isDismissedForTests('p1', opened.url)).toBe(true);
    listener.mockClear();
    pushServersForTests('p1', [pending.url], [{ ...pending, remembered: 41234 }]);
    expect(isDismissedForTests('p1', pending.url)).toBe(false);
    expect(listener).toHaveBeenCalled();
  });

  it('keeps a dismissal of a server nobody opened', () => {
    pushServersForTests('p1', [pending.url], [pending]);
    dismissServer('p1', pending.url);
    pushServersForTests('p1', [pending.url], [{ ...pending, remembered: 41234 }]);
    expect(isDismissedForTests('p1', pending.url)).toBe(true);
  });

  it("names a page on an open forward's local port by its host and port", () => {
    const labels: Record<string, string> = { 'build-box': 'Build box' };
    const labelOf = (id: string) => labels[id] ?? null;
    pushServersForTests('p1', [opened.url], [opened]);
    expect(forwardedAddress('http://127.0.0.1:41234/app?x=1', labelOf)).toBe('Build box:5173');
    expect(openForwardAt('http://127.0.0.1:41234/')?.port).toBe(5173);
    // Another local port, a local server, a host this window does not know.
    expect(forwardedAddress('http://127.0.0.1:41235/', labelOf)).toBeNull();
    expect(forwardedAddress('http://localhost:3000/', labelOf)).toBeNull();
    expect(forwardedAddress(opened.url, () => null)).toBeNull();
    // Not opened (yet, or any more): the printed URL is the host's own.
    pushServersForTests('p1', [pending.url], [pending]);
    expect(forwardedAddress('http://127.0.0.1:41234/', labelOf)).toBeNull();
    expect(openForwardAt(pending.url)).toBeNull();
  });

  it('leaves local servers without an entry', () => {
    pushServersForTests('p2', ['http://localhost:3000']);
    expect(getServerForward('http://localhost:3000')).toBeNull();
  });
});
