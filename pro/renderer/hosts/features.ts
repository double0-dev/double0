/**
 * Features that can be switched off in one place. `remoteSessions`
 * is on in every build since
 * 2026-10-31 - Settings › Hosts carries an experimental mark. Off, the app
 * shows none of Settings › Hosts, the "Run on" pickers, host badges or the
 * unreachable states, and the hosts store never syncs to main.
 */
export const features = {
  remoteSessions: true,
};
