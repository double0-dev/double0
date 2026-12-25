import { afterEach } from 'vitest';
import { resetRemembered } from '../renderer/changes/remembered';
import { resetMergeProgressMemory } from '../renderer/changes/merge-picks-memory';

// The renderer project's setup in the official run (vitest.config.ts), after
// core's test-setup.ts.
//
// The Changes tool keeps what its views hold (drafts, filters, scroll offsets,
// merge picks) in module memory so it outlives an unmount - which also makes
// it outlive a test. Every test starts with nothing remembered.
afterEach(() => {
  resetRemembered();
  resetMergeProgressMemory();
});
