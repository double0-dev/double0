import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * A small key-value file whose values are encrypted at rest with Electron's
 * safeStorage (OS keychain backed) - Jira's tokens live in one. Synchronous:
 * an in-memory map loaded once and written through on every set. The file is
 * 0o600. With no usable keychain values would be written as plaintext, so a
 * store of secrets refuses to save first (secure-storage.ts › canKeepSecrets).
 */

export interface StoreCrypt {
  isAvailable: () => boolean;
  encrypt: (plain: string) => Buffer;
  decrypt: (blob: Buffer) => string;
}

interface PersistedEntry {
  /** base64 of the safeStorage-encrypted JSON value. */
  enc?: string;
  /** Plaintext JSON value when encryption was unavailable at write time. */
  plain?: unknown;
}

export interface EncryptedStore {
  getItem: (name: string) => unknown | null;
  setItem: (name: string, value: unknown) => void;
}

export function createEncryptedStore(filePath: string, crypt: StoreCrypt): EncryptedStore {
  let cache: Map<string, unknown> | null = null;

  const load = (): Map<string, unknown> => {
    if (cache) return cache;
    cache = new Map();
    try {
      if (existsSync(filePath)) {
        const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, PersistedEntry>;
        for (const [key, entry] of Object.entries(raw)) {
          try {
            if (entry.enc && crypt.isAvailable()) {
              cache.set(key, JSON.parse(crypt.decrypt(Buffer.from(entry.enc, 'base64'))));
            } else if (entry.plain !== undefined) {
              cache.set(key, entry.plain);
            }
            // An encrypted entry without a usable keychain is unreadable -
            // treated as absent, so its owner asks the user to connect again.
          } catch (err) {
            console.error(`encrypted-store: dropping unreadable entry ${key}:`, err);
          }
        }
      }
    } catch (err) {
      console.error('encrypted-store: failed to load store, starting empty:', err);
    }
    return cache;
  };

  const persist = (): void => {
    const store = load();
    const out: Record<string, PersistedEntry> = {};
    for (const [key, value] of store) {
      if (crypt.isAvailable()) {
        out[key] = { enc: crypt.encrypt(JSON.stringify(value)).toString('base64') };
      } else {
        out[key] = { plain: value };
      }
    }
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(out), { mode: 0o600 });
  };

  return {
    getItem: (name) => {
      const value = load().get(name);
      return value === undefined ? null : value;
    },
    setItem: (name, value) => {
      const store = load();
      if (value === undefined || value === null) store.delete(name);
      else store.set(name, value);
      persist();
    },
  };
}
