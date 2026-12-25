import { describe, expect, it } from 'vitest';
import { draftOnNavigate } from './draft-navigation';

describe('draftOnNavigate', () => {
  it('keeps the comment box open over a reload of the same page', () => {
    // The agent reloaded while the user typed: before, the comment was gone.
    expect(draftOnNavigate('http://localhost:3000/places', 'http://localhost:3000/places')).toBe(
      'keep',
    );
  });

  it('keeps it when only the query or hash changed', () => {
    expect(
      draftOnNavigate('http://localhost:3000/places', 'http://localhost:3000/places?page=2#top'),
    ).toBe('keep');
  });

  it('moves it into the review when the page is another one', () => {
    expect(draftOnNavigate('http://localhost:3000/places', 'http://localhost:3000/login')).toBe(
      'tray',
    );
  });
});
