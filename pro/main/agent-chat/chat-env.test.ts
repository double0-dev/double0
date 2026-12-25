import { describe, expect, it } from 'vitest';
import { delimiter } from 'node:path';
import { agentEnv, withoutShims } from './chat-env';

describe('withoutShims', () => {
  it("drops double0's CLI shim folder and keeps the rest in order", () => {
    const path = ['/var/folders/T/double0-claude-shim', '/opt/homebrew/bin', '', '/usr/bin'].join(
      delimiter,
    );
    expect(withoutShims(path)).toBe(['/opt/homebrew/bin', '/usr/bin'].join(delimiter));
  });
});

describe('agentEnv', () => {
  it("drops double0's terminal variables and Electron's switches, sets PATH", () => {
    expect(
      agentEnv(
        {
          HOME: '/h',
          PATH: '/old',
          DOUBLE0_GH_TOKEN: 't',
          DOUBLE0_SESSION_FILE: '/f',
          ELECTRON_RUN_AS_NODE: '1',
          CODEX_HOME: '/c',
          UNSET: undefined,
        },
        '/bin',
      ),
    ).toEqual({ HOME: '/h', PATH: '/bin', CODEX_HOME: '/c' });
  });
});
