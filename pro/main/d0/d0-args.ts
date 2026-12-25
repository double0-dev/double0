/**
 * The command text an agent hands `d0`:
 * the argv after a literal `--`. One element is taken verbatim -
 * the form `--stdin` and a quoted `-- "pnpm dev --port 3000"` produce - and
 * several are quoted and joined for the shell the command will run in (POSIX
 * on macOS, Linux and every remote host; cmd rules on a Windows machine).
 * Pure.
 */

const POSIX_PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;
const CMD_SPECIAL = /[\s"&|<>^%()]/;

function quotePosix(arg: string): string {
  if (arg === '') return "''";
  return POSIX_PLAIN.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function quoteCmd(arg: string): string {
  if (arg === '') return '""';
  return CMD_SPECIAL.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

/** The command `rest` stands for, for a shell on `platform`; '' when there is none. */
export function commandFromRest(
  rest: readonly string[] | undefined,
  platform: NodeJS.Platform,
): string {
  if (!rest || rest.length === 0) return '';
  if (rest.length === 1) return rest[0];
  const quote = platform === 'win32' ? quoteCmd : quotePosix;
  return rest.map(quote).join(' ');
}
