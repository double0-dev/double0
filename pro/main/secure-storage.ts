/**
 * Which secrets safeStorage may hold on this machine. Linux without a keyring
 * (no GNOME Keyring / KWallet: WSL, a bare window manager, a remote desktop)
 * selects the `basic_text` backend, a fixed built-in password: plaintext in
 * all but name. Tokens that reach other services (GitHub / GitLab / Jira
 * tokens, agent API keys) are kept only with a real keyring: every token
 * store checks `canKeepSecrets`, never `isEncryptionAvailable()` alone.
 */

export type SafeStorageLike = {
  isEncryptionAvailable: () => boolean;
  getSelectedStorageBackend?: () => string;
};

function weakBackend(storage: SafeStorageLike, platform: NodeJS.Platform): boolean {
  return platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text';
}

/** Whether a token for another service may be stored: encryption under a real keyring. */
export function canKeepSecrets(storage: SafeStorageLike, platform: NodeJS.Platform): boolean {
  return storage.isEncryptionAvailable() && !weakBackend(storage, platform);
}

/** The refusal shown when a token cannot be kept, with the way out on Linux. */
export function secretsUnavailableMessage(platform: NodeJS.Platform): string {
  return platform === 'linux'
    ? 'Secure storage is unavailable - install and unlock a keyring (GNOME Keyring or KWallet) to save the token.'
    : 'Secure storage is unavailable on this system - cannot save the token.';
}
