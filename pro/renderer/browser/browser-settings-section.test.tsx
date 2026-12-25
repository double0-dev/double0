import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PROJECTS = [
  { id: 'p1', name: 'shop', path: '/r/shop', color: '#a8c945', pinned: false, sortOrder: 0 },
  { id: 'p2', name: 'docs', path: '/r/docs', color: '#6366f1', pinned: false, sortOrder: 1 },
];
// Only docs has a row of its own: agents off (eval ticked before, now moot).
const SETTINGS = [{ id: 'p2', agentBrowser: false, agentBrowserEval: true }];

const browser = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  insert: vi.fn(),
  update: vi.fn(),
  preload: vi.fn(async () => undefined),
}));
vi.mock('../db/collections', () => ({
  projectBrowserCollection: {
    has: (id: string) => browser.rows.has(id),
    get: (id: string) => browser.rows.get(id),
    insert: browser.insert,
    update: browser.update,
    preload: browser.preload,
  },
}));

// Each live query answers by the collection it reads.
vi.mock('@tanstack/react-db', async (importOriginal) => {
  const { projectBrowserCollection } = await import('../db/collections');
  return {
    ...(await importOriginal<typeof import('@tanstack/react-db')>()),
    useLiveQuery: (query: (q: { from: (o: object) => object }) => unknown) => {
      let source: unknown;
      query({
        from: (o) => {
          source = Object.values(o)[0];
          return {};
        },
      });
      return { data: source === projectBrowserCollection ? SETTINGS : PROJECTS, isReady: true };
    },
  };
});

const { BrowserSettingsSection } = await import('./browser-settings-section');
const { projectBrowserPolicy } = await import('./project-browser');

beforeEach(() => {
  browser.rows = new Map(SETTINGS.map((r) => [r.id, r]));
  browser.insert.mockClear();
  browser.update.mockClear();
  browser.preload.mockClear();
});

describe('Settings › Browser', () => {
  it('reads the defaults for a project without a row and creates the row on its first change', async () => {
    render(<BrowserSettingsSection />);
    const shop = within(screen.getByRole('region', { name: 'shop' }));
    expect(
      shop.getByRole('switch', { name: 'Agents can use the browser' }).getAttribute('aria-checked'),
    ).toBe('true');
    expect(shop.getByRole('switch', { name: 'Allow eval' }).getAttribute('aria-checked')).toBe(
      'false',
    );
    await userEvent.click(shop.getByRole('switch', { name: 'Allow eval' }));
    expect(browser.update).not.toHaveBeenCalled();
    expect(browser.insert).toHaveBeenCalledTimes(1);
    expect(browser.insert.mock.calls[0][0]).toMatchObject({
      id: 'p1',
      agentBrowser: true,
      agentBrowserEval: true,
    });
  });

  it('dims eval (and shows it off) while agents are off, and changes an existing row in place', async () => {
    render(<BrowserSettingsSection />);
    const docs = within(screen.getByRole('region', { name: 'docs' }));
    const evalSwitch = docs.getByRole('switch', { name: 'Allow eval' });
    expect(evalSwitch.getAttribute('aria-checked')).toBe('false');
    expect((evalSwitch as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(docs.getByRole('switch', { name: 'Agents can use the browser' }));
    expect(browser.insert).not.toHaveBeenCalled();
    expect(browser.update.mock.calls[0][0]).toBe('p2');
    const draft = { agentBrowser: false, agentBrowserEval: true };
    (browser.update.mock.calls[0][1] as (d: typeof draft) => void)(draft);
    expect(draft).toEqual({ agentBrowser: true, agentBrowserEval: true });
  });
});

describe("an agent's browser policy", () => {
  // The first `d0 browser` request of a window may come before anything there
  // loaded the table; read early, the defaults would allow what was switched off.
  it('waits for the table before it reads a row', async () => {
    let loaded = false;
    browser.rows = new Map();
    browser.preload.mockImplementationOnce(async () => {
      await Promise.resolve();
      browser.rows = new Map(SETTINGS.map((r) => [r.id, r]));
      loaded = true;
    });
    const policy = await projectBrowserPolicy('p2');
    expect(loaded).toBe(true);
    expect(policy).toEqual({ agents: false, eval: false });
  });

  it('gives the defaults to a project without a row, and eval only with the browser on', async () => {
    expect(await projectBrowserPolicy('p1')).toEqual({ agents: true, eval: false });
    expect(await projectBrowserPolicy(undefined)).toEqual({ agents: true, eval: false });
    browser.rows.set('p3', { id: 'p3', agentBrowser: true, agentBrowserEval: true });
    expect(await projectBrowserPolicy('p3')).toEqual({ agents: true, eval: true });
  });
});
