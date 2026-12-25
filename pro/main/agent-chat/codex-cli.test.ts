import { describe, expect, it } from 'vitest';
import { parseCodexMode } from './codex-cli';

describe('parseCodexMode', () => {
  it('reads Plan mode off the footer', () => {
    expect(
      parseCodexMode([
        '• Explored the repo',
        '',
        '› Ask Codex to do anything',
        '',
        '  Plan mode (shift+tab to cycle)',
        '',
        '',
      ]),
    ).toBe('plan');
  });

  it('reads a composer with no indicator as Default', () => {
    expect(parseCodexMode(['› Ask Codex to do anything', '', '  ? for shortcuts'])).toBe('default');
  });

  it('reads nothing off a screen with no composer', () => {
    expect(parseCodexMode(['Would you like to run the following command?', '  1. Yes'])).toBe(null);
    expect(parseCodexMode([])).toBe(null);
    // The highlighted option wears the composer's chevron.
    expect(
      parseCodexMode(['Implement this plan?', '› 1. Yes, implement this plan', '  2. No']),
    ).toBe(null);
  });
});
