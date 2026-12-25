import { describe, expect, it } from 'vitest';
import { agentMayOpen, agentUrl, loopbackTarget } from './agent-policy';

describe('agentMayOpen', () => {
  it('lets local pages and workspace files open', () => {
    for (const u of [
      'http://localhost:5173/x',
      'http://127.0.0.1:3000',
      'http://[::1]:8080',
      'http://app.localhost:3000',
      'd0-preview://abc/index.html',
      'about:blank',
    ])
      expect(agentMayOpen(u)).toBe(true);
  });

  it('refuses everything else, look-alikes included', () => {
    for (const u of [
      'https://github.com',
      'http://localhost.evil.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'nonsense',
    ])
      expect(agentMayOpen(u)).toBe(false);
  });
});

describe('agentUrl', () => {
  it('completes a port or a bare local host', () => {
    expect(agentUrl(':5173/a')).toBe('http://localhost:5173/a');
    expect(agentUrl('3000')).toBe('http://localhost:3000');
    expect(agentUrl('localhost:5173')).toBe('http://localhost:5173');
    expect(agentUrl('https://x.dev')).toBe('https://x.dev');
  });
});

describe("loopbackTarget (a host agent's localhost)", () => {
  it('finds the port and keeps the rest of the URL', () => {
    expect(loopbackTarget('http://localhost:5173/checkout?x=1#top')).toEqual({
      protocol: 'http:',
      port: 5173,
      rest: '/checkout?x=1#top',
    });
    expect(loopbackTarget('https://127.0.0.1/')).toEqual({
      protocol: 'https:',
      port: 443,
      rest: '/',
    });
    expect(loopbackTarget('http://app.localhost:3000')?.port).toBe(3000);
    expect(loopbackTarget('http://[::1]:8080/')?.port).toBe(8080);
  });

  it('leaves every other URL alone', () => {
    for (const url of [
      'https://github.com/acme',
      'http://localhost.evil.com:5173',
      'd0-preview://abc/index.html',
      'about:blank',
      'not a url',
    ]) {
      expect(loopbackTarget(url), url).toBeNull();
    }
  });
});
