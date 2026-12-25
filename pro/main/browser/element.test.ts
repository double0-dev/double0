import { describe, expect, it } from 'vitest';
import { LIMITS, redactSecrets, sanitizePick, stripUrl } from './element';

const base = {
  url: 'http://localhost:5173/checkout?session=abc#top',
  title: 'Checkout',
  viewport: { width: 393, height: 852, dpr: 3, scale: 1, offsetX: 0, offsetY: 0 },
  selector: 'header [data-testid=pay]',
  path: ['main.content', 'div.summary'],
  tag: 'BUTTON',
  attributes: { class: 'btn primary', 'data-testid': 'pay' },
  rect: { x: 10.123, y: 20, width: 199, height: 40 },
  styles: { padding: '8px 12px' },
  components: ['CheckoutButton', 'Header'],
};

describe('sanitizePick', () => {
  it('keeps a well-formed pick, lowercasing the tag and stripping the URL', () => {
    const el = sanitizePick(base)!;
    expect(el.tag).toBe('button');
    expect(el.url).toBe('http://localhost:5173/checkout');
    expect(el.rect).toEqual({ x: 10.12, y: 20, width: 199, height: 40 });
    expect(el.components).toEqual(['CheckoutButton', 'Header']);
  });

  it('refuses anything that is not a pick', () => {
    expect(sanitizePick(null)).toBeNull();
    expect(sanitizePick('button')).toBeNull();
    expect(sanitizePick({ ...base, tag: '<img onerror=x>' })).toBeNull();
    expect(sanitizePick({ ...base, selector: '' })).toBeNull();
  });

  it('drops attribute values the agent must not see', () => {
    // A page script can return anything - value, style and handlers never pass.
    const el = sanitizePick({
      ...base,
      attributes: {
        value: 'hunter2',
        onclick: 'steal()',
        style: 'color:red',
        'aria-label': 'Pay now',
        href: 'https://pay.example.com/p?token=abc',
      },
    })!;
    expect(el.attributes).toEqual({ 'aria-label': 'Pay now', href: 'https://pay.example.com/p' });
  });

  it('masks tokens in text and HTML', () => {
    // Joined here, so no file holds a string shaped like a real token.
    const jwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
      'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ].join('.');
    const el = sanitizePick({
      ...base,
      text: `token ${jwt} end`,
      html: `<b>sk-abcdefghijklmnopqrstuv</b>`,
    })!;
    expect(el.text).toBe('token [redacted] end');
    expect(el.html).toBe('<b>[redacted]</b>');
  });

  it('clamps long fields to their budget', () => {
    const el = sanitizePick({ ...base, text: 'x '.repeat(2000), html: '<p>' + 'y '.repeat(5000) })!;
    expect(el.text!.length).toBeLessThanOrEqual(LIMITS.text);
    expect(el.html!.length).toBeLessThanOrEqual(LIMITS.html);
  });

  it('keeps a resolved source, or else the frame to resolve', () => {
    expect(
      sanitizePick({ ...base, source: { file: 'src/a.tsx', line: 42, column: 7 } })!.source,
    ).toEqual({ file: 'src/a.tsx', line: 42, column: 7 });
    const el = sanitizePick({
      ...base,
      stack: 'Error\n    at A (http://localhost:5173/src/a.tsx?t=1:30:12)',
    })!;
    expect(el.source).toBeUndefined();
    expect(el.frame).toEqual({ url: 'http://localhost:5173/src/a.tsx?t=1', line: 30, column: 12 });
  });

  it('drops component names that are not identifiers', () => {
    expect(
      sanitizePick({ ...base, components: ['Ok', '<script>', 'Also.Ok'] })!.components,
    ).toEqual(['Ok', 'Also.Ok']);
  });

  it('passes the keep-picking flag only when it is exactly true', () => {
    expect(sanitizePick({ ...base, more: true })!.more).toBe(true);
    expect(sanitizePick({ ...base, more: 'yes' })!.more).toBeUndefined();
  });
});

describe('redactSecrets', () => {
  it('leaves ordinary text alone', () => {
    expect(redactSecrets('Pay now - $147.00')).toBe('Pay now - $147.00');
  });

  it('masks provider keys and long hex', () => {
    expect(redactSecrets('ghp_abcdefghijklmnopqrstuvwx')).toBe('[redacted]');
    expect(redactSecrets('id 0123456789abcdef0123456789abcdef')).toBe('id [redacted]');
  });

  it('masks the value of a named credential', () => {
    expect(redactSecrets('GET /cb?token=abc123&page=2')).toBe('GET /cb?token=[redacted]&page=2');
    expect(redactSecrets('login failed, password: hunter2')).toBe(
      'login failed, password: [redacted]',
    );
    expect(redactSecrets('the auth flow')).toBe('the auth flow');
  });
});

describe('stripUrl', () => {
  it('removes query and hash, and refuses garbage', () => {
    expect(stripUrl('http://a.test/x?y=1#z')).toBe('http://a.test/x');
    expect(stripUrl('::')).toBe('');
  });
});
