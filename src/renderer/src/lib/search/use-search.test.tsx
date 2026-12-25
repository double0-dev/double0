import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridgeSlots, stubApi } from '@renderer/test-support';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { applyHostStatuses, resetHostStatusesForTest } from '@renderer/lib/hosts/host-status';
import type { HostStatus } from '@renderer/lib/hosts/host-status';
import { HostIndexNotes } from '@renderer/routes/_app/-components/search-everywhere/host-index-notes';
import { useFileIndex } from './use-search';

/**
 * The palette's file index: a remote host's files land after
 * the local list, and main's `search:indexChanged` makes an open palette ask
 * again; a closed one does not listen.
 */

const file = (name: string, hostId: string | null = null) => ({
  path: `/w/${name}`,
  name,
  projectId: 'p',
  projectName: 'acme',
  hostId,
});

describe('useFileIndex', () => {
  it('asks again when a host’s index lands, only while open', async () => {
    let answer: unknown = { files: [file('main.ts')], pending: ['h1'], unreachable: [] };
    const listFiles = vi.fn(async () => answer);
    let changed: (() => void) | null = null;
    const off = vi.fn();
    stubApi({
      search: {
        listFiles,
        onIndexChanged: vi.fn((cb: () => void) => {
          changed = cb;
          return off;
        }),
      },
    });
    const { result, rerender } = renderHook(({ open }) => useFileIndex(open), {
      initialProps: { open: true },
    });
    await waitFor(() => expect(result.current.pending).toEqual(['h1']));
    answer = { files: [file('main.ts'), file('app.ts', 'h1')], pending: [], unreachable: [] };
    act(() => changed?.());
    await waitFor(() => expect(result.current.files).toHaveLength(2));
    expect(result.current.pending).toEqual([]);
    rerender({ open: false });
    expect(off).toHaveBeenCalled();
  });

  it('asks again when a host connects while open', async () => {
    const listFiles = vi.fn(async () => ({ files: [], pending: [], unreachable: ['h2'] }));
    stubApi({ search: { listFiles, onIndexChanged: vi.fn(() => () => {}) } });
    applyHostStatuses([{ id: 'h2', state: 'idle' } as HostStatus]);
    renderHook(() => useFileIndex(true));
    await waitFor(() => expect(listFiles).toHaveBeenCalledTimes(1));
    act(() => applyHostStatuses([{ id: 'h2', state: 'connected' } as HostStatus]));
    await waitFor(() => expect(listFiles).toHaveBeenCalledTimes(2));
    resetHostStatusesForTest();
  });

  it('reads an older answer with no host fields as having none', async () => {
    stubApi({ search: { listFiles: vi.fn(async () => ({ files: [file('a.ts')] })) } });
    const { result } = renderHook(() => useFileIndex(true));
    await waitFor(() => expect(result.current.files).toHaveLength(1));
    expect(result.current).toMatchObject({ pending: [], unreachable: [] });
  });
});

describe('HostIndexNotes', () => {
  const label = (id: string) => (id === 'h1' ? 'build-box' : 'gpu-box');
  const status = (id: string, state: HostStatus['state']) => ({ id, state }) as HostStatus;

  afterEach(() => {
    resetHostStatusesForTest();
    resetRendererExtensionForTest();
  });

  it('says which host is indexing and which is away, with its last list', () => {
    applyHostStatuses([status('h2', 'unreachable')]);
    render(
      <HostIndexNotes
        index={{
          files: [{ ...file('app.ts', 'h2'), stale: true }],
          pending: ['h1'],
          unreachable: ['h2'],
        }}
        label={label}
      />,
    );
    const notes = screen.getByTestId('search-host-index');
    expect(notes).toHaveTextContent('Indexing build-box…');
    expect(notes).toHaveTextContent('gpu-box is unreachable - showing the last list');
  });

  it('calls a host nobody connected "not connected", and says when nothing of it is listed', () => {
    // Main keeps a host's last list in memory only: after a restart there is
    // none, and "showing the last list" over no results read as a broken search.
    applyHostStatuses([status('h2', 'idle')]);
    render(
      <HostIndexNotes index={{ files: [], pending: [], unreachable: ['h2'] }} label={label} />,
    );
    expect(screen.getByTestId('search-host-index')).toHaveTextContent(
      'gpu-box is not connected - its files are not listed',
    );
  });

  it('connects the host on Connect, and only then', async () => {
    const connect = vi.fn(async () => null);
    stubApi({
      hosts: { connect, statuses: vi.fn(async () => []), onChanged: vi.fn(() => () => {}) },
    });
    installRendererExtension(bridgeSlots());
    applyHostStatuses([status('h2', 'idle')]);
    render(
      <HostIndexNotes index={{ files: [], pending: [], unreachable: ['h2'] }} label={label} />,
    );
    expect(connect).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Connect' }));
    expect(connect).toHaveBeenCalledWith('h2');
    act(() => applyHostStatuses([status('h2', 'connecting')]));
    expect(screen.getByTestId('search-host-index')).toHaveTextContent('Connecting to gpu-box…');
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
  });

  it('offers no Connect where nothing can connect a host (an app without extensions)', () => {
    render(
      <HostIndexNotes index={{ files: [], pending: [], unreachable: ['h2'] }} label={label} />,
    );
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
  });

  it('shows nothing when every host is indexed', () => {
    const { container } = render(
      <HostIndexNotes index={{ files: [], pending: [], unreachable: [] }} label={label} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
