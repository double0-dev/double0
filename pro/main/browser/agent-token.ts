/**
 * Which terminal a `d0 browser` command comes from.
 * Every terminal gets
 * `DOUBLE0_BROWSER_TOKEN=<pty id>.<mac>` in its env, the MAC an HMAC of the
 * pty id with a per-install secret: stable across app restarts (a daemon's
 * terminals keep the env they were spawned with), checked without storing
 * anything, and not forgeable for another terminal's id. Pure.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Env var naming the terminal (and proving it). */
export const AGENT_TOKEN_ENV = 'DOUBLE0_BROWSER_TOKEN';
/** Env var naming the socket the CLI talks to. */
export const AGENT_SOCKET_ENV = 'DOUBLE0_BROWSER_SOCKET';

function mac(secret: Buffer, ptyId: string): string {
  return createHmac('sha256', secret).update(`d0-browser\0${ptyId}`).digest('hex').slice(0, 32);
}

/** The token a terminal's env carries. */
export function tokenFor(secret: Buffer, ptyId: string): string {
  return `${ptyId}.${mac(secret, ptyId)}`;
}

/** The terminal a token names, or null when it was not made with `secret`. */
export function verifyToken(secret: Buffer, token: unknown): string | null {
  if (typeof token !== 'string' || token.length > 400) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const ptyId = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(mac(secret, ptyId));
  return given.length === want.length && timingSafeEqual(given, want) ? ptyId : null;
}
