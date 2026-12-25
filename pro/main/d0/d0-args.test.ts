import { describe, expect, it } from 'vitest';
import { commandFromRest } from './d0-args';

describe('commandFromRest', () => {
  it('takes one element verbatim (the --stdin form, or one quoted argument)', () => {
    expect(commandFromRest([`pnpm dev --port 3000 && echo "it's up"`], 'darwin')).toBe(
      `pnpm dev --port 3000 && echo "it's up"`,
    );
  });

  it('quotes several elements for a POSIX shell so each stays one word', () => {
    expect(commandFromRest(['pnpm', 'dev', '--port', '3000'], 'linux')).toBe(
      'pnpm dev --port 3000',
    );
    expect(commandFromRest(['echo', "it's", 'a b', ''], 'darwin')).toBe(`echo 'it'\\''s' 'a b' ''`);
    // A shell operator an agent passed as its own word stays a word, not an operator.
    expect(commandFromRest(['echo', 'x', '&&', 'rm', '-rf', '/'], 'linux')).toBe(
      "echo x '&&' rm -rf /",
    );
  });

  it('follows cmd rules on Windows', () => {
    expect(commandFromRest(['npm', 'run', 'dev'], 'win32')).toBe('npm run dev');
    expect(commandFromRest(['echo', 'a & b', 'say "hi"'], 'win32')).toBe(
      'echo "a & b" "say ""hi"""',
    );
  });

  it('has nothing when nothing followed --', () => {
    expect(commandFromRest(undefined, 'darwin')).toBe('');
    expect(commandFromRest([], 'darwin')).toBe('');
  });
});
