import { describe, expect, it } from 'vitest';
import { tokenFor, verifyToken } from './agent-token';

const secret = Buffer.alloc(32, 7);

describe('agent tokens', () => {
  it('round-trips a pty id, colons and all', () => {
    expect(verifyToken(secret, tokenFor(secret, 'commands:s1:dev'))).toBe('commands:s1:dev');
  });

  it('refuses another secret, a swapped id, and garbage', () => {
    const t = tokenFor(secret, 'pty-a');
    expect(verifyToken(Buffer.alloc(32, 8), t)).toBeNull();
    expect(verifyToken(secret, t.replace('pty-a', 'pty-b'))).toBeNull();
    expect(verifyToken(secret, 'nodot')).toBeNull();
    expect(verifyToken(secret, 42)).toBeNull();
  });
});
