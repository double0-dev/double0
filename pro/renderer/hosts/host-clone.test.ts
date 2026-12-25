import { describe, expect, it } from 'vitest';
import { cloneProgressText } from './host-clone';

describe('cloneProgressText', () => {
  it('names the phase in plain words with its own percent', () => {
    expect(cloneProgressText(null)).toBe('Connecting…');
    expect(cloneProgressText({ phase: 'receiving', percent: 45, overall: 44 })).toBe(
      'Downloading - 45%',
    );
    expect(cloneProgressText({ phase: 'checkout', percent: 100, overall: 100 })).toBe(
      'Checking out files - 100%',
    );
  });
});
