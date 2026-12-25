import type { Usage } from './schema';

/**
 * API-equivalent prices, USD per million tokens.
 * Read off the providers' published pages on PRICES_CHECKED:
 * - Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
 * - OpenAI: https://developers.openai.com/api/docs/pricing (standard tier,
 *   short context; OpenAI bills no cache write)
 *
 * A model matches its own id or an id that only adds a suffix starting with a
 * letter or a date (`gpt-5.3-codex-high`, `claude-haiku-4-5-20251001`) - never
 * a version (`claude-opus-5-5` is not `claude-opus-5`). An id with no entry is
 * "no price", never a guess.
 */
export const PRICES_CHECKED = '2026-12-01';

export type Price = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** Fast mode's input / output price (cache multipliers apply on top). */
  fast?: { input: number; output: number };
  /** A prompt (input + cache) past `tokens` pays `price` instead (Claude Haiku 5.5). */
  long?: { tokens: number; price: Omit<Price, 'long' | 'fast'> };
};

const claude = (
  input: number,
  output: number,
  cacheRead: number,
  extra: Partial<Price> = {},
): Price => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: input * 1.25,
  cacheWrite1h: input * 2,
  ...extra,
});

const openai = (input: number, cacheRead: number, output: number): Price => ({
  input,
  output,
  cacheRead,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
});

export const PRICES: Record<string, Price> = {
  'claude-fable-5-2': claude(8, 40, 0.2, { fast: { input: 16, output: 80 } }),
  'claude-mythos-5-2': claude(8, 40, 0.2, { fast: { input: 16, output: 80 } }),
  'claude-fable-5-1': claude(10, 50, 0.25),
  'claude-mythos-5-1': claude(10, 50, 0.25),
  'claude-fable-5': claude(10, 50, 1),
  'claude-mythos-5': claude(10, 50, 1),
  'claude-opus-5-5': claude(4, 20, 0.2, { fast: { input: 8, output: 40 } }),
  'claude-opus-5': claude(5, 25, 0.5, { fast: { input: 10, output: 50 } }),
  'claude-opus-4-8': claude(5, 25, 0.5),
  'claude-opus-4-7': claude(5, 25, 0.5),
  'claude-opus-4-6': claude(5, 25, 0.5),
  'claude-opus-4-5': claude(5, 25, 0.5),
  'claude-opus-4-1': claude(15, 75, 1.5),
  'claude-opus-4': claude(15, 75, 1.5),
  'claude-sonnet-5-5': claude(2, 10, 0.1),
  'claude-sonnet-5': claude(2, 10, 0.2),
  'claude-sonnet-4-6': claude(3, 15, 0.3),
  'claude-sonnet-4-5': claude(3, 15, 0.3),
  'claude-sonnet-4': claude(3, 15, 0.3),
  'claude-haiku-5-5': claude(0.1, 0.5, 0.01, {
    long: { tokens: 100_000, price: claude(0.5, 2.5, 0.05) },
  }),
  'claude-haiku-4-5': claude(1, 5, 0.1),
  'gpt-6.2-astra': openai(8, 0.4, 40),
  'gpt-6.2-sol': openai(2, 0.1, 10),
  'gpt-6.1-sol': openai(2, 0.1, 10),
  'gpt-6.1-terra': openai(1, 0.05, 5),
  'gpt-6-astra': openai(10, 1, 50),
  'gpt-6-sol': openai(2, 0.2, 10),
  'gpt-6-luna': openai(0.1, 0.01, 0.5),
  'gpt-5.6-sol': openai(5, 0.5, 30),
  'gpt-5.6-terra': openai(2, 0.2, 12),
  'gpt-5.6-luna': openai(0.2, 0.02, 1.2),
  'gpt-5.5': openai(5, 0.5, 30),
  'gpt-5.4': openai(2.5, 0.25, 15),
  'gpt-5.4-mini': openai(0.75, 0.075, 4.5),
  'gpt-5.4-nano': openai(0.2, 0.02, 1.25),
  'gpt-5.3-codex': openai(1.75, 0.175, 14),
  'gpt-5.2': openai(1.75, 0.175, 14),
  'gpt-5.1': openai(1.25, 0.125, 10),
  'gpt-5': openai(1.25, 0.125, 10),
  'gpt-5-mini': openai(0.25, 0.025, 2),
  'gpt-5-nano': openai(0.05, 0.005, 0.4),
  'gpt-4.1': openai(2, 0.5, 8),
  'gpt-4.1-mini': openai(0.4, 0.1, 1.6),
  'gpt-4o': openai(2.5, 1.25, 10),
  'gpt-4o-mini': openai(0.15, 0.075, 0.6),
  o3: openai(2, 0.5, 8),
};

/**
 * The model id as the price table names it: a cloud provider's prefix and
 * version tail dropped (`anthropic.claude-opus-4-5-20251101-v1:0`,
 * `us.anthropic.…`), lower case.
 */
export function normalizeModel(model: string): string {
  let id = model.trim().toLowerCase();
  const claudeAt = id.indexOf('claude-');
  if (claudeAt > 0) id = id.slice(claudeAt);
  id = id.replace(/-v\d+(:\d+)?$/, '');
  const slash = id.lastIndexOf('/');
  if (slash >= 0) id = id.slice(slash + 1);
  return id;
}

const SUFFIX = /^-(\d{8}|[a-z])/;

/** The price entry for a model id, or null (unknown, provider-specific, free). */
export function priceOf(model: string): Price | null {
  const id = normalizeModel(model);
  if (!id || id.endsWith('-free') || id.includes('-free-')) return null;
  let best: string | null = null;
  for (const key of Object.keys(PRICES)) {
    const rest = id.slice(key.length);
    // A `-pro` tier is priced far above its base model: no entry, no price.
    const suffixOk = id.startsWith(key) && SUFFIX.test(rest) && !/^-pro\b/.test(rest);
    if (id !== key && !suffixOk) continue;
    if (!best || key.length > best.length) best = key;
  }
  return best ? PRICES[best] : null;
}

export type PriceOptions = { fast?: boolean; geoUs?: boolean };

/** One response's API-equivalent cost (USD); null = no price for this model. */
export function costOf(model: string, usage: Usage, opts: PriceOptions = {}): number | null {
  const base = priceOf(model);
  if (!base) return null;
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h;
  const p = base.long && prompt > base.long.tokens ? base.long.price : base;
  // Fast mode scales input and output; the cache multipliers apply on top,
  // so every input-side price scales by the same factor.
  const scale = opts.fast && base.fast ? base.fast.input / base.input : 1;
  const outPrice = opts.fast && base.fast ? base.fast.output : p.output;
  const geo = opts.geoUs ? 1.1 : 1;
  const usd =
    (usage.input * p.input * scale +
      usage.cacheRead * p.cacheRead * scale +
      usage.cacheWrite5m * p.cacheWrite5m * scale +
      usage.cacheWrite1h * p.cacheWrite1h * scale +
      usage.output * outPrice) /
      1_000_000 +
    usage.webSearches * 0.01;
  return usd * geo;
}

/** What cache reads saved against paying full input price (USD); 0 without a price. */
export function cacheSavingsOf(model: string, usage: Usage): number {
  const p = priceOf(model);
  if (!p) return 0;
  return (usage.cacheRead * Math.max(0, p.input - p.cacheRead)) / 1_000_000;
}
