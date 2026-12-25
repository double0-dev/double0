import { describe, expect, it } from 'vitest';
import { normalizeServerUrl, ServerDetector, serverOrigin } from './server-detect';

const found = (url: string) => ({ type: 'found', url });

describe('ServerDetector', () => {
  it('finds the Local line Vite prints, colours and all', () => {
    const d = new ServerDetector();
    const chunk =
      '\r\n  \x1b[32m\x1b[1mVITE\x1b[22m v7.1.3\x1b[39m  ready in 412 ms\r\n\r\n' +
      '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n' +
      '  \x1b[32m➜\x1b[39m  \x1b[1mNetwork\x1b[22m: use --host to expose\r\n';
    expect(d.feed('a', chunk)).toEqual([found('http://localhost:5173')]);
    expect(d.urls('a')).toEqual(['http://localhost:5173']);
  });

  it('joins a URL split across chunks and waits for it to finish', () => {
    // The first chunk ends mid-port: reporting "localhost:51" would open the wrong page.
    const d = new ServerDetector();
    expect(d.feed('a', 'ready on http://localhost:51')).toEqual([]);
    expect(d.feed('a', '73/app\r\n')).toEqual([found('http://localhost:5173/app')]);
  });

  it('joins an escape sequence split across chunks', () => {
    const d = new ServerDetector();
    expect(d.feed('a', 'Local: http://localhost:\x1b[1')).toEqual([]);
    expect(d.feed('a', 'm5173\x1b[22m/\r\n')).toEqual([found('http://localhost:5173')]);
  });

  it('reports each origin once, however often it is printed', () => {
    const d = new ServerDetector();
    expect(d.feed('a', 'http://localhost:3000/\n')).toEqual([found('http://localhost:3000')]);
    expect(d.feed('a', 'GET http://localhost:3000/about 200\n')).toEqual([]);
    expect(d.feed('a', 'storybook http://localhost:6006/\n')).toEqual([
      found('http://localhost:6006'),
    ]);
  });

  it('rewrites 0.0.0.0 to localhost and keeps 127.0.0.1 and [::1]', () => {
    const d = new ServerDetector();
    expect(d.feed('a', 'listening on http://0.0.0.0:8000 \n')).toEqual([
      found('http://localhost:8000'),
    ]);
    expect(d.feed('b', 'at http://127.0.0.1:4321/docs.\n')).toEqual([
      found('http://127.0.0.1:4321/docs'),
    ]);
    expect(d.feed('c', 'at http://[::1]:9000\n')).toEqual([found('http://[::1]:9000')]);
  });

  it('ignores URLs that are not on this machine', () => {
    const d = new ServerDetector();
    expect(d.feed('a', 'docs at https://vitejs.dev/guide and http://192.168.1.4:5173\n')).toEqual(
      [],
    );
  });

  it('keeps ptys apart', () => {
    const d = new ServerDetector();
    d.feed('a', 'http://localhost:5173 \n');
    expect(d.feed('b', 'http://localhost:5173 \n')).toEqual([found('http://localhost:5173')]);
  });

  it('clears a pty when the shell reports the program ended, and finds it again on restart', () => {
    const d = new ServerDetector();
    d.feed('a', 'http://localhost:5173 \n');
    expect(d.feed('a', '^C\r\n\x1b]6791;done;130\x07\x1b]6791;ps\x07% ')).toEqual([
      { type: 'cleared' },
    ]);
    expect(d.urls('a')).toEqual([]);
    expect(d.feed('a', 'http://localhost:5173 \n')).toEqual([found('http://localhost:5173')]);
  });

  it('does not report cleared when nothing was announced', () => {
    const d = new ServerDetector();
    expect(d.feed('a', 'ls\r\n\x1b]6791;done;0\x07')).toEqual([]);
  });

  it('treats output after the done mark as the next program', () => {
    const d = new ServerDetector();
    d.feed('a', 'http://localhost:5173 \n');
    expect(d.feed('a', '\x1b]6791;done;0\x07next http://localhost:5173 \n')).toEqual([
      { type: 'cleared' },
      found('http://localhost:5173'),
    ]);
  });

  it('knows which ptys it has read', () => {
    const d = new ServerDetector();
    expect(d.seen('a')).toBe(false);
    d.feed('a', 'hello');
    expect(d.seen('a')).toBe(true);
  });

  it('forgets a pty', () => {
    const d = new ServerDetector();
    d.feed('a', 'http://localhost:5173 \n');
    d.forget('a');
    expect(d.urls('a')).toEqual([]);
  });
});

describe('normalizeServerUrl', () => {
  it('drops sentence punctuation and a bare trailing slash', () => {
    expect(normalizeServerUrl('http://localhost:3000/.')).toBe('http://localhost:3000');
    expect(normalizeServerUrl('http://localhost:3000/a/b?x=1,')).toBe(
      'http://localhost:3000/a/b?x=1',
    );
  });

  it('rejects ports out of range', () => {
    expect(normalizeServerUrl('http://localhost:99999')).toBeNull();
  });
});

describe('serverOrigin', () => {
  it('is protocol and host', () => {
    expect(serverOrigin('http://localhost:5173/checkout?x=1')).toBe('http://localhost:5173');
  });
});
