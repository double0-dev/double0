import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { stubApi } from '@renderer/test-support';
import { EXPLORER_DRAG_MIME, encodeExplorerDrag } from '@renderer/lib/terminal/file-drop';

// The stream decodes frames onto a canvas (WebCodecs) - out of scope here;
// these tests are about files dropped on the screen.
vi.mock('./device-stream', () => ({ startDeviceStream: () => () => {} }));

const { DeviceView } = await import('./device-view');
const { setDeviceOfTab } = await import('./device-tabs');

const IOS = 'ios:5A3F1C2E-8B4D-4E6F-9A1B-2C3D4E5F6A7B';
const TAB = 'device-tab-1';

let install: ReturnType<typeof vi.fn>;
let addMedia: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.localStorage.clear();
  install = vi.fn(async () => ({ ok: true }));
  addMedia = vi.fn(async () => ({ ok: true }));
  stubApi({
    devices: {
      list: vi.fn(async () => ({
        devices: [
          { id: IOS, platform: 'ios', name: 'iPhone 17', state: 'booted', physical: false },
        ],
      })),
      attach: vi.fn(async () => ({
        ok: true,
        pixelWidth: 1206,
        pixelHeight: 2622,
        capabilities: {
          input: true,
          tree: true,
          rotate: false,
          clipboard: true,
          buttons: [],
          logs: true,
        },
        logApp: null,
      })),
      release: vi.fn(async () => ({ ok: true })),
      activate: vi.fn(async () => ({ ok: true })),
      onPreparing: vi.fn(() => () => {}),
      onChanged: vi.fn(() => () => {}),
      availability: vi.fn(async () => ({ ios: { ok: true }, android: { ok: false } })),
      apps: vi.fn(async () => ({ apps: [], following: null })),
      install,
      addMedia,
    },
    files: { pathOf: (f: File) => `/work/${f.name}` },
  });
  setDeviceOfTab(TAB, IOS);
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

const view = () => (
  <DeviceView
    tabId={TAB}
    sessionId="session-1"
    cwd="/work"
    shown
    active
    onActivatePane={() => {}}
  />
);

/** A drag of OS files (their names; `pathOf` maps them under /work). */
function filesDrag(names: string[]): { dataTransfer: unknown } {
  const files = names.map((n) => new File(['x'], n));
  return {
    dataTransfer: {
      types: ['Files'],
      files,
      getData: () => '',
      dropEffect: 'none',
    },
  };
}

async function screenArea(): Promise<HTMLElement> {
  render(view());
  const screenEl = await screen.findByRole('application', { name: /iPhone 17 screen/ });
  return screenEl.parentElement!.parentElement as HTMLElement;
}

describe('DeviceView drop', () => {
  it('highlights the screen while files are dragged over it', async () => {
    const area = await screenArea();
    fireEvent.dragOver(area, filesDrag(['shot.png']));
    expect(screen.getByTestId('device-drop-target')).toHaveTextContent(
      'Drop to install the app or add photos and videos',
    );
    fireEvent.dragLeave(area, { relatedTarget: null });
    expect(screen.queryByTestId('device-drop-target')).toBeNull();
    // Text dragged out of a page is no file: no highlight.
    fireEvent.dragOver(area, { dataTransfer: { types: ['text/plain'] } });
    expect(screen.queryByTestId('device-drop-target')).toBeNull();
  });

  it('installs a built app and adds photos and videos, from their paths', async () => {
    const area = await screenArea();
    fireEvent.drop(area, filesDrag(['Pipeline.app', 'shot.png', 'clip.mov']));
    await waitFor(() =>
      expect(addMedia).toHaveBeenCalledWith(IOS, ['/work/shot.png', '/work/clip.mov']),
    );
    expect(install).toHaveBeenCalledWith(IOS, '/work/Pipeline.app');
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Installed Pipeline.app, added 2 photos and videos',
    );
  });

  it('says what the device takes when nothing dropped fits, and calls nothing', async () => {
    const area = await screenArea();
    fireEvent.drop(area, filesDrag(['app-debug.apk', 'notes.txt']));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Drop a built .app, photos or videos on a simulator',
    );
    expect(install).not.toHaveBeenCalled();
    expect(addMedia).not.toHaveBeenCalled();
  });

  it("refuses a host's files from the explorer - they are not on this computer", async () => {
    const area = await screenArea();
    const payload = encodeExplorerDrag({ hostId: 'build-box', paths: ['/home/emmaw/a.png'] });
    fireEvent.drop(area, {
      dataTransfer: {
        types: [EXPLORER_DRAG_MIME],
        files: [],
        getData: (t: string) => (t === EXPLORER_DRAG_MIME ? payload : ''),
      },
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Only files on this computer can go to a device',
    );
    expect(addMedia).not.toHaveBeenCalled();
  });

  it('shows the error main answers and stops there', async () => {
    install.mockResolvedValueOnce({ error: 'The app is not built for the simulator' });
    const area = await screenArea();
    fireEvent.drop(area, filesDrag(['Pipeline.app', 'shot.png']));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'The app is not built for the simulator',
    );
    expect(addMedia).not.toHaveBeenCalled();
  });
});

describe('DeviceView starting a stopped device', () => {
  it('boots a device main says is not running, then attaches it', async () => {
    // Picked from the toolbar's list while shut down: the tab starts it
    // itself instead of stopping at "not running - start it first".
    const api = window.api.devices as unknown as {
      attach: ReturnType<typeof vi.fn>;
      boot?: ReturnType<typeof vi.fn>;
    };
    const attached = await (api.attach as unknown as () => Promise<unknown>)();
    api.attach
      .mockReset()
      .mockResolvedValueOnce({
        error: 'Pixel is not running - start it first',
        code: 'ENOTRUNNING',
      })
      .mockResolvedValue(attached);
    api.boot = vi.fn(async () => ({ ok: true }));
    render(view());
    await screen.findByRole('application', { name: /iPhone 17 screen/ });
    expect(api.boot).toHaveBeenCalledWith(IOS);
    expect(api.attach).toHaveBeenCalledTimes(2);
  });

  it('shows why when the device does not start', async () => {
    const api = window.api.devices as unknown as {
      attach: ReturnType<typeof vi.fn>;
      boot?: ReturnType<typeof vi.fn>;
    };
    api.attach.mockReset().mockResolvedValue({ error: 'not running', code: 'ENOTRUNNING' });
    api.boot = vi.fn(async () => ({ error: 'The emulator is not installed', code: 'ENOEMULATOR' }));
    render(view());
    expect(await screen.findByText('The emulator is not installed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again/ })).toBeInTheDocument();
  });
});

describe('DeviceView shut down', () => {
  it('shuts the device down from its menu, stays off, and starts it again on Start', async () => {
    const api = window.api.devices as unknown as {
      attach: ReturnType<typeof vi.fn>;
      shutdown?: ReturnType<typeof vi.fn>;
      boot?: ReturnType<typeof vi.fn>;
    };
    api.shutdown = vi.fn(async () => ({ ok: true }));
    api.boot = vi.fn(async () => ({ ok: true }));
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    render(view());
    await screen.findByRole('application', { name: /iPhone 17 screen/ });
    await user.click(screen.getByRole('button', { name: /iPhone 17/ }));
    await user.click(await screen.findByRole('menuitem', { name: /Shut down iPhone 17/ }));
    expect(api.shutdown).toHaveBeenCalledWith(IOS);
    // Off until the user says Start: no attach in the meantime.
    expect(await screen.findByText('iPhone 17 is shut down')).toBeInTheDocument();
    const attaches = api.attach.mock.calls.length;
    await user.click(screen.getByRole('button', { name: /Start/ }));
    await screen.findByRole('application', { name: /iPhone 17 screen/ });
    expect(api.attach.mock.calls.length).toBeGreaterThan(attaches);
  });
});
