import { isDemoInstance, isLoopbackUrl } from '@main/app-env';

/**
 * A seeded demo instance's GitHub: a
 * local mock that serves the REST + GraphQL calls the app makes and the git
 * remotes the demo repos push to. Only a `DOUBLE0_DEMO=1` dev instance started
 * with `DOUBLE0_DEMO_GITHUB=http://127.0.0.1:<port>` reads it - every other
 * build, and a demo without the variable, talks to github.com.
 *
 * Not mocked: clone URLs from the repo picker (hosting-repos) and "open in
 * browser" links still use github.com - a clone there would reach the real
 * site with the demo's fake token, and a web link 404s. Neither is part of
 * the filmed flows.
 */
export function resolveDemoGithub(input: {
  packaged: boolean;
  demo: string | undefined;
  url: string | undefined;
}): string | null {
  if (!isDemoInstance({ packaged: input.packaged, demo: input.demo }) || !input.url) return null;
  // Loopback over plain http only: the stored token goes out with every call,
  // so a variable left in a shell must never send it to another machine.
  let protocol: string;
  try {
    protocol = new URL(input.url).protocol;
  } catch {
    return null;
  }
  if (protocol !== 'http:' || !isLoopbackUrl(input.url)) return null;
  return input.url.replace(/\/+$/, '');
}

/**
 * The mock's base URL in this process, or null. `process.defaultApp` (true
 * only when Electron runs an app folder, i.e. `pnpm dev`) stands in for
 * `!app.isPackaged`, so importing this needs no `electron` - the tests that
 * mock it would otherwise have to provide `app`. Undefined (a packaged app,
 * node, vitest) counts as packaged, so it fails safe.
 */
export const DEMO_GITHUB: string | null = resolveDemoGithub({
  packaged: !process.defaultApp,
  demo: process.env.DOUBLE0_DEMO,
  url: process.env.DOUBLE0_DEMO_GITHUB,
});

export const githubApiBase = (mock: string | null = DEMO_GITHUB): string =>
  mock ? `${mock}/api/v3` : 'https://api.github.com';

export const githubGraphqlUrl = (mock: string | null = DEMO_GITHUB): string =>
  mock ? `${mock}/api/graphql` : 'https://api.github.com/graphql';

/** `owner/repo` of a remote on the mock (`<mock>/acme/web-dashboard.git`), else null. */
export function demoGithubRepo(url: string, mock: string | null = DEMO_GITHUB): string | null {
  if (!mock || !url.startsWith(`${mock}/`)) return null;
  const path = url
    .slice(mock.length + 1)
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  return /^[^/]+\/[^/]+$/.test(path) ? path : null;
}

/**
 * What the demo does with a stored GitHub token. The seeder writes it as
 * `plain:<token>` so the store needs no OS keychain (safeStorage would prompt
 * on the filming machine): `{ token }`. Any other token in a demo is a real,
 * keychain-encrypted one from the profile - `'refuse'`, so it is never
 * decrypted and never sent to the mock. Outside the demo: null, the normal
 * path.
 */
export function demoStoredToken(
  stored: string | undefined,
  mock: string | null = DEMO_GITHUB,
): { token: string } | 'refuse' | null {
  if (!mock || !stored) return null;
  return stored.startsWith('plain:') ? { token: stored.slice('plain:'.length) } : 'refuse';
}
