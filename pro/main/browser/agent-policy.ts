/**
 * Where an agent may take a browser tab on its own.
 * Every tab shares
 * the user's logged-in profile, so only this machine's pages - dev servers
 * and workspace files - open without asking. Pure.
 */
import { PREVIEW_SCHEME } from '../../../src/main/browser/guard';

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[\w-]+\.localhost)$/i;

export function agentMayOpen(url: string): boolean {
  if (url === 'about:blank') return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === `${PREVIEW_SCHEME}:`) return true;
  return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.test(u.hostname);
}

/** `localhost:5173` → `http://localhost:5173`; anything else as typed. */
export function agentUrl(input: string): string {
  const t = input.trim();
  if (/^:\d{1,5}(\/|$)/.test(t)) return `http://localhost${t}`;
  if (/^\d{2,5}$/.test(t)) return `http://localhost:${t}`;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|[\w-]+\.localhost)(:\d+)?(\/|$)/i.test(t))
    return `http://${t}`;
  return t;
}

/**
 * The host-side port of a loopback http(s) URL - what a remote agent means
 * by `localhost` - and the rest of the URL after the
 * authority, or null for any other URL. Pure.
 */
export function loopbackTarget(
  url: string,
): { protocol: 'http:' | 'https:'; port: number; rest: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!LOOPBACK.test(u.hostname)) return null;
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { protocol: u.protocol, port, rest: `${u.pathname}${u.search}${u.hash}` };
}
