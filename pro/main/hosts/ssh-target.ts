/**
 * The ssh target guard. Pure and
 * import-free on purpose: the renderer's hosts store validates the Add host
 * form with the same rule main enforces before a target reaches an argv
 * (ssh-argv.ts re-exports it; anything there pulls in `node:crypto`).
 *
 * An ssh alias, or `user@host` (an IPv6 literal's colons allowed after the
 * `@`). Never starts with `-`, so it can never read as an option - and it is
 * always preceded by `--` besides.
 */
export const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9][A-Za-z0-9._:-]*)?$/;

export function isValidTarget(target: unknown): target is string {
  return typeof target === 'string' && target.length <= 255 && TARGET_RE.test(target);
}

export function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}
