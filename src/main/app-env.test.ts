import { describe, expect, it } from 'vitest';
// The environment rule behind the red dev launcher icon and the " - DEV"
// window-title suffix. Two things must never happen: a release reading DEV,
// and a dev instance looking like the release next to it in the dock.
import {
  decorateWindowTitle,
  isDemoInstance,
  isLoopbackUrl,
  resolveAppEnv,
  resolveDesktopProtocol,
  resolveShownEnv,
  resolveUserDataDir,
} from './app-env';

describe('resolveAppEnv', () => {
  it('is local for anything not packaged, flag or not', () => {
    expect(resolveAppEnv({ packaged: false, officialBuild: '1' })).toBe('local');
    expect(resolveAppEnv({ packaged: false, officialBuild: undefined })).toBe('local');
  });

  it('is production only for a package the release path built', () => {
    expect(resolveAppEnv({ packaged: true, officialBuild: '1' })).toBe('production');
  });

  it('is local for a package someone built themselves', () => {
    // scripts/main-env.mjs inlines `undefined` for an unset flag. Such a build
    // must never open the installed app's data, update itself or report crashes.
    expect(resolveAppEnv({ packaged: true, officialBuild: undefined })).toBe('local');
    expect(resolveAppEnv({ packaged: true, officialBuild: '0' })).toBe('local');
  });
});

describe('isLoopbackUrl', () => {
  it('recognises every spelling of this machine', () => {
    for (const url of [
      'http://localhost:3000',
      'http://localhost',
      'http://127.0.0.1:3000',
      'http://127.1.2.3',
      'http://[::1]:3000',
      'http://0.0.0.0:3000',
      'http://api.localhost:3000',
    ]) {
      expect(isLoopbackUrl(url), url).toBe(true);
    }
  });

  it('is false for a real host, including one that merely contains "localhost"', () => {
    expect(isLoopbackUrl('https://api.example.test')).toBe(false);
    expect(isLoopbackUrl('https://localhost.example.com')).toBe(false);
    expect(isLoopbackUrl('http://10.0.0.5:3000')).toBe(false);
  });

  it('treats an unparseable URL as loopback', () => {
    expect(isLoopbackUrl('not a url')).toBe(true);
    expect(isLoopbackUrl('')).toBe(true);
  });
});

describe('decorateWindowTitle', () => {
  it('suffixes a local instance so it reads apart from the release in the title bar', () => {
    expect(decorateWindowTitle('double0', 'local')).toBe('double0 - DEV');
    // Torn-off windows set their own title; the suffix follows whatever it is.
    expect(decorateWindowTitle('acme › login-flow', 'local')).toBe('acme › login-flow - DEV');
  });

  it('leaves a production title exactly as the renderer set it', () => {
    expect(decorateWindowTitle('double0', 'production')).toBe('double0');
  });
});

describe('resolveShownEnv', () => {
  it('is a demo instance only unpackaged with DOUBLE0_DEMO=1', () => {
    expect(isDemoInstance({ packaged: false, demo: '1' })).toBe(true);
    expect(isDemoInstance({ packaged: false, demo: undefined })).toBe(false);
    expect(isDemoInstance({ packaged: false, demo: 'true' })).toBe(false);
    expect(isDemoInstance({ packaged: true, demo: '1' })).toBe(false);
  });

  it('shows a dev instance as the release only with DOUBLE0_DEMO=1', () => {
    expect(resolveShownEnv({ env: 'local', packaged: false, demo: '1' })).toBe('production');
    expect(resolveShownEnv({ env: 'local', packaged: false, demo: undefined })).toBe('local');
    // Only the exact switch: a stray value is not a request to hide the tells.
    expect(resolveShownEnv({ env: 'local', packaged: false, demo: 'true' })).toBe('local');
  });

  it('never lets a local packaged build pass for the release', () => {
    expect(resolveShownEnv({ env: 'local', packaged: true, demo: '1' })).toBe('local');
  });

  it('leaves the release as it is', () => {
    expect(resolveShownEnv({ env: 'production', packaged: true, demo: undefined })).toBe(
      'production',
    );
  });
});

describe('resolveUserDataDir', () => {
  const join = (...parts: string[]): string => parts.join('/');
  const base = {
    appData: '/Users/emmaw/Library/Application Support',
    appName: 'double0-desktop',
    join,
  };

  it('gives a local instance its own folder next to the release one', () => {
    // Both builds used to share `double0-desktop`: the installed app quit
    // silently while `pnpm dev` held the single-instance lock (2026-09-16).
    expect(resolveUserDataDir({ ...base, env: 'local', explicit: false })).toBe(
      '/Users/emmaw/Library/Application Support/double0-desktop-dev',
    );
  });

  it("leaves the release's folder alone", () => {
    expect(resolveUserDataDir({ ...base, env: 'production', explicit: false })).toBeNull();
  });

  it('never overrides an explicit --user-data-dir, whatever the environment', () => {
    // The isolated second instance (CLAUDE.md › Driving the real app) passes
    // its own scratch folder on the command line.
    expect(resolveUserDataDir({ ...base, env: 'local', explicit: true })).toBeNull();
    expect(resolveUserDataDir({ ...base, env: 'production', explicit: true })).toBeNull();
  });

  it('leaves the installed app’s folder exactly where it was', () => {
    expect(resolveUserDataDir({ ...base, env: 'production', explicit: false })).toBeNull();
    expect(resolveUserDataDir({ ...base, env: 'local', explicit: false })).toBe(
      '/Users/emmaw/Library/Application Support/double0-desktop-dev',
    );
  });
});

describe('resolveDesktopProtocol', () => {
  // Both instances claiming one scheme let the OS hand the installed app's
  // links to the dev client.
  it('gives a local instance its own scheme', () => {
    expect(resolveDesktopProtocol('production', undefined)).toBe('com.double0.desktop');
    expect(resolveDesktopProtocol('local', undefined)).toBe('com.double0.desktop-dev');
  });

  it('lets an explicit VITE_DESKTOP_PROTOCOL win', () => {
    expect(resolveDesktopProtocol('local', 'com.example.app')).toBe('com.example.app');
    expect(resolveDesktopProtocol('production', 'com.example.app')).toBe('com.example.app');
  });
});
