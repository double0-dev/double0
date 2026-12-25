import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEncryptedStore, type StoreCrypt } from './encrypted-store';

/** XOR-ish fake crypt: enough to prove values round-trip through the encrypt path. */
const fakeCrypt = (available = true): StoreCrypt => ({
  isAvailable: () => available,
  encrypt: (plain) => Buffer.from(`enc:${plain}`),
  decrypt: (blob) => {
    const s = blob.toString();
    if (!s.startsWith('enc:')) throw new Error('bad blob');
    return s.slice(4);
  },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'encrypted-store-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('createEncryptedStore', () => {
  it('round-trips values across instances (encrypted at rest)', () => {
    const path = join(dir, 'store.json');
    const a = createEncryptedStore(path, fakeCrypt());
    a.setItem('k', { hello: 'world' });

    const onDisk = readFileSync(path, 'utf8');
    expect(onDisk).not.toContain('world');
    expect(JSON.parse(onDisk).k.enc).toBeTruthy();

    const b = createEncryptedStore(path, fakeCrypt());
    expect(b.getItem('k')).toEqual({ hello: 'world' });
  });

  it('returns null for missing keys and after clearing', () => {
    const store = createEncryptedStore(join(dir, 'store.json'), fakeCrypt());
    expect(store.getItem('nope')).toBeNull();
    store.setItem('k', 'v');
    store.setItem('k', null);
    expect(store.getItem('k')).toBeNull();
  });

  it('falls back to plaintext when the keychain is unavailable', () => {
    const path = join(dir, 'store.json');
    const a = createEncryptedStore(path, fakeCrypt(false));
    a.setItem('k', 'value');
    expect(readFileSync(path, 'utf8')).toContain('value');
    expect(createEncryptedStore(path, fakeCrypt(false)).getItem('k')).toBe('value');
  });

  it('treats encrypted entries as absent when the keychain disappears', () => {
    const path = join(dir, 'store.json');
    createEncryptedStore(path, fakeCrypt()).setItem('k', 'secret');
    expect(createEncryptedStore(path, fakeCrypt(false)).getItem('k')).toBeNull();
  });
});
