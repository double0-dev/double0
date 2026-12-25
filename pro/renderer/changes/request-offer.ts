// The "create a request?" offer after a push.

/** The create dialog's last "Open as a draft" choice - machine-local memory. */
export const REQUEST_DRAFT_KEY = 'double0-request-draft';

/**
 * Branches already offered a request after a push, per repository - window
 * memory: the offer comes once per branch, never after every push.
 */
const offered = new Set<string>();
export function claimOffer(root: string, branch: string): boolean {
  const key = `${root}\n${branch}`;
  if (offered.has(key)) return false;
  offered.add(key);
  return true;
}
/** An ask that could not tell (not connected): the next push may offer. */
export function forgetOffer(root: string, branch: string): void {
  offered.delete(`${root}\n${branch}`);
}
/** Tests only. */
export function resetRequestOffersForTests(): void {
  offered.clear();
}
