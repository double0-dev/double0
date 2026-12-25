import { describe, expect, it } from 'vitest';
// The seeded demo's GitHub mock. What must never happen: a real build, or a
// real token, talking to it - or the mock URL pointing off this machine.
import {
  demoGithubRepo,
  demoStoredToken,
  githubApiBase,
  githubGraphqlUrl,
  resolveDemoGithub,
} from './demo-github';

const MOCK = 'http://127.0.0.1:4555';
const demo = { packaged: false, demo: '1' };

describe('resolveDemoGithub', () => {
  it('reads the mock only in an unpackaged demo instance', () => {
    expect(resolveDemoGithub({ ...demo, url: MOCK })).toBe(MOCK);
    expect(resolveDemoGithub({ ...demo, packaged: true, url: MOCK })).toBeNull();
    expect(resolveDemoGithub({ ...demo, demo: undefined, url: MOCK })).toBeNull();
    expect(resolveDemoGithub({ ...demo, demo: 'true', url: MOCK })).toBeNull();
    expect(resolveDemoGithub({ ...demo, url: undefined })).toBeNull();
    expect(resolveDemoGithub({ ...demo, url: '' })).toBeNull();
  });

  it('accepts plain http on loopback only', () => {
    expect(resolveDemoGithub({ ...demo, url: 'http://localhost:4555' })).toBe(
      'http://localhost:4555',
    );
    expect(resolveDemoGithub({ ...demo, url: 'http://example.com' })).toBeNull();
    expect(resolveDemoGithub({ ...demo, url: 'http://10.0.0.5:4555' })).toBeNull();
    expect(resolveDemoGithub({ ...demo, url: 'https://127.0.0.1:4555' })).toBeNull();
    expect(resolveDemoGithub({ ...demo, url: 'not a url' })).toBeNull();
  });

  it('strips trailing slashes', () => {
    expect(resolveDemoGithub({ ...demo, url: `${MOCK}//` })).toBe(MOCK);
  });
});

describe('endpoints', () => {
  it('use the mock when there is one, github.com otherwise', () => {
    expect(githubApiBase(MOCK)).toBe(`${MOCK}/api/v3`);
    expect(githubGraphqlUrl(MOCK)).toBe(`${MOCK}/api/graphql`);
    expect(githubApiBase(null)).toBe('https://api.github.com');
    expect(githubGraphqlUrl(null)).toBe('https://api.github.com/graphql');
  });

  it('are github.com in a test run, which is never a demo', () => {
    expect(githubApiBase()).toBe('https://api.github.com');
  });
});

describe('demoGithubRepo', () => {
  it('maps a mock remote to owner/repo', () => {
    expect(demoGithubRepo(`${MOCK}/acme/web-dashboard.git`, MOCK)).toBe('acme/web-dashboard');
    expect(demoGithubRepo(`${MOCK}/acme/web-dashboard/`, MOCK)).toBe('acme/web-dashboard');
  });

  it('rejects nested paths, other hosts and a missing mock', () => {
    expect(demoGithubRepo(`${MOCK}/acme/web/extra.git`, MOCK)).toBeNull();
    expect(demoGithubRepo(`${MOCK}/acme`, MOCK)).toBeNull();
    expect(demoGithubRepo('https://github.com/acme/web-dashboard.git', MOCK)).toBeNull();
    expect(demoGithubRepo(`${MOCK}0/acme/web-dashboard.git`, MOCK)).toBeNull();
    expect(demoGithubRepo(`${MOCK}/acme/web-dashboard.git`, null)).toBeNull();
  });
});

describe('demoStoredToken', () => {
  it('reads the seeded plain token in a demo', () => {
    expect(demoStoredToken('plain:demo-token', MOCK)).toEqual({ token: 'demo-token' });
  });

  it('refuses a real (encrypted) token in a demo', () => {
    expect(demoStoredToken('djEwXzEyMw==', MOCK)).toBe('refuse');
  });

  it('leaves every token alone outside a demo', () => {
    expect(demoStoredToken('plain:demo-token', null)).toBeNull();
    expect(demoStoredToken('djEwXzEyMw==', null)).toBeNull();
    expect(demoStoredToken(undefined, MOCK)).toBeNull();
  });
});
