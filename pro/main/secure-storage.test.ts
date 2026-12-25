import { describe, expect, it } from 'vitest';

import { canKeepSecrets, secretsUnavailableMessage, type SafeStorageLike } from './secure-storage';

/** safeStorage as Electron 43 behaves (probed on Ubuntu, 2026-10-29). */
function fakeStorage(backend: string, available: boolean) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
  } satisfies SafeStorageLike;
}

describe('canKeepSecrets', () => {
  it('refuses tokens on the built-in key even where it reads as available', () => {
    // basic_text is a fixed password: a store that checked only
    // isEncryptionAvailable() would save GitHub / Jira tokens under it.
    expect(canKeepSecrets(fakeStorage('basic_text', true), 'linux')).toBe(false);
  });

  it('keeps tokens under a real keyring and on macOS / Windows', () => {
    expect(canKeepSecrets(fakeStorage('gnome_libsecret', true), 'linux')).toBe(true);
    expect(canKeepSecrets(fakeStorage('unknown', true), 'darwin')).toBe(true);
    expect(canKeepSecrets(fakeStorage('unknown', true), 'win32')).toBe(true);
    expect(canKeepSecrets(fakeStorage('unknown', false), 'win32')).toBe(false);
  });

  it('reads a storage without a backend getter (the test stubs) by availability', () => {
    expect(canKeepSecrets({ isEncryptionAvailable: () => true }, 'linux')).toBe(true);
    expect(canKeepSecrets({ isEncryptionAvailable: () => false }, 'linux')).toBe(false);
  });
});

describe('secretsUnavailableMessage', () => {
  it('names the way out on Linux only', () => {
    expect(secretsUnavailableMessage('linux')).toMatch(/keyring/);
    expect(secretsUnavailableMessage('win32')).not.toMatch(/keyring/);
  });
});
