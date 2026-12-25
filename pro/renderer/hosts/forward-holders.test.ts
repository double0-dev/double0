import { describe, expect, it, vi } from 'vitest';

vi.mock('@renderer/lib/collections', () => ({
  agentSessionsCollection: {
    get: (id: string) =>
      id === '0b9d7a8e-3c1f-4f2a-9e6d-5a4b3c2d1e0f' ? { id, label: 'Fix login' } : undefined,
  },
}));

import { holderText } from './forward-holders';

const SID = '0b9d7a8e-3c1f-4f2a-9e6d-5a4b3c2d1e0f';

describe('holderText (Settings › Hosts › Forwards)', () => {
  it('names the session behind a terminal or an agent, else the holder kind', () => {
    expect(holderText({ kind: 'pty', ptyId: `conversation:${SID}`, label: 'Terminal' })).toBe(
      'Fix login',
    );
    expect(holderText({ kind: 'pty', ptyId: `commands:${SID}:auto:dev`, label: 'Terminal' })).toBe(
      'Fix login',
    );
    expect(holderText({ kind: 'agent', ptyId: `setup:${SID}`, label: 'Agent (d0 browser)' })).toBe(
      'Fix login - agent',
    );
    expect(holderText({ kind: 'agent', sessionId: SID, label: 'Chat agent' })).toBe(
      'Fix login - agent',
    );
    expect(holderText({ kind: 'pty', ptyId: 'tab-7', label: 'Terminal' })).toBe('Terminal');
    expect(holderText({ kind: 'manual', label: 'Opened by hand' })).toBe('Opened by hand');
  });
});
