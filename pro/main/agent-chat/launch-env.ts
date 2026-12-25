/**
 * Leading `NAME=value` assignments of a chat session's launch command:
 * `CLAUDE_CONFIG_DIR=$HOME/.claude-work npx ...`.
 * A POSIX `sh -c` applies them itself; Windows runs the command through
 * cmd.exe, which does not - there they are taken off the command and put in
 * the agent's env, with `$VAR`, `${VAR}`, `%VAR%` and a leading `~` expanded
 * the way a shell would. Pure, for tests.
 */
export function splitEnvPrefix(
  command: string,
  env: Record<string, string | undefined>,
): { command: string; env: Record<string, string> } {
  const assigned: Record<string, string> = {};
  let rest = command.trimStart();
  for (;;) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=("([^"]*)"|'([^']*)'|[^\s'"]*)(\s+|$)/.exec(rest);
    if (!m) break;
    const [whole, name, raw, dq, sq] = m;
    const lookup = { ...env, ...assigned };
    assigned[name] =
      sq !== undefined ? sq : expand(dq !== undefined ? dq : raw, lookup, dq === undefined);
    rest = rest.slice(whole.length);
  }
  return { command: rest, env: assigned };
}

function expand(value: string, env: Record<string, string | undefined>, tilde: boolean): string {
  let out = value
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n: string) => env[n] ?? '')
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, n: string) => env[n] ?? '')
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, n: string) => env[n] ?? env[n.toUpperCase()] ?? '');
  const home = env.HOME ?? env.USERPROFILE;
  if (tilde && home && (out === '~' || out.startsWith('~/') || out.startsWith('~\\'))) {
    out = home + out.slice(1);
  }
  return out;
}
