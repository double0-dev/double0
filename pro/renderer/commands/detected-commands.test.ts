import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import {
  detectedCount,
  detectedId,
  isDetectedId,
  savedNameFor,
  touchesManifest,
  useDetectedCommands,
  type DetectedGroup,
} from './detected-commands';

const group = (id: string, label: string, kind: DetectedGroup['kind'] = 'package') =>
  ({ id, kind, label, runner: '', commands: [] }) as DetectedGroup;
const cmd = { key: 'k', name: 'dev', command: 'pnpm run dev', detail: 'vite' };

describe('detected commands', () => {
  it('rescans only for the files detection reads', () => {
    expect(touchesManifest(['/r/package.json'])).toBe(true);
    expect(touchesManifest(['/r/.vscode/tasks.json'])).toBe(true);
    expect(touchesManifest(['/r/pnpm-lock.yaml'])).toBe(true);
    expect(touchesManifest(['/r/src/app.ts', '/r/README.md'])).toBe(false);
    // An install rewrites thousands of these - never a rescan.
    expect(touchesManifest(['/r/node_modules/vite/package.json'])).toBe(false);
  });

  it('rescans for the Gradle and Xcode files the mobile groups come from', () => {
    expect(touchesManifest(['/r/settings.gradle.kts'])).toBe(true);
    expect(touchesManifest(['/r/app/build.gradle'])).toBe(true);
    expect(touchesManifest(['/r/.idea/workspace.xml'])).toBe(true);
    expect(touchesManifest(['/r/.idea/runConfigurations/Run_all_tests.xml'])).toBe(true);
    expect(touchesManifest(['/r/.run/Assemble.run.xml'])).toBe(true);
    expect(touchesManifest(['/r/ios/App.xcodeproj/xcshareddata/xcschemes/App Dev.xcscheme'])).toBe(
      true,
    );
    expect(touchesManifest(['/r/.idea/misc.xml', '/r/app/src/main/AndroidManifest.xml'])).toBe(
      false,
    );
    // A build writes into these - never a rescan.
    expect(touchesManifest(['/r/app/build/intermediates/build.gradle'])).toBe(false);
  });

  it('names a saved copy after its package unless it is the root’s', () => {
    expect(savedNameFor(group('package:.', 'package.json'), cmd)).toBe('dev');
    expect(savedNameFor(group('package:packages/web', 'packages/web'), cmd)).toBe('web: dev');
    expect(savedNameFor(group('vscode', '.vscode/tasks.json', 'vscode'), cmd)).toBe('dev');
  });

  it('keeps detected shells apart from saved ones', () => {
    expect(detectedId('package:.:dev')).toBe('auto:package:.:dev');
    expect(isDetectedId('auto:package:.:dev')).toBe(true);
    // Saved commands are uuids.
    expect(isDetectedId('5b1c0f8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f')).toBe(false);
  });

  it('counts across groups', () => {
    const g = { ...group('a', 'a'), commands: [cmd, cmd] };
    expect(detectedCount([g, { ...g, commands: [cmd] }])).toBe(3);
  });
});

// Remote sessions: main reads a host's manifests through its
// files, so the hook asks for a remote root like a local one and watches it
// (fs:watch is host-aware); a host that is away keeps the last list.
describe('useDetectedCommands on a remote host', () => {
  it('lists the host project’s commands and watches its folder', async () => {
    const detect = vi.fn(async () => ({ groups: [group('a', 'a')] }));
    const watch = vi.fn(async () => ({ ok: true }));
    stubApi({
      commands: { detect },
      fs: { watch, unwatch: vi.fn(), onChanged: vi.fn(() => () => {}) },
    });
    const { result } = renderHook(() => useDetectedCommands('/home/emmaw/acme', true));
    await waitFor(() => expect(result.current.groups).toEqual([group('a', 'a')]));
    expect(detect).toHaveBeenCalledWith('/home/emmaw/acme');
    expect(watch).toHaveBeenCalledWith('/home/emmaw/acme');
  });

  it('keeps the last list while the host is unreachable', async () => {
    let answer: unknown = { groups: [group('b', 'b')] };
    const detect = vi.fn(async () => answer);
    stubApi({
      commands: { detect },
      fs: {
        watch: vi.fn(async () => ({ ok: true })),
        unwatch: vi.fn(),
        onChanged: vi.fn(() => () => {}),
      },
    });
    const { result } = renderHook(() => useDetectedCommands('/home/emmaw/other', true));
    await waitFor(() => expect(result.current.groups).toEqual([group('b', 'b')]));
    answer = { error: 'Host is unreachable', code: 'EHOSTDOWN' };
    result.current.rescan();
    await waitFor(() => expect(detect).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(result.current.groups).toEqual([group('b', 'b')]);
  });
});
