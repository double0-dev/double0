import { describe, expect, it } from 'vitest';
import { cacheSavingsOf, costOf, normalizeModel, priceOf, PRICES } from './pricing';
import { ZERO_USAGE } from './schema';

const M = 1_000_000;

describe('priceOf', () => {
  it('never prices a model by an older version of its id', () => {
    // `claude-opus-5-5` must not read as `claude-opus-5` ($5) - it is $4.
    expect(priceOf('claude-opus-5-5')).toBe(PRICES['claude-opus-5-5']);
    expect(priceOf('claude-opus-4-9')).toBeNull();
    expect(priceOf('gpt-5.7')).toBeNull();
  });

  it('accepts a dated or named suffix and a cloud provider prefix', () => {
    expect(priceOf('claude-haiku-4-5-20251001')).toBe(PRICES['claude-haiku-4-5']);
    expect(priceOf('anthropic.claude-opus-4-5-20251101-v1:0')).toBe(PRICES['claude-opus-4-5']);
    expect(priceOf('gpt-5.1-codex')).toBe(PRICES['gpt-5.1']);
    expect(normalizeModel('openrouter/gpt-5-mini')).toBe('gpt-5-mini');
  });

  it('gives no price to free, pro and unknown models - never $0', () => {
    expect(priceOf('glm-4.7-free')).toBeNull();
    expect(priceOf('gpt-5.4-pro')).toBeNull();
    expect(priceOf('big-pickle')).toBeNull();
    expect(costOf('big-pickle', { ...ZERO_USAGE, output: 100 })).toBeNull();
  });
});

describe('costOf', () => {
  it('prices every kind of token at its own rate', () => {
    const usage = {
      ...ZERO_USAGE,
      input: M,
      cacheRead: M,
      cacheWrite5m: M,
      cacheWrite1h: M,
      output: M,
      reasoning: M / 2,
    };
    // Opus 5.5: $4 in, $0.20 read, $5 5m write, $8 1h write, $20 out.
    expect(costOf('claude-opus-5-5', usage)).toBeCloseTo(4 + 0.2 + 5 + 8 + 20);
  });

  it('applies fast mode to every input-side price and the US-only multiplier on top', () => {
    const usage = { ...ZERO_USAGE, input: M, cacheRead: M, output: M };
    expect(costOf('claude-opus-5-5', usage, { fast: true })).toBeCloseTo(8 + 0.4 + 40);
    expect(costOf('claude-opus-5-5', usage, { geoUs: true })).toBeCloseTo((4 + 0.2 + 20) * 1.1);
  });

  it('prices a long Haiku 5.5 prompt at its higher rate', () => {
    expect(costOf('claude-haiku-5-5', { ...ZERO_USAGE, input: 50_000 })).toBeCloseTo(0.005);
    expect(costOf('claude-haiku-5-5', { ...ZERO_USAGE, input: 200_000 })).toBeCloseTo(0.1);
  });

  it('adds $10 per 1,000 web searches', () => {
    expect(costOf('claude-sonnet-5-5', { ...ZERO_USAGE, webSearches: 3 })).toBeCloseTo(0.03);
  });

  it('counts OpenAI cached input at its own rate with no write charge', () => {
    expect(
      costOf('gpt-5.4-mini', { ...ZERO_USAGE, input: M, cacheRead: M, output: M }),
    ).toBeCloseTo(0.75 + 0.075 + 4.5);
  });

  it('works out what cache reads saved against full input price', () => {
    expect(cacheSavingsOf('claude-sonnet-4-6', { ...ZERO_USAGE, cacheRead: M })).toBeCloseTo(2.7);
    expect(cacheSavingsOf('mystery', { ...ZERO_USAGE, cacheRead: M })).toBe(0);
  });
});
