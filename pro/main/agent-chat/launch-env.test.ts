import { describe, expect, it } from 'vitest';
import { splitEnvPrefix } from './launch-env';

const env = {
  HOME: '/Users/emmaw',
  USERPROFILE: 'C:\\Users\\emmaw',
  APPDATA: 'C:\\Users\\emmaw\\AppData',
};

describe('splitEnvPrefix', () => {
  it('takes leading assignments off the command, expanded like a shell would', () => {
    expect(
      splitEnvPrefix(
        'CLAUDE_CONFIG_DIR=$HOME/.claude-work A="x y" B=\'$HOME\' npx -y agent --acp',
        env,
      ),
    ).toEqual({
      command: 'npx -y agent --acp',
      env: { CLAUDE_CONFIG_DIR: '/Users/emmaw/.claude-work', A: 'x y', B: '$HOME' },
    });
  });

  it('expands ${VAR}, %VAR%, a leading ~ and earlier assignments', () => {
    expect(splitEnvPrefix('D=~/.cfg E=${D}/x F=%APPDATA%\\agent agent', env).env).toEqual({
      D: '/Users/emmaw/.cfg',
      E: '/Users/emmaw/.cfg/x',
      F: 'C:\\Users\\emmaw\\AppData\\agent',
    });
  });

  it('leaves a command without assignments alone - an = later on is an argument', () => {
    expect(splitEnvPrefix('opencode acp --flag=x', env)).toEqual({
      command: 'opencode acp --flag=x',
      env: {},
    });
  });
});
